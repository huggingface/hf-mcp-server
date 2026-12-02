import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { StatelessHttpTransport } from '../../../src/server/transport/stateless-http-transport.js';
import type { ServerFactory } from '../../../src/server/transport/base-transport.js';
import {
	installDefinitionTags,
	definitionTagsCacheHints,
	toolTag,
	toolsTag,
	discoverTag,
	TAG,
	META_TAG,
	PRIMITIVE_TAG,
	KNOWN_TAGS,
	STALE_TAGS,
	TAG_MISMATCH,
	setDefinitionTagsTestSalt,
	resetDefinitionTagsMemo,
	definitionTagsStats,
	type TagMismatchData,
} from '../../../src/server/definition-tags/index.js';
import * as skillCatalogCache from '../../../src/server/skills/skill-catalog-cache.js';
import { registerCapabilities } from '../../../src/server/utils/capability-utils.js';
import { BOUQUET_FALLBACK } from '../../../src/shared/settings.js';

const STALE = { 'tools/list': `sha256:${'0'.repeat(64)}` };
const ERAS = ['2026-07-28', '2025-11-25'] as const;

async function expectTagMismatch(promise: Promise<unknown>, expectedData: TagMismatchData): Promise<void> {
	try {
		await promise;
		expect.unreachable('Expected TAG_MISMATCH error');
	} catch (err) {
		expect(err).toMatchObject({ code: TAG_MISMATCH });
		expect((err as { data?: unknown }).data).toEqual(expectedData);
	}
}

/** Mirrors mcp-server.ts: tags and cache hints only when the transport grants a policy. */
function createFixtureFactory(options?: {
	whoamiDescription?: () => string;
	extraDescription?: () => string;
	registerSkillsCapability?: boolean;
	result?: () => { content: [{ type: 'text'; text: string }]; isError?: boolean; _meta?: Record<string, unknown> };
}) {
	const callback = vi.fn(() => options?.result?.() ?? { content: [{ type: 'text' as const, text: 'ok' }] });
	const factory = vi.fn<ServerFactory>(async (_headers, settings, _skipGradio, sessionInfo) => {
		const policy = sessionInfo?.definitionTags;
		const server = new McpServer(
			{ name: 'tag-http-test', version: '1' },
			{ instructions: 'exact', ...(policy ? { cacheHints: definitionTagsCacheHints(policy) } : {}) }
		);
		if (policy)
			installDefinitionTags(server, 'exact', {
				salt: policy.salt,
				mode: policy.mode,
				memoKey: policy.memoKey,
				verified: policy.verified,
				acceptedStaleTags: policy.acceptedStaleTags,
			});
		if (process.env.DISABLE_TOOLS !== 'hf_whoami')
			server.registerTool(
				'hf_whoami',
				{
					...(options?.whoamiDescription ? { description: options.whoamiDescription() } : {}),
					inputSchema: z.object({}),
				},
				callback
			);
		if (!settings)
			server.registerTool(
				'extra',
				{
					...(options?.extraDescription ? { description: options.extraDescription() } : {}),
					inputSchema: z.object({}),
				},
				callback
			);
		if (options?.registerSkillsCapability) {
			registerCapabilities(server, { hasSkills: skillCatalogCache.getSkillCatalogStatus().skillCount > 0 });
		}
		return { server, enabledToolIds: [] };
	});
	return { factory, callback };
}

async function withClient(
	factory: ServerFactory,
	query: string,
	version: (typeof ERAS)[number],
	run: (client: Client) => Promise<void>,
	requestHeaders?: Record<string, string>
): Promise<void> {
	const app = express();
	app.use(express.json());
	const transport = new StatelessHttpTransport(factory, app);
	await transport.initialize();
	const http = app.listen(0);
	await new Promise<void>((resolve) => http.once('listening', resolve));
	const address = http.address();
	if (!address || typeof address === 'string') throw new Error('Missing port');
	const client = new Client(
		{ name: 'definition-test', version: '1' },
		{ versionNegotiation: { mode: version === '2026-07-28' ? { pin: version } : 'legacy' } }
	);
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp?${query}`), {
				requestInit: requestHeaders ? { headers: requestHeaders } : undefined,
			})
		);
		await run(client);
	} finally {
		await client.close();
		await transport.cleanup();
		await new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())));
	}
}

describe('HTTP definition tags context', () => {
	it.each(ERAS)('eligible (named bouquet): tags, discovery, and memo-checked calls (%s)', async (version) => {
		resetDefinitionTagsMemo();
		const { factory, callback } = createFixtureFactory();
		const SHORTCUT = [{ builtInTools: [], spaceTools: [] }, true];
		const FULL = [undefined, false];
		const lastPath = () => factory.mock.calls.at(-1)?.slice(1, 3);
		await withClient(factory, 'bouquet=search&mix=sandbox', version, async (client) => {
			const listing = await client.listTools();
			const tags: Record<string, string> = { 'tools/list': listing[TAG] as string };
			expect(tags['tools/list']).toBe(toolsTag(listing.tools));
			expect(listing.tools.map((tool) => tool.name)).toEqual(['hf_whoami', 'extra']);
			expect(factory.mock.calls.at(-1)?.[3]?.definitionTags).toMatchObject({ memoKey: expect.any(String) });
			if (version === '2026-07-28') {
				// Private even though anonymous: signed-in callers get a longer list.
				expect(listing).toMatchObject({ ttlMs: 300_000, cacheScope: 'private' });
				const discovery = await client.request({ method: 'server/discover' });
				expect(discovery).toMatchObject({ ttlMs: 300_000, cacheScope: 'private' });
				// Keyed by method: discovery tags its payload, tools/list tags the tools.
				const { ttlMs: _ttl, cacheScope: _scope, [TAG]: discoveryTag, _meta: _m, ...payload } = discovery;
				expect(discoveryTag).toBe(discoverTag(payload));
				expect(payload).toHaveProperty('capabilities');
				expect(payload).toHaveProperty('supportedVersions');
				expect(discovery.instructions).toBe('exact');
				// Eligible discovery selects exactly what tools/list selects.
				expect(factory.mock.calls.at(-1)?.slice(0, 3)).toEqual([
					expect.objectContaining({ 'x-mcp-bouquet': 'search', 'x-mcp-mix': 'sandbox' }),
					undefined,
					false,
				]);
				tags['server/discover'] = discoveryTag as string;
			}

			const listOnlyTags = { 'tools/list': tags['tools/list'] };

			// Warm memo: a matching list-checked call is a string comparison and keeps the shortcut.
			const before = definitionTagsStats().memoChecks;
			await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: listOnlyTags } });
			expect(lastPath()).toEqual(SHORTCUT);
			expect(definitionTagsStats().memoChecks).toBe(before + 1);

			// A remembered list mismatch is rejected without building a server.
			const built = factory.mock.calls.length;
			for (const name of ['hf_whoami', 'missing']) {
				await expectTagMismatch(client.callTool({ name, arguments: {}, _meta: { [KNOWN_TAGS]: STALE } }), {
					staleTags: STALE,
				});
			}
			expect(factory.mock.calls.length).toBe(built);

			// For skills-dependent (non-PTC) selections, server/discover claims always verify on the full path.
			if (version === '2026-07-28') {
				await expectTagMismatch(
					client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: { [KNOWN_TAGS]: { 'server/discover': 'sha256:old' } },
					}),
					{ staleTags: { 'server/discover': 'sha256:old' } }
				);
				expect(lastPath()).toEqual(FULL);
			}

			// A malformed hint makes no claim: the call runs on the shortcut.
			await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: null } });
			expect(lastPath()).toEqual(SHORTCUT);

			// Cold memo (restart, expiry): one full build computes and remembers, then shortcuts resume.
			resetDefinitionTagsMemo();
			await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: listOnlyTags } });
			expect(lastPath()).toEqual(FULL);
			await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: listOnlyTags } });
			expect(lastPath()).toEqual(SHORTCUT);
			resetDefinitionTagsMemo();
			await expectTagMismatch(client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: STALE } }), {
				staleTags: STALE,
			});
			expect(lastPath()).toEqual(FULL);
			expect(callback).toHaveBeenCalledTimes(4);

			// Changing an input to the tool list changes the memo key, so the call takes the full path.
			const previousDisabled = process.env.DISABLE_TOOLS;
			process.env.DISABLE_TOOLS = 'hf_whoami';
			try {
				await expect(
					client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: tags } })
				).rejects.toMatchObject({ code: TAG_MISMATCH });
			} finally {
				if (previousDisabled === undefined) delete process.env.DISABLE_TOOLS;
				else process.env.DISABLE_TOOLS = previousDisabled;
			}

			// Unchecked calls keep the shortcut and drop discovery selection headers.
			await client.callTool({ name: 'hf_whoami', arguments: {} });
			expect(factory.mock.calls.at(-1)?.[0]).not.toHaveProperty('x-mcp-bouquet');
			expect(factory.mock.calls.at(-1)?.[0]).not.toHaveProperty('x-mcp-mix');
			expect(lastPath()).toEqual(SHORTCUT);
			expect(callback).toHaveBeenCalledTimes(5);
		});
	});

	it.each(ERAS)('ineligible (explicit gradio): no tags, hints ignored, shortcuts kept (%s)', async (version) => {
		const { factory, callback } = createFixtureFactory();
		await withClient(factory, 'bouquet=search&gradio=owner/space', version, async (client) => {
			const listing = await client.listTools();
			expect(listing[TAG]).toBeUndefined();
			expect(factory.mock.calls.at(-1)?.[3]?.definitionTags).toBeUndefined();
			if (version === '2026-07-28') {
				expect(listing).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
				const discovery = await client.request({ method: 'server/discover' });
				expect(discovery[TAG]).toBeUndefined();
				// The cheap discovery selection is retained.
				expect(factory.mock.calls.at(-1)?.slice(1, 3)).toEqual([BOUQUET_FALLBACK, true]);
			}
			// A stale hint is ignored and the direct-call shortcut still applies.
			await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: STALE } });
			expect(factory.mock.calls.at(-1)?.[1]).toEqual({ builtInTools: [], spaceTools: [] });
			expect(factory.mock.calls.at(-1)?.[2]).toBe(true);
			expect(callback).toHaveBeenCalledTimes(1);
		});
	});

	it('changes tags when the runtime test salt changes, for a connected client', async () => {
		const previous = process.env.DEFINITION_TAGS_TEST;
		process.env.DEFINITION_TAGS_TEST = 'true';
		try {
			const { factory, callback } = createFixtureFactory();
			await withClient(factory, 'bouquet=search', '2026-07-28', async (client) => {
				const first = { 'tools/list': (await client.listTools())[TAG] };
				await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: first } });
				setDefinitionTagsTestSalt('bumped');
				await expect(
					client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: first } })
				).rejects.toMatchObject({ code: TAG_MISMATCH, data: { staleTags: first } });
				// The list carries a TTL, so a client must refresh past its cache after a mismatch.
				const second = { 'tools/list': (await client.listTools(undefined, { cacheMode: 'refresh' }))[TAG] };
				expect(second).not.toEqual(first);
				await client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [KNOWN_TAGS]: second } });
				expect(callback).toHaveBeenCalledTimes(2);
			});
		} finally {
			setDefinitionTagsTestSalt('');
			if (previous === undefined) delete process.env.DEFINITION_TAGS_TEST;
			else process.env.DEFINITION_TAGS_TEST = previous;
		}
	});

	it('treats ?anon requests as anonymous even when the client sends a token', async () => {
		const { factory } = createFixtureFactory();
		await withClient(
			factory,
			'anon',
			'2026-07-28',
			async (client) => {
				const listing = await client.listTools();
				expect(listing[TAG]).toBeDefined();
				expect(listing).toMatchObject({ ttlMs: 300_000, cacheScope: 'private' });
				const [headers, , , sessionInfo] = factory.mock.calls.at(-1) ?? [];
				expect(headers).not.toHaveProperty('authorization');
				expect(sessionInfo).toMatchObject({ isAuthenticated: false, definitionTags: expect.any(Object) });
			},
			{ Authorization: 'Bearer hf_should_be_ignored' }
		);
	});

	it.each(ERAS)('emits _meta[META_TAG] and tool._meta[PRIMITIVE_TAG] over HTTP (%s)', async (version) => {
		resetDefinitionTagsMemo();
		const { factory } = createFixtureFactory();
		await withClient(factory, 'bouquet=search', version, async (client) => {
			const listing = await client.listTools();
			expect(listing[TAG]).toBe(toolsTag(listing.tools));
			expect(listing._meta?.[META_TAG]).toBe(listing[TAG]);
			for (const t of listing.tools) {
				expect(t._meta?.[PRIMITIVE_TAG]).toBe(toolTag(t));
			}
			if (version === '2026-07-28') {
				const discovery = await client.request({ method: 'server/discover' });
				expect(discovery._meta?.[META_TAG]).toBe(discovery[TAG]);
			}
		});
	});

	it.each(ERAS)(
		'DEFINITION_TAGS_MODE=ignore emits tags and skips checks/stale signals on warm and cold paths (%s)',
		async (version) => {
			resetDefinitionTagsMemo();
			const previousMode = process.env.DEFINITION_TAGS_MODE;
			process.env.DEFINITION_TAGS_MODE = 'ignore';
			try {
				const { factory, callback } = createFixtureFactory();
				await withClient(factory, 'bouquet=search', version, async (client) => {
					const listing = await client.listTools();
					expect(listing[TAG]).toBeDefined();
					expect(listing._meta?.[META_TAG]).toBe(listing[TAG]);
					const prim = listing.tools.find((t) => t.name === 'hf_whoami')?._meta?.[PRIMITIVE_TAG] as string;
					expect(prim).toMatch(/^sha256:[0-9a-f]{64}$/);
					if (version === '2026-07-28') {
						const discovery = await client.request({ method: 'server/discover' });
						expect(discovery[TAG]).toBeDefined();
						expect(discovery._meta?.[META_TAG]).toBe(discovery[TAG]);
					}

					// Warm memo: stale list + matching primitiveTag -> executes on shortcut with NO _meta[STALE_TAGS].
					const warmRes = await client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: { [KNOWN_TAGS]: STALE, [PRIMITIVE_TAG]: prim },
					});
					expect(warmRes._meta?.[STALE_TAGS]).toBeUndefined();
					expect(factory.mock.calls.at(-1)?.[1]).toEqual({ builtInTools: [], spaceTools: [] });

					// Cold memo: stale primitiveTag only -> still skipped, no rejection.
					resetDefinitionTagsMemo();
					const coldRes = await client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: { [PRIMITIVE_TAG]: 'sha256:stale' },
					});
					expect(coldRes._meta?.[STALE_TAGS]).toBeUndefined();
					expect(callback).toHaveBeenCalledTimes(2);
				});
			} finally {
				if (previousMode === undefined) delete process.env.DEFINITION_TAGS_MODE;
				else process.env.DEFINITION_TAGS_MODE = previousMode;
			}
		}
	);

	it.each(ERAS)('unchanged-tool pass-through works on warm memo shortcut and cold full paths (%s)', async (version) => {
		resetDefinitionTagsMemo();
		let extraDesc = 'v1';
		const { factory, callback } = createFixtureFactory({
			extraDescription: () => extraDesc,
			result: () => ({
				content: [{ type: 'text', text: 'err' }],
				isError: true,
				_meta: { existing: 'kept' },
			}),
		});
		await withClient(factory, 'bouquet=search', version, async (client) => {
			const firstList = await client.listTools();
			const oldListTag = firstList[TAG] as string;
			const primWhoami = firstList.tools.find((t) => t.name === 'hf_whoami')?._meta?.[PRIMITIVE_TAG] as string;

			// Edit unrelated tool `extra`: tools/list changes, hf_whoami primitiveTag stays identical.
			extraDesc = 'v2';
			resetDefinitionTagsMemo();

			// Cold path: full server computes new tools/list + toolTags, accepts unchanged tool, attaches STALE_TAGS.
			const coldRes = await client.callTool({
				name: 'hf_whoami',
				arguments: {},
				_meta: { [KNOWN_TAGS]: { 'tools/list': oldListTag }, [PRIMITIVE_TAG]: primWhoami },
			});
			expect(factory.mock.calls.at(-1)?.slice(1, 3)).toEqual([undefined, false]);
			expect(coldRes.isError).toBe(true);
			expect(coldRes._meta).toMatchObject({ existing: 'kept', [STALE_TAGS]: { 'tools/list': oldListTag } });
			expect(callback).toHaveBeenCalledTimes(1);

			// Warm memo path: shortcut server runs without rebuilding full server and still attaches STALE_TAGS.
			const warmRes = await client.callTool({
				name: 'hf_whoami',
				arguments: {},
				_meta: { [KNOWN_TAGS]: { 'tools/list': oldListTag }, [PRIMITIVE_TAG]: primWhoami },
			});
			expect(factory.mock.calls.at(-1)?.slice(1, 3)).toEqual([{ builtInTools: [], spaceTools: [] }, true]);
			expect(warmRes.isError).toBe(true);
			expect(warmRes._meta).toMatchObject({ existing: 'kept', [STALE_TAGS]: { 'tools/list': oldListTag } });
			expect(callback).toHaveBeenCalledTimes(2);
		});
	});

	it('memo fast path falls through and rejects when server/discover is unknown-then-stale', async () => {
		resetDefinitionTagsMemo();
		let extraDesc = 'v1';
		const { factory, callback } = createFixtureFactory({ extraDescription: () => extraDesc });
		await withClient(factory, 'bouquet=search', '2026-07-28', async (client) => {
			const firstList = await client.listTools();
			const oldListTag = firstList[TAG] as string;
			const primWhoami = firstList.tools.find((t) => t.name === 'hf_whoami')?._meta?.[PRIMITIVE_TAG] as string;

			// Update unrelated tool and warm ONLY tools/list in memo (server/discover stays unknown in memo).
			extraDesc = 'v2';
			resetDefinitionTagsMemo();
			const secondList = await client.listTools(undefined, { cacheMode: 'refresh' });
			expect(secondList[TAG]).not.toBe(oldListTag);

			// Stale tools/list + matching primitiveTag + unknown-then-stale server/discover MUST fall through and reject.
			await expectTagMismatch(
				client.callTool({
					name: 'hf_whoami',
					arguments: {},
					_meta: {
						[KNOWN_TAGS]: { 'tools/list': oldListTag, 'server/discover': 'sha256:stale-discover' },
						[PRIMITIVE_TAG]: primWhoami,
					},
				}),
				{ staleTags: { 'tools/list': oldListTag, 'server/discover': 'sha256:stale-discover' } }
			);
			// Fell through to full server (not shortcut) and never invoked tool handler.
			expect(factory.mock.calls.at(-1)?.slice(1, 3)).toEqual([undefined, false]);
			expect(callback).not.toHaveBeenCalled();
		});
	});

	it.each(ERAS)(
		'primitive-only mismatch rejects with exact error.data on warm and cold paths (%s)',
		async (version) => {
			resetDefinitionTagsMemo();
			const { factory, callback } = createFixtureFactory();
			await withClient(factory, 'bouquet=search', version, async (client) => {
				const listing = await client.listTools();
				const currentListTag = listing[TAG] as string;
				const stalePrim = `sha256:${'e'.repeat(64)}`;

				// Warm memo: absent tools/list + stale primitiveTag -> rejected without building server.
				const builtBeforeWarm = factory.mock.calls.length;
				await expectTagMismatch(
					client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [PRIMITIVE_TAG]: stalePrim } }),
					{ staleTags: {}, stalePrimitiveTag: stalePrim }
				);
				// Warm memo: matching tools/list + stale primitiveTag -> rejected without fabricating stale tools/list.
				await expectTagMismatch(
					client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: { [KNOWN_TAGS]: { 'tools/list': currentListTag }, [PRIMITIVE_TAG]: stalePrim },
					}),
					{ staleTags: {}, stalePrimitiveTag: stalePrim }
				);
				expect(factory.mock.calls.length).toBe(builtBeforeWarm);

				// Cold memo: absent tools/list + stale primitiveTag -> full server rejects before execution.
				resetDefinitionTagsMemo();
				await expectTagMismatch(
					client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [PRIMITIVE_TAG]: stalePrim } }),
					{ staleTags: {}, stalePrimitiveTag: stalePrim }
				);
				expect(factory.mock.calls.at(-1)?.slice(1, 3)).toEqual([undefined, false]);

				// Cold memo: matching tools/list + stale primitiveTag -> full server rejects without fabricating stale tools/list.
				resetDefinitionTagsMemo();
				await expectTagMismatch(
					client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: { [KNOWN_TAGS]: { 'tools/list': currentListTag }, [PRIMITIVE_TAG]: stalePrim },
					}),
					{ staleTags: {}, stalePrimitiveTag: stalePrim }
				);
				expect(callback).not.toHaveBeenCalled();
			});
		}
	);

	it('settings-derived Gradio selection bypasses memo so schema drift rejects without memo reset', async () => {
		resetDefinitionTagsMemo();
		let whoamiDesc = 'schema v1';
		const { factory, callback } = createFixtureFactory({ whoamiDescription: () => whoamiDesc });
		await withClient(factory, 'anon', '2026-07-28', async (client) => {
			const listing = await client.listTools();
			const listTag = listing[TAG] as string;
			const primTag = listing.tools.find((t) => t.name === 'hf_whoami')?._meta?.[PRIMITIVE_TAG] as string;
			expect(factory.mock.calls.at(-1)?.[3]?.definitionTags?.memoKey).toBeUndefined();

			// Underlying tool schema changes without resetting memo or relisting.
			whoamiDesc = 'schema v2';

			await expectTagMismatch(
				client.callTool({
					name: 'hf_whoami',
					arguments: {},
					_meta: { [KNOWN_TAGS]: { 'tools/list': listTag }, [PRIMITIVE_TAG]: primTag },
				}),
				{ staleTags: { 'tools/list': listTag }, stalePrimitiveTag: primTag }
			);
			await expectTagMismatch(
				client.callTool({ name: 'hf_whoami', arguments: {}, _meta: { [PRIMITIVE_TAG]: primTag } }),
				{ staleTags: {}, stalePrimitiveTag: primTag }
			);
			expect(callback).not.toHaveBeenCalled();
		});
	});

	it('skills capability change invalidates remembered server/discover tag without memo reset', async () => {
		resetDefinitionTagsMemo();
		const baseStatus = skillCatalogCache.getSkillCatalogStatus();
		let skillCount = 0;
		const statusSpy = vi.spyOn(skillCatalogCache, 'getSkillCatalogStatus').mockImplementation(() => ({
			...baseStatus,
			state: 'ready',
			skillCount,
		}));
		try {
			const { factory, callback } = createFixtureFactory({ registerSkillsCapability: true });
			await withClient(factory, 'bouquet=search', '2026-07-28', async (client) => {
				// Warm tools/list and server/discover in memo with skills unavailable (skillCount=0).
				const listing = await client.listTools();
				const listTag = listing[TAG] as string;
				const primTag = listing.tools.find((t) => t.name === 'hf_whoami')?._meta?.[PRIMITIVE_TAG] as string;
				const discovery = await client.request({ method: 'server/discover' });
				const d1 = discovery[TAG] as string;

				// Skills catalog becomes available WITHOUT resetting memo or relisting.
				skillCount = 2;

				// Sending D1 as match candidate must reject with -32987 and zero handler invocations.
				await expectTagMismatch(
					client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: { [KNOWN_TAGS]: { 'tools/list': listTag, 'server/discover': d1 } },
					}),
					{ staleTags: { 'server/discover': d1 } }
				);

				// Sending D1 alongside stale tools/list + matching primitiveTag must also reject (never accept-stale).
				await expectTagMismatch(
					client.callTool({
						name: 'hf_whoami',
						arguments: {},
						_meta: {
							[KNOWN_TAGS]: { 'tools/list': STALE['tools/list'], 'server/discover': d1 },
							[PRIMITIVE_TAG]: primTag,
						},
					}),
					{ staleTags: { 'tools/list': STALE['tools/list'], 'server/discover': d1 } }
				);
				expect(callback).not.toHaveBeenCalled();
			});
		} finally {
			statusSpy.mockRestore();
		}
	});

	it('in-flight skills reload (loading -> nonempty catalog during factory construction) rejects D0', async () => {
		resetDefinitionTagsMemo();
		let now = 1_000;
		let releaseReload: (() => void) | undefined;
		let attempt = 0;
		const nonemptyCatalog = {
			loadedAt: 0,
			entries: [{ uri: 'skill://a', frontmatter: { name: 'a', description: 'a' }, resources: [] }],
			resourcesByUri: new Map(),
		};
		const cache = new skillCatalogCache.SkillCatalogCache(
			'/virtual-skills',
			async (_rootDir, loadedAt = now) => {
				attempt++;
				if (attempt === 1) throw new Error('initial load failed');
				await new Promise<void>((resolve) => {
					releaseReload = resolve;
				});
				return { ...nonemptyCatalog, loadedAt } as never;
			},
			() => now
		);

		const callback = vi.fn(() => ({ content: [{ type: 'text' as const, text: 'ok' }] }));
		const factory = vi.fn<ServerFactory>(async (_headers, settings, _skipGradio, sessionInfo) => {
			const catalog = await cache.get();
			const policy = sessionInfo?.definitionTags;
			const server = new McpServer(
				{ name: 'tag-http-test', version: '1' },
				{ instructions: 'exact', ...(policy ? { cacheHints: definitionTagsCacheHints(policy) } : {}) }
			);
			if (policy)
				installDefinitionTags(server, 'exact', {
					salt: policy.salt,
					mode: policy.mode,
					memoKey: policy.memoKey,
					verified: policy.verified,
					acceptedStaleTags: policy.acceptedStaleTags,
				});
			server.registerTool('hf_whoami', { inputSchema: z.object({}) }, callback);
			if (!settings) server.registerTool('extra', { inputSchema: z.object({}) }, callback);
			registerCapabilities(server, { hasSkills: Boolean(catalog?.entries.length) });
			return { server, enabledToolIds: [] };
		});

		await withClient(factory, 'bouquet=search', '2026-07-28', async (client) => {
			// Warm D0 while skills catalog is unavailable (count=0).
			const discovery = await client.request({ method: 'server/discover' });
			const d0 = discovery[TAG] as string;
			expect(cache.getStatus().state).toBe('unavailable');
			expect(cache.getStatus().skillCount).toBe(0);

			// Advance past retry delay and start an in-flight reload: state is now 'loading', count=0.
			now += skillCatalogCache.SKILL_SNAPSHOT_RETRY_DELAY_MS;
			const inflight = cache.get();
			expect(cache.getStatus().state).toBe('loading');
			expect(cache.getStatus().skillCount).toBe(0);

			// Send tools/call claiming D0 while reload is in-flight; release nonempty catalog during factory construction.
			const callPromise = client.callTool({
				name: 'hf_whoami',
				arguments: {},
				_meta: { [KNOWN_TAGS]: { 'server/discover': d0 } },
			});
			releaseReload?.();
			await inflight;

			await expectTagMismatch(callPromise, { staleTags: { 'server/discover': d0 } });
			expect(callback).not.toHaveBeenCalled();
		});
	});
});
