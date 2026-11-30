import { afterEach, describe, expect, it, vi } from 'vitest';
import { HF_FS_TOOL_ID } from '@llmindset/hf-mcp';
import { McpApiClient, type ApiClientConfig } from '../../../src/server/utils/mcp-api-client.js';
import { ANONYMOUS_BUILTIN_TOOL_IDS } from '../../../src/server/utils/tool-selection-strategy.js';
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

	it('extracts recognized experimental feature flags, preserves saved spaceTools, and respects explicit experimental: [] over legacy builtInTools', async () => {
		const savedSpace = { _id: '1', name: 'legacy/space', subdomain: 'legacy-space', emoji: '🧪' };
		const fetchMock = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(
				Response.json({
					experimental: ['exp_feature_a', 'unknown_flag'],
					spaceTools: [savedSpace],
				})
			)
			.mockResolvedValueOnce(
				Response.json({
					experimental: [],
					builtInTools: ['exp_feature_a'],
					spaceTools: [],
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

		const settings = await client.getSettings(undefined, ['exp_feature_a']);
		expect(settings.experimental).toEqual(['exp_feature_a']);
		expect(settings.builtInTools).toContain('exp_feature_a');
		expect(settings.builtInTools).not.toContain('unknown_flag');
		expect(settings.spaceTools).toEqual([savedSpace]);

		// Explicit empty experimental array must win over legacy builtInTools
		const optedOut = await client.getSettings(undefined, ['exp_feature_a']);
		expect(optedOut.experimental).toEqual([]);
		expect(optedOut.builtInTools).not.toContain('exp_feature_a');
	});
});
