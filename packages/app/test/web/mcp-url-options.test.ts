import type { Request } from 'express';
import { describe, expect, it } from 'vitest';
import { BOUQUETS } from '../../src/shared/bouquet-presets.js';
import { extractQueryParamsToHeaders } from '../../src/server/utils/query-params.js';
import { isPtcProfile } from '../../src/server/ptc/profile.js';
import { MCP_URL_BASE, MCP_URL_OPTIONS, MCP_URL_PRESETS } from '../../src/web/lib/mcp-url-options.js';

describe('welcome page URL reference', () => {
	it('provides working example URLs that preserve the sign-in request', () => {
		const expectedHeaders = [
			{ 'x-mcp-bouquet': 'files' },
			{ 'x-mcp-mix': 'jobs,sandbox' },
			{ 'x-mcp-gradio': 'victor/websearch' },
			{ 'x-mcp-no-image-content': 'true' },
		];

		expect(MCP_URL_OPTIONS).toHaveLength(expectedHeaders.length);
		MCP_URL_OPTIONS.forEach((option, index) => {
			const url = new URL(`${MCP_URL_BASE}&${option.query}`);
			expect(url.origin + url.pathname).toBe('https://huggingface.co/mcp');
			const headers: Record<string, string> = {};
			extractQueryParamsToHeaders({ query: Object.fromEntries(url.searchParams) } as Request, headers);
			expect(headers).toEqual({ 'x-mcp-force-auth': 'true', ...expectedHeaders[index] });
		});
	});

	it('keeps the curated preset descriptions aligned with the server tool groups', () => {
		// Deliberately explicit: changes to these tool groups should prompt a copy review.
		const advertisedTools: Record<string, string[]> = {
			files: ['hf_fs'],
			jobs: ['hf_jobs'],
			sandbox: ['hf_sandbox', 'hf_sandbox_exec', 'hf_sandbox_fs'],
			intern: [
				'hf_fs_write',
				'hf_sandbox',
				'hf_sandbox_exec',
				'hf_sandbox_fs',
				'create_repo',
				'hub_repo_details',
				'hf_jobs',
			],
		};
		const keys = MCP_URL_PRESETS.map(({ key }) => key).filter((key) => key !== 'ptc');
		expect(keys.sort()).toEqual(Object.keys(advertisedTools).sort());
		for (const key of keys) {
			expect(BOUQUETS[key]?.builtInTools).toEqual(advertisedTools[key]);
		}
	});

	it('lists the PTC profile under its served bouquet name', () => {
		const ptc = MCP_URL_PRESETS.find(({ key }) => key === 'ptc');
		expect(ptc).toBeDefined();
		expect(isPtcProfile({ 'x-mcp-bouquet': 'ptc' })).toBe(true);
		expect(isPtcProfile({ 'x-mcp-bouquet': 'codemode' })).toBe(true);
		expect(isPtcProfile({ 'x-mcp-bouquet': 'openaiptc' })).toBe(true);
		expect(isPtcProfile({ 'x-mcp-bouquet': 'bench' })).toBe(true);
		expect(ptc?.description).toContain('codemode');
	});
});
