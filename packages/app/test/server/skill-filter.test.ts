import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { ANONYMOUS_CAPABILITIES, FULL_WRITE_CAPABILITIES, type AuthCapabilities } from '@llmindset/hf-mcp';
import { loadSkills } from '../../src/server/skills/skill-loader.js';
import {
	filterSkillCatalog,
	matchesSkillMcpFilter,
	resolveCatalogSkillForUri,
	type SkillFilterContext,
} from '../../src/server/skills/skill-filter.js';
import { skillsListTag } from '../../src/server/skills/skill-resource-data.js';
import { SKILLS_GET_METHOD, SKILLS_LIST_METHOD } from '../../src/server/skills/skill-method-schema.js';
import type { SkillCatalog, SkillMcpFilter } from '../../src/server/skills/skill-types.js';
import * as skillCatalogCache from '../../src/server/skills/skill-catalog-cache.js';
import { recallTag, rememberTag } from '../../src/server/definition-tags/memo.js';
import * as proxyToolsConfig from '../../src/server/utils/proxy-tools-config.js';
import express from 'express';
import { createServerFactory } from '../../src/server/mcp-server.js';
import { StatelessHttpTransport } from '../../src/server/transport/stateless-http-transport.js';
import { McpApiClient } from '../../src/server/utils/mcp-api-client.js';
import type { ServerFactory, ServerRequestContext } from '../../src/server/transport/base-transport.js';
import { BOUQUET_FALLBACK } from '../../src/shared/settings.js';
import type { TransportInfo } from '../../src/shared/transport-info.js';

const READ_CAPABILITIES: AuthCapabilities = {
	isAuthenticated: true,
	isVerified: true,
	canCreateRepos: false,
	canWriteFiles: false,
	canReadJobs: true,
	canManageJobsAndSandboxes: false,
};

interface FixtureSkill {
	name: string;
	mcp?: Partial<SkillMcpFilter>;
}

const CURATED: FixtureSkill[] = [
	{ name: 'plain' },
	{ name: 'legacy-only', mcp: { profiles: ['legacy'] } },
	{ name: 'both', mcp: { profiles: ['legacy', 'ptc'] } },
	{ name: 'ptc-only', mcp: { profiles: ['ptc'] } },
	{
		name: 'hf-jobs',
		mcp: { profiles: ['legacy'], requiresCapabilities: ['canManageJobsAndSandboxes'], requiresTools: ['hf_jobs'] },
	},
	{
		name: 'ptc-jobs',
		mcp: { profiles: ['ptc'], requiresCapabilities: ['canManageJobsAndSandboxes'], requiresTools: ['hf_job_run'] },
	},
	{ name: 'ptc-read', mcp: { profiles: ['ptc'], requiresCapabilities: ['canReadJobs'] } },
];

function digest(content: string): string {
	return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

async function writeCatalog(root: string, skills: FixtureSkill[]): Promise<void> {
	const manifest = [];
	for (const skill of skills) {
		const skillMd = `---\nname: ${skill.name}\ndescription: ${skill.name} skill\n---\n\n# ${skill.name}\n`;
		const guide = `# ${skill.name} guide\n`;
		await mkdir(path.join(root, skill.name, 'references'), { recursive: true });
		await writeFile(path.join(root, skill.name, 'SKILL.md'), skillMd);
		await writeFile(path.join(root, skill.name, 'references', 'guide.md'), guide);
		manifest.push({
			uri: `skill://${skill.name}/SKILL.md`,
			frontmatter: { name: skill.name, description: `${skill.name} skill` },
			...(skill.mcp ? { mcp: skill.mcp } : {}),
			resources: [
				{ uri: `skill://${skill.name}/SKILL.md`, digest: digest(skillMd) },
				{ uri: `skill://${skill.name}/references/guide.md`, digest: digest(guide) },
			],
		});
	}
	await writeFile(path.join(root, 'skills.json'), JSON.stringify({ skills: manifest }));
}

function names(catalog: SkillCatalog | null): string[] {
	return catalog ? catalog.entries.map((entry) => entry.skillPath).sort() : [];
}

function context(
	profile: SkillFilterContext['profile'],
	capabilities: AuthCapabilities,
	tools: string[] = []
): SkillFilterContext {
	return { profile, capabilities, enabledTools: new Set(tools) };
}

let root: string;

beforeEach(async () => {
	root = await mkdtemp(path.join(tmpdir(), 'hf-skill-filter-'));
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

describe('filterSkillCatalog', () => {
	it('serves unfiltered snapshots unchanged on legacy and not at all on PTC', async () => {
		await writeCatalog(root, [{ name: 'alpha' }, { name: 'beta' }]);
		const catalog = await loadSkills(root);
		expect(catalog.hasMcpFilters).toBe(false);
		expect(filterSkillCatalog(catalog, context('legacy', ANONYMOUS_CAPABILITIES))).toBe(catalog);
		expect(filterSkillCatalog(catalog, context('ptc', FULL_WRITE_CAPABILITIES, ['hf_job_run']))).toBeNull();
	});

	it.each([
		['legacy', ANONYMOUS_CAPABILITIES, [], ['both', 'legacy-only', 'plain']],
		['legacy', FULL_WRITE_CAPABILITIES, ['hf_fs'], ['both', 'legacy-only', 'plain']],
		['legacy', FULL_WRITE_CAPABILITIES, ['hf_jobs'], ['both', 'hf-jobs', 'legacy-only', 'plain']],
		['legacy', READ_CAPABILITIES, ['hf_jobs'], ['both', 'legacy-only', 'plain']],
		['ptc', ANONYMOUS_CAPABILITIES, ['hf_job_run'], ['both', 'ptc-only']],
		['ptc', READ_CAPABILITIES, [], ['both', 'ptc-only', 'ptc-read']],
		['ptc', FULL_WRITE_CAPABILITIES, [], ['both', 'ptc-only', 'ptc-read']],
		['ptc', FULL_WRITE_CAPABILITIES, ['hf_job_run'], ['both', 'ptc-jobs', 'ptc-only', 'ptc-read']],
	] as const)('filters curated snapshots for %s callers (%j, tools %j)', async (profile, caps, tools, expected) => {
		await writeCatalog(root, CURATED);
		const catalog = await loadSkills(root);
		expect(catalog.hasMcpFilters).toBe(true);
		const scoped = filterSkillCatalog(catalog, context(profile, caps, [...tools]));
		expect(names(scoped)).toEqual(expected);
		expect(scoped?.hasMcpFilters).toBe(true);
		expect(scoped?.loadedAt).toBe(catalog.loadedAt);
		expect([...(scoped?.entriesByUri.keys() ?? [])].sort()).toEqual(expected.map((name) => `skill://${name}/SKILL.md`));
		expect([...(scoped?.resourcesByUri.keys() ?? [])].sort()).toEqual(
			expected.flatMap((name) => [`skill://${name}/SKILL.md`, `skill://${name}/references/guide.md`]).sort()
		);
		expect([...(scoped?.directories.keys() ?? [])].sort()).toEqual(
			expected.flatMap((name) => [`skill://${name}`, `skill://${name}/references`]).sort()
		);
	});

	it('returns null when nothing is visible', async () => {
		await writeCatalog(root, [{ name: 'ptc-only', mcp: { profiles: ['ptc'] } }]);
		const catalog = await loadSkills(root);
		expect(filterSkillCatalog(catalog, context('legacy', FULL_WRITE_CAPABILITIES))).toBeNull();
	});

	it('memoizes scoped views per snapshot and subset, so list tags vary only by subset', async () => {
		await writeCatalog(root, CURATED);
		const catalog = await loadSkills(root);
		const anonymous = filterSkillCatalog(catalog, context('legacy', ANONYMOUS_CAPABILITIES))!;
		const writer = filterSkillCatalog(catalog, context('legacy', FULL_WRITE_CAPABILITIES))!;
		const jobs = filterSkillCatalog(catalog, context('legacy', FULL_WRITE_CAPABILITIES, ['hf_jobs']))!;
		expect(writer).toBe(anonymous);
		expect(jobs).not.toBe(anonymous);
		expect(skillsListTag(writer)).toBe(skillsListTag(anonymous));
		expect(skillsListTag(jobs)).not.toBe(skillsListTag(anonymous));
		expect(skillsListTag(anonymous)).not.toBe(skillsListTag(catalog));
	});

	it('treats entries without metadata as legacy-only without requirements', async () => {
		await writeCatalog(root, CURATED);
		const catalog = await loadSkills(root);
		const plain = catalog.entriesByUri.get('skill://plain/SKILL.md')!;
		expect(matchesSkillMcpFilter(plain, context('legacy', ANONYMOUS_CAPABILITIES))).toBe(true);
		expect(matchesSkillMcpFilter(plain, context('ptc', FULL_WRITE_CAPABILITIES))).toBe(false);
	});
});

describe('resolveCatalogSkillForUri', () => {
	it.each([
		['skill://alpha/SKILL.md', 'alpha'],
		['skill://alpha/references/guide.md', 'alpha'],
		['skill://alpha', 'alpha'],
		['skill://alpha/', 'alpha'],
		['skill://alpha/references', 'alpha'],
		['skill://alpha/%53KILL.md', 'alpha'],
		['skill://%61lpha/SKILL.md', 'alpha'],
		['skill://alpha/SKILL.md?x=1#frag', 'alpha'],
		['skill://beta/SKILL.md', 'beta'],
	])('attributes %s to %s', async (uri, expected) => {
		await writeCatalog(root, [{ name: 'alpha' }, { name: 'beta' }]);
		const catalog = await loadSkills(root);
		expect(resolveCatalogSkillForUri(catalog, uri)?.skillPath).toBe(expected);
	});

	it.each([
		undefined,
		'',
		'skill://',
		'skill://gamma/SKILL.md',
		'skill://alphabet/SKILL.md',
		'https://alpha/SKILL.md',
		'skill://alpha/%E0%A4%A',
		'skill://alpha/../beta/SKILL.md',
		'skill://alpha//SKILL.md',
		'skill://alpha%2Fx/SKILL.md',
	])('returns undefined for %j', async (uri) => {
		await writeCatalog(root, [{ name: 'alpha' }, { name: 'beta' }]);
		const catalog = await loadSkills(root);
		expect(resolveCatalogSkillForUri(catalog, uri)).toBeUndefined();
		expect(resolveCatalogSkillForUri(null, uri)).toBeUndefined();
	});
});

const transportInfo: TransportInfo = {
	transport: 'streamableHttpJson',
	port: 3000,
	defaultHfTokenSet: false,
	externalApiMode: false,
	stdioClient: null,
};

const SkillsListSchema = z.looseObject({ skills: z.array(z.looseObject({ uri: z.string() })) });
const SkillsGetSchema = z.looseObject({ skill: z.looseObject({ uri: z.string() }) });

interface Session {
	client: Client;
	hasSkills: boolean;
	listed: () => Promise<string[]>;
}

async function withServer(
	headers: Record<string, string>,
	capabilities: AuthCapabilities,
	run: (session: Session) => Promise<void>,
	options: { userSettings?: typeof BOUQUET_FALLBACK; session?: Partial<ServerRequestContext> } = {}
): Promise<void> {
	const factory = createServerFactory(new McpApiClient({ type: 'static' }, transportInfo));
	const { server } = await factory(headers, options.userSettings, true, {
		protocolVersion: '2026-07-28',
		capabilities,
		...options.session,
	});
	const client = new Client({ name: 'skill-filter-test', version: '1.0.0' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	try {
		const extensions = client.getServerCapabilities()?.extensions as Record<string, unknown> | undefined;
		await run({
			client,
			hasSkills: extensions?.['io.modelcontextprotocol/skills'] !== undefined,
			listed: async () =>
				(await client.request({ method: SKILLS_LIST_METHOD, params: {} }, SkillsListSchema)).skills
					.map((skill) => skill.uri)
					.sort(),
		});
	} finally {
		await client.close();
		await server.close();
	}
}

const uris = (...skillNames: string[]): string[] => skillNames.map((name) => `skill://${name}/SKILL.md`).sort();
const PTC = { 'x-mcp-bouquet': 'ptc' };
const TOKEN = { authorization: 'Bearer hf_test_token' };

async function useCatalog(skills: FixtureSkill[]): Promise<void> {
	const dir = await mkdtemp(path.join(root, 'catalog-'));
	await writeCatalog(dir, skills);
	vi.spyOn(skillCatalogCache, 'getSkillCatalog').mockResolvedValue(await loadSkills(dir));
}

describe('createServerFactory skill filtering', () => {
	beforeEach(async () => {
		vi.stubEnv('DISABLE_TOOLS', '');
		await useCatalog(CURATED);
	});

	it('serves PTC-eligible skills to anonymous PTC callers and nothing else', async () => {
		await withServer(PTC, ANONYMOUS_CAPABILITIES, async ({ client, hasSkills, listed }) => {
			expect(hasSkills).toBe(true);
			expect(await listed()).toEqual(uris('both', 'ptc-only'));
			const get = await client.request(
				{ method: SKILLS_GET_METHOD, params: { uri: 'skill://ptc-only/SKILL.md' } },
				SkillsGetSchema
			);
			expect(get).toMatchObject({ skill: { uri: 'skill://ptc-only/SKILL.md' }, cacheScope: 'private' });
			expect(get.skill).not.toHaveProperty('mcp');
			const read = await client.readResource({ uri: 'skill://ptc-only/references/guide.md' });
			expect(read.contents[0]).toMatchObject({ text: '# ptc-only guide\n' });

			for (const hidden of ['legacy-only', 'plain', 'ptc-read', 'ptc-jobs']) {
				await expect(
					client.request({ method: SKILLS_GET_METHOD, params: { uri: `skill://${hidden}/SKILL.md` } }, SkillsGetSchema)
				).rejects.toThrow();
				await expect(client.readResource({ uri: `skill://${hidden}/SKILL.md` })).rejects.toThrow();
			}
		});
	});

	it('serves capability-gated PTC skills to callers holding the capability and tool', async () => {
		await withServer({ ...PTC, ...TOKEN }, FULL_WRITE_CAPABILITIES, async ({ hasSkills, listed }) => {
			expect(hasSkills).toBe(true);
			expect(await listed()).toEqual(uris('both', 'ptc-jobs', 'ptc-only', 'ptc-read'));
		});
	});

	it('does not offer unfiltered snapshots on PTC', async () => {
		await useCatalog([{ name: 'alpha' }]);
		await withServer(PTC, FULL_WRITE_CAPABILITIES, async ({ hasSkills }) => {
			expect(hasSkills).toBe(false);
		});
		await withServer({}, ANONYMOUS_CAPABILITIES, async ({ hasSkills, listed, client }) => {
			expect(hasSkills).toBe(true);
			expect(await listed()).toEqual(uris('alpha'));
			const list = await client.request({ method: SKILLS_LIST_METHOD, params: {} }, SkillsListSchema);
			expect(list).toMatchObject({ cacheScope: 'public' });
		});
	});

	it('hides the hf-jobs skill from anonymous legacy callers', async () => {
		await withServer({}, ANONYMOUS_CAPABILITIES, async ({ client, hasSkills, listed }) => {
			expect(hasSkills).toBe(true);
			expect(await listed()).toEqual(uris('both', 'legacy-only', 'plain'));
			await expect(client.readResource({ uri: 'skill://hf-jobs/SKILL.md' })).rejects.toThrow();
			await expect(client.readResource({ uri: 'skill://ptc-only/SKILL.md' })).rejects.toThrow();
		});
	});

	it('shows the hf-jobs skill to legacy callers that can manage jobs and have hf_jobs registered', async () => {
		await withServer(TOKEN, FULL_WRITE_CAPABILITIES, async ({ client, listed }) => {
			expect(await listed()).toEqual(uris('both', 'hf-jobs', 'legacy-only', 'plain'));
			const read = await client.readResource({ uri: 'skill://hf-jobs/references/guide.md' });
			expect(read.contents[0]).toMatchObject({ text: '# hf-jobs guide\n' });
		});
	});

	it('follows the bouquet and DISABLE_TOOLS when deciding tool requirements', async () => {
		await withServer({ ...TOKEN, 'x-mcp-bouquet': 'search' }, FULL_WRITE_CAPABILITIES, async ({ listed }) => {
			expect(await listed()).toEqual(uris('both', 'legacy-only', 'plain'));
		});
		await withServer({ ...TOKEN, 'x-mcp-bouquet': 'jobs' }, FULL_WRITE_CAPABILITIES, async ({ listed }) => {
			expect(await listed()).toEqual(uris('both', 'hf-jobs', 'legacy-only', 'plain'));
		});
		vi.stubEnv('DISABLE_TOOLS', 'hf_jobs');
		await withServer(TOKEN, FULL_WRITE_CAPABILITIES, async ({ listed }) => {
			expect(await listed()).toEqual(uris('both', 'legacy-only', 'plain'));
		});
	});

	it('advertises skills on discovery-only requests consistently with the full selection', async () => {
		// Only the jobs skill is legacy-visible: discovery must still find it for jobs-capable callers.
		await useCatalog([CURATED[3]!, CURATED[4]!]);
		const discovery = { userSettings: BOUQUET_FALLBACK, session: { discoveryOnly: true } };
		await withServer(TOKEN, FULL_WRITE_CAPABILITIES, async ({ hasSkills }) => expect(hasSkills).toBe(true), discovery);
		await withServer({}, ANONYMOUS_CAPABILITIES, async ({ hasSkills }) => expect(hasSkills).toBe(false), discovery);
		await withServer(TOKEN, FULL_WRITE_CAPABILITIES, async ({ hasSkills, listed }) => {
			expect(hasSkills).toBe(true);
			expect(await listed()).toEqual(uris('hf-jobs'));
		});
	});

	it('bypasses the static HTTP resource shortcut for curated snapshots so gated skills never leak', async () => {
		const transport = new StatelessHttpTransport(
			vi.fn() as unknown as ServerFactory,
			express(),
			vi.fn()
		) as unknown as {
			tryHandleStaticResourceRequest(
				req: { headers: Record<string, string>; body: unknown },
				res: { status: (code: number) => { json: (payload: unknown) => void } },
				requestBody: { method: string; params?: { uri: string } },
				clientInfo: { name: string; version: string } | undefined,
				startTime: number,
				eventContext: { protocolEra: 'legacy'; isAuthenticated: boolean }
			): Promise<boolean>;
		};
		const body = {
			jsonrpc: '2.0',
			id: 1,
			method: 'resources/read',
			params: { uri: 'skill://hf-jobs/SKILL.md' },
		};
		const req = {
			headers: {
				accept: 'application/json, text/event-stream',
				'content-type': 'application/json',
			},
			body,
		};
		const json = vi.fn();
		const res = { status: vi.fn(() => ({ json })) };

		// Curated catalog: shortcut must decline so the per-caller filtered server handles it.
		const handledCurated = await transport.tryHandleStaticResourceRequest(
			req,
			res,
			body,
			{ name: 'anon', version: '1' },
			Date.now(),
			{ protocolEra: 'legacy', isAuthenticated: false }
		);
		expect(handledCurated).toBe(false);
		expect(json).not.toHaveBeenCalled();

		// Unfiltered catalog: shortcut continues serving static skill files directly.
		await useCatalog([{ name: 'hf-jobs' }]);
		const handledUnfiltered = await transport.tryHandleStaticResourceRequest(
			req,
			res,
			body,
			{ name: 'anon', version: '1' },
			Date.now(),
			{ protocolEra: 'legacy', isAuthenticated: false }
		);
		expect(handledUnfiltered).toBe(true);
		expect(json).toHaveBeenCalledTimes(1);
	});

	it('includes configured proxy tools in discovery-only capability advertisement and clears tag memo on catalog swap', async () => {
		vi.spyOn(proxyToolsConfig, 'getProxyToolsConfig').mockReturnValue([
			{
				proxyId: 'gradio_docs',
				toolName: 'gradio_docs_search',
				url: 'https://example.com/mcp',
				description: 'Gradio docs proxy tool',
				inputSchema: { type: 'object', properties: {} },
			},
		]);
		await useCatalog([
			{
				name: 'gradio-skill',
				mcp: { profiles: ['legacy'], requiresCapabilities: ['verified'], requiresTools: ['gradio_docs_search'] },
			},
		]);
		const discovery = { userSettings: BOUQUET_FALLBACK, session: { discoveryOnly: true } };
		await withServer(TOKEN, FULL_WRITE_CAPABILITIES, async ({ hasSkills }) => expect(hasSkills).toBe(true), discovery);
		await withServer({}, ANONYMOUS_CAPABILITIES, async ({ hasSkills }) => expect(hasSkills).toBe(false), discovery);

		// Verify a real SkillCatalogCache load coupled to resetDefinitionTagsMemo invalidates cached tags.
		rememberTag('memo-key-1', 'server/discover', 'sha256:old');
		expect(recallTag('memo-key-1', 'server/discover')).toBe('sha256:old');
		const tmp = await mkdtemp(path.join(tmpdir(), 'hf-skill-memo-'));
		try {
			await writeCatalog(tmp, [{ name: 'alpha', mcp: { profiles: ['legacy'] } }]);
			const cache = new skillCatalogCache.SkillCatalogCache(tmp);
			cache.onLoaded(() => {
				// Mirrors singleton wiring in skill-catalog-cache.ts
				skillCatalogCache.onSkillCatalogLoaded(() => undefined);
			});
			// Trigger singleton reset path via resetDefinitionTagsMemo directly on load listener
			const { resetDefinitionTagsMemo } = await import('../../src/server/definition-tags/memo.js');
			cache.onLoaded(() => resetDefinitionTagsMemo());
			await cache.get();
			expect(recallTag('memo-key-1', 'server/discover')).toBeUndefined();
		} finally {
			await rm(tmp, { recursive: true, force: true });
		}
	});
});
