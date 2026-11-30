import { afterEach, describe, expect, it, vi } from 'vitest';
import { HF_FS_TOOL_ID } from '@llmindset/hf-mcp';
import { McpApiClient, type ApiClientConfig } from '../../../src/server/utils/mcp-api-client.js';
import { ANONYMOUS_BUILTIN_TOOL_IDS } from '../../../src/server/utils/tool-selection-strategy.js';
import { DEFAULT_SETTINGS } from '../../../src/shared/settings.js';
import type { TransportInfo } from '../../../src/shared/transport-info.js';

const transportInfo: TransportInfo = {
	transport: 'streamableHttpJson',
	port: 3000,
	defaultHfTokenSet: false,
	externalApiMode: true,
	stdioClient: null,
};

describe('McpApiClient fallback settings', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('returns DEFAULT_SETTINGS directly in static mode', async () => {
		const client = new McpApiClient({ type: 'static' }, transportInfo);
		expect(await client.getSettings()).toBe(DEFAULT_SETTINGS);
	});

	it('exposes hf_fs without default proxied Space tools for anonymous external settings requests', async () => {
		const config: ApiClientConfig = {
			type: 'external',
			externalUrl: 'https://api.example.com/settings',
		};
		const client = new McpApiClient(config, transportInfo);

		const settings = await client.getSettings();

		expect(settings.builtInTools).toEqual([...ANONYMOUS_BUILTIN_TOOL_IDS]);
		expect(settings.builtInTools).toContain(HF_FS_TOOL_ID);
		expect(settings.spaceTools).toEqual([]);
	});

	it('ignores unrecognized experimental flags and legacy builtInTools while preserving saved spaceTools', async () => {
		const savedSpace = { _id: '1', name: 'legacy/space', subdomain: 'legacy-space', emoji: '🧪' };
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
			Response.json({
				experimental: ['unknown_flag'],
				builtInTools: ['legacy_ignored'],
				spaceTools: [savedSpace],
			})
		);
		vi.stubGlobal('fetch', fetchMock);
		const client = new McpApiClient(
			{
				type: 'external',
				externalUrl: 'http://localhost:3000/settings',
				hfToken: 'token',
			},
			transportInfo
		);

		const settings = await client.getSettings();
		expect(settings.experimental).toEqual([]);
		expect(settings.builtInTools).toEqual([...DEFAULT_SETTINGS.builtInTools]);
		expect(settings.spaceTools).toEqual([savedSpace]);
	});
});
