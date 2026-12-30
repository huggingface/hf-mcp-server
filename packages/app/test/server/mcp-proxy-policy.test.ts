import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { McpServer } from '@modelcontextprotocol/server';
import { ANONYMOUS_CAPABILITIES, FULL_WRITE_CAPABILITIES } from '@llmindset/hf-mcp';
import { createProxyServerFactory, registerProxyToolsFromConfig } from '../../src/server/mcp-proxy.js';
import { McpApiClient } from '../../src/server/utils/mcp-api-client.js';
import { logger } from '../../src/server/utils/logger.js';
import * as gradioDiscovery from '../../src/server/utils/gradio-discovery.js';
import { createProxyAppResourceUri } from '../../src/server/utils/proxy-apps.js';
import { getProxyToolsConfig, type ProxyToolDefinition } from '../../src/server/utils/proxy-tools-config.js';
import { logToolQuery } from '../../src/server/utils/query-logger.js';
import {
	callStreamableHttpTool,
	readStreamableHttpResource,
} from '../../src/server/utils/streamable-http-tool-caller.js';
import { DEFAULT_SETTINGS } from '../../src/shared/settings.js';
import type { ServerFactory } from '../../src/server/transport/base-transport.js';

vi.mock('../../src/server/utils/streamable-http-tool-caller.js', () => ({
	callStreamableHttpTool: vi.fn(),
	readStreamableHttpResource: vi.fn(),
}));
vi.mock('../../src/server/utils/proxy-tools-config.js', () => ({
	getProxyToolsConfig: vi.fn(),
}));
vi.mock('../../src/server/utils/query-logger.js', () => ({
	logToolQuery: vi.fn(),
}));

const HF_TOKEN = 'hf_dummy_caller_token';
const UPSTREAM_URI = 'ui://remote/app.html';

function proxyConfig(overrides: Partial<ProxyToolDefinition> = {}): ProxyToolDefinition {
	return {
		proxyId: 'remote',
		toolName: 'remote_action',
		upstreamToolName: 'action',
		url: 'https://upstream.example/mcp',
		inputSchema: { type: 'object', properties: {} },
		meta: { ui: { resourceUri: UPSTREAM_URI }, hfProxy: { discoveredFrom: 'remote_discovery' } },
		...overrides,
	};
}

function createServer(): McpServer {
	return new McpServer({ name: 'proxy-policy-test', version: '1.0.0' });
}

async function withClient(server: McpServer, run: (client: Client) => Promise<void>): Promise<void> {
	const client = new Client({ name: 'policy-test-client', version: '1.0.0' });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	try {
		await Promise.all([server.connect(st), client.connect(ct)]);
		await run(client);
	} finally {
		await client.close();
		await server.close();
	}
}

async function invokeProxy(client: Client): Promise<void> {
	const tool = (await client.listTools()).tools.find((tool) => tool.name === 'remote_action');
	expect(tool).toBeDefined();
	const localUri = createProxyAppResourceUri('remote', UPSTREAM_URI);
	expect(tool?._meta?.ui).toEqual({ resourceUri: localUri });
	expect((await client.callTool({ name: 'remote_action', arguments: {} })).isError).not.toBe(true);
	expect((await client.readResource({ uri: localUri })).contents).toEqual([
		{ uri: localUri, mimeType: 'text/html;profile=mcp-app', text: '<html>dummy app</html>' },
	]);
}

function expectDownstreamToken(token: string | undefined): void {
	expect(callStreamableHttpTool).toHaveBeenLastCalledWith(
		'https://upstream.example/mcp',
		'action',
		{},
		token,
		undefined
	);
	expect(readStreamableHttpResource).toHaveBeenLastCalledWith('https://upstream.example/mcp', UPSTREAM_URI, token);
}

beforeEach(() => {
	vi.stubEnv('DISABLE_TOOLS', '');
	vi.stubEnv('PROXY_TOKEN', 'hf_dummy_startup_token');
	vi.mocked(callStreamableHttpTool).mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
	vi.mocked(readStreamableHttpResource).mockResolvedValue({
		contents: [{ uri: UPSTREAM_URI, mimeType: 'text/html;profile=mcp-app', text: '<html>dummy app</html>' }],
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});

describe('runtime proxy access policy', () => {
	const selections = [undefined, ['remote'], ['remote_action'], ['remote_discovery']];
	for (const allowAnonymous of [undefined, false]) {
		it.each(selections.map((enabledToolIds) => ({ enabledToolIds })))(
			`rejects anonymous direct calls regardless of selection when allowAnonymous=${String(allowAnonymous)} (%j)`,
			async ({ enabledToolIds }) => {
				const server = createServer();
				// Keep list methods available so we can verify proxy tools AND resources are absent.
				server.registerTool('local', { inputSchema: {} }, async () => ({ content: [] }));
				server.registerResource('local', 'test://local', {}, async () => ({ contents: [] }));
				registerProxyToolsFromConfig(
					server,
					[proxyConfig({ allowAnonymous })],
					undefined,
					ANONYMOUS_CAPABILITIES,
					enabledToolIds,
					{
						isAuthenticated: true, // Logging context is not an authentication credential.
					}
				);

				await withClient(server, async (client) => {
					expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['local']);
					expect((await client.listResources()).resources.map((resource) => resource.uri)).toEqual(['test://local']);
					await expect(client.callTool({ name: 'remote_action', arguments: {} })).rejects.toThrow();
					await expect(
						client.readResource({ uri: createProxyAppResourceUri('remote', UPSTREAM_URI) })
					).rejects.toThrow();
				});
				expect(callStreamableHttpTool).not.toHaveBeenCalled();
				expect(readStreamableHttpResource).not.toHaveBeenCalled();
			}
		);
	}

	it.each([undefined, true, false])(
		'allows explicit public access without credentials (forward=%s)',
		async (forwardHfToken) => {
			const server = createServer();
			registerProxyToolsFromConfig(
				server,
				[proxyConfig({ allowAnonymous: true, forwardHfToken })],
				undefined,
				ANONYMOUS_CAPABILITIES
			);
			await withClient(server, invokeProxy);
			expectDownstreamToken(undefined);
		}
	);

	it('still honors disabled tools and empty selections for authenticated callers', async () => {
		vi.stubEnv('DISABLE_TOOLS', 'remote_action');
		for (const enabledToolIds of [undefined, []]) {
			const server = createServer();
			const registerTool = vi.spyOn(server, 'registerTool');
			const registerResource = vi.spyOn(server, 'registerResource');
			registerProxyToolsFromConfig(server, [proxyConfig()], HF_TOKEN, FULL_WRITE_CAPABILITIES, enabledToolIds);
			expect(registerTool).not.toHaveBeenCalled();
			expect(registerResource).not.toHaveBeenCalled();
			await server.close();
		}
		vi.stubEnv('DISABLE_TOOLS', '');
		const server = createServer();
		const registerTool = vi.spyOn(server, 'registerTool');
		registerProxyToolsFromConfig(server, [proxyConfig()], HF_TOKEN, FULL_WRITE_CAPABILITIES, []);
		expect(registerTool).not.toHaveBeenCalled();
		await server.close();
	});
});

describe('runtime proxy credential forwarding', () => {
	it('discovers valid saved Spaces when the Gradio option is absent', async () => {
		vi.mocked(getProxyToolsConfig).mockReturnValue([]);
		const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
		const discover = vi.spyOn(gradioDiscovery, 'getGradioSpaces').mockResolvedValue([]);
		const api = new McpApiClient({ type: 'external', externalUrl: 'https://settings.example' });
		const factory = createProxyServerFactory(api, async () => ({
			server: createServer(),
			capabilities: FULL_WRITE_CAPABILITIES,
		}));
		const { server } = await factory(
			{ authorization: `Bearer ${HF_TOKEN}` },
			{
				builtInTools: [],
				spaceTools: [
					{ _id: '1', name: 'owner/name#fragment', subdomain: 'ignored', emoji: '' },
					{ _id: '2', name: 'org/saved', subdomain: 'org-saved', emoji: '' },
					{ _id: '3', name: 'org/saved', subdomain: 'org-saved', emoji: '' },
				],
			}
		);
		expect(discover).toHaveBeenCalledExactlyOnceWith(['org/saved'], HF_TOKEN);
		expect(warn).toHaveBeenCalledExactlyOnceWith({ rejectedCount: 1 }, 'Skipping invalid saved Gradio Space IDs');
		await server.close();
	});

	it.each(['org/legacy', 'skip-saved'])('does not bind cached aliases to saved Spaces for %s', async (gradio) => {
		vi.mocked(getProxyToolsConfig).mockReturnValue([]);
		const discover = vi.spyOn(gradioDiscovery, 'getGradioSpaces').mockResolvedValue([]);
		const api = new McpApiClient({ type: 'external', externalUrl: 'https://settings.example' });
		const getSettings = vi.spyOn(api, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
		const factory = createProxyServerFactory(api, async () => {
			const server = createServer();
			server.registerTool('local', { inputSchema: {} }, async () => ({ content: [] }));
			return { server, capabilities: FULL_WRITE_CAPABILITIES };
		});
		const headers = { authorization: `Bearer ${HF_TOKEN}`, 'x-mcp-gradio': gradio };
		const { server } = await factory(headers, {
			builtInTools: [],
			spaceTools: [{ _id: '1', name: 'org/saved', subdomain: 'org-saved', emoji: '' }],
		});
		await withClient(server, async (client) => {
			expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['local']);
			await expect(client.callTool({ name: 'gr1_generate', arguments: {} })).rejects.toThrow();
		});
		const withoutSettings = await factory(headers);
		await withoutSettings.server.close();
		expect(getSettings).not.toHaveBeenCalled();
		expect(discover).not.toHaveBeenCalled();
	});

	it('skips saved Space lookup and discovery for authenticated named bouquets', async () => {
		vi.mocked(getProxyToolsConfig).mockReturnValue([]);
		const discover = vi.spyOn(gradioDiscovery, 'getGradioSpaces').mockResolvedValue([]);
		const api = new McpApiClient({ type: 'external', externalUrl: 'https://settings.example' });
		const getSettings = vi.spyOn(api, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
		const factory = createProxyServerFactory(api, async () => ({
			server: createServer(),
			capabilities: FULL_WRITE_CAPABILITIES,
		}));
		const { server } = await factory({ authorization: `Bearer ${HF_TOKEN}`, 'x-mcp-bouquet': 'search' });
		expect(getSettings).not.toHaveBeenCalled();
		expect(discover).not.toHaveBeenCalled();
		await server.close();
	});

	for (const allowAnonymous of [undefined, false, true]) {
		it.each([undefined, true, false])(
			`allows authenticated access with allowAnonymous=${String(allowAnonymous)}, forwarding=%s`,
			async (forwardHfToken) => {
				const server = createServer();
				registerProxyToolsFromConfig(
					server,
					[proxyConfig({ allowAnonymous, forwardHfToken })],
					HF_TOKEN,
					FULL_WRITE_CAPABILITIES,
					['remote']
				);
				await withClient(server, invokeProxy);
				expectDownstreamToken(forwardHfToken === false ? undefined : HF_TOKEN);
			}
		);
	}

	it('keeps authenticated discovery/settings and logging context when downstream forwarding is disabled', async () => {
		const config = proxyConfig({ allowAnonymous: false, forwardHfToken: false });
		vi.mocked(getProxyToolsConfig).mockReturnValue([config]);
		const api = new McpApiClient({ type: 'external', externalUrl: 'https://settings.example' });
		const getSettings = vi.spyOn(api, 'getSettings').mockResolvedValue(DEFAULT_SETTINGS);
		const originalFactory = vi.fn<ServerFactory>(async () => ({
			server: createServer(),
			enabledToolIds: ['remote'],
			capabilities: {
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			},
		}));
		const headers = { authorization: `Bearer ${HF_TOKEN}`, 'x-mcp-gradio': 'none' };
		const context = { isAuthenticated: true, userHash: 'dummy-user', requestId: 'dummy-request' };
		const { server } = await createProxyServerFactory(api, originalFactory)(headers, undefined, false, context);

		// gradio=none skips saved Space tools lookup.
		expect(getSettings).not.toHaveBeenCalled();
		expect(originalFactory).toHaveBeenCalledWith(headers, undefined, false, context);
		await withClient(server, invokeProxy);
		expectDownstreamToken(undefined);
		expect(logToolQuery).toHaveBeenCalledWith(
			'remote_action',
			'action',
			{},
			expect.objectContaining({ ...context, success: true })
		);
		expect(headers.authorization).toBe(`Bearer ${HF_TOKEN}`);
	});

	it('blocks unverified bearer tokens (isVerified=false) from private forwardHfToken=false proxies', async () => {
		const config = proxyConfig({ allowAnonymous: false, forwardHfToken: false });
		vi.mocked(getProxyToolsConfig).mockReturnValue([config]);
		const api = new McpApiClient({ type: 'static' });
		const originalFactory = vi.fn<ServerFactory>(async () => {
			const s = createServer();
			s.registerTool('local', { inputSchema: {} }, async () => ({ content: [] }));
			return {
				server: s,
				enabledToolIds: ['remote'],
				capabilities: {
					isAuthenticated: true,
					isVerified: false,
					canCreateRepos: false,
					canWriteFiles: false,
					canReadJobs: true,
					canManageJobsAndSandboxes: false,
				},
			};
		});
		const headers = { authorization: `Bearer ${HF_TOKEN}`, 'x-mcp-gradio': 'none' };
		const { server } = await createProxyServerFactory(api, originalFactory)(headers, undefined, false, {
			isAuthenticated: true,
		});
		await withClient(server, async (client) => {
			expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['local']);
			await expect(client.callTool({ name: 'remote_action', arguments: {} })).rejects.toThrow();
		});
		expect(callStreamableHttpTool).not.toHaveBeenCalled();
	});

	it('does not mutate shared configuration or leak credentials between request registrations', async () => {
		const config = Object.freeze(proxyConfig({ allowAnonymous: true, forwardHfToken: true }));
		const snapshot = JSON.stringify(config);
		const first = createServer();
		const second = createServer();
		const anonymous = createServer();
		registerProxyToolsFromConfig(first, [config], HF_TOKEN, FULL_WRITE_CAPABILITIES);
		registerProxyToolsFromConfig(second, [config], 'hf_dummy_second_caller', FULL_WRITE_CAPABILITIES);
		registerProxyToolsFromConfig(anonymous, [config], undefined, ANONYMOUS_CAPABILITIES);
		await withClient(first, invokeProxy);
		expectDownstreamToken(HF_TOKEN);
		await withClient(second, invokeProxy);
		expectDownstreamToken('hf_dummy_second_caller');
		await withClient(anonymous, invokeProxy);
		expectDownstreamToken(undefined);
		expect(JSON.stringify(config)).toBe(snapshot);
	});

	it('keeps the first duplicate registration and its resource forwarding policy', async () => {
		const server = createServer();
		registerProxyToolsFromConfig(
			server,
			[proxyConfig({ forwardHfToken: false }), proxyConfig({ forwardHfToken: true })],
			HF_TOKEN,
			FULL_WRITE_CAPABILITIES
		);
		// Exercise the existing-server duplicate guard as well as duplicates within one config list.
		registerProxyToolsFromConfig(server, [proxyConfig({ forwardHfToken: true })], HF_TOKEN, FULL_WRITE_CAPABILITIES);
		await withClient(server, async (client) => {
			expect((await client.listTools()).tools).toHaveLength(1);
			expect((await client.listResources()).resources).toHaveLength(1);
			await invokeProxy(client);
		});
		expectDownstreamToken(undefined);
	});
});
