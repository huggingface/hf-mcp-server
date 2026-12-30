import { afterEach, describe, expect, it, vi } from 'vitest';
import { callGradioToolWithHeaders } from '../src/space/utils/gradio-caller.js';
import { SpaceHttpError } from '../src/space/utils/space-http.js';

const mcpUrl = 'https://demo.hf.space/gradio_api/mcp/';
const legacyUrl = `${mcpUrl}http/`;

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe('Gradio Streamable HTTP endpoints', () => {
	it.each([
		'https://example.org',
		'https://hf.space',
		'https://demo.hf.space.example.org',
		'https://demo.hf.space:8443',
		'http://demo.hf.space',
		'http://localhost:7860',
	])('refuses authenticated requests to %s before fetch', async (origin) => {
		const fetch = vi.fn();
		vi.stubGlobal('fetch', fetch);
		await expect(callGradioToolWithHeaders(`${origin}/gradio_api/mcp/`, 'predict', {}, 'hf_test')).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});

	it('still supports custom Gradio endpoints without credentials', async () => {
		vi.stubEnv('GRADIO_SKIP_INITIALIZE', 'true');
		const fetch = vi.fn((_url: string, init: RequestInit) => {
			expect(new Headers(init.headers).has('X-HF-Authorization')).toBe(false);
			return new Response(null, { status: 404 });
		});
		vi.stubGlobal('fetch', fetch);
		await expect(
			callGradioToolWithHeaders('https://example.org/gradio_api/mcp/', 'predict', {}, undefined)
		).rejects.toMatchObject({ status: 404 });
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each([404, 405])('falls back on initialize HTTP %i and calls the tool once', async (status) => {
		vi.stubEnv('GRADIO_SKIP_INITIALIZE', 'false');
		const requests: string[] = [];
		vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
			expect(new Headers(init.headers).get('X-HF-Authorization')).toBe('Bearer hf_test');
			if (init.method === 'GET') return new Response(null, { status: 405 });
			const { method, id } = JSON.parse(String(init.body)) as { method: string; id?: number };
			requests.push(`${method} ${url}`);
			if (url === mcpUrl) return new Response(null, { status });
			if (method === 'notifications/initialized') return new Response(null, { status: 202 });
			const result =
				method === 'initialize'
					? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
					: { content: [{ type: 'text', text: 'hello' }] };
			return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'X-Proxied-Replica': 'test-abc' } });
		});

		const { result, capturedHeaders } = await callGradioToolWithHeaders(mcpUrl, 'predict', {}, 'hf_test');
		expect(result.content).toEqual([{ type: 'text', text: 'hello' }]);
		expect(capturedHeaders['x-proxied-replica']).toBe('test-abc');
		expect(requests).toEqual([
			`initialize ${mcpUrl}`,
			`initialize ${legacyUrl}`,
			`notifications/initialized ${legacyUrl}`,
			`tools/call ${legacyUrl}`,
		]);
	});

	it('reports an unsupported endpoint when neither path accepts initialization', async () => {
		vi.stubEnv('GRADIO_SKIP_INITIALIZE', 'false');
		const fetch = vi.fn(() => new Response(null, { status: 404 }));
		vi.stubGlobal('fetch', fetch);
		await expect(callGradioToolWithHeaders(mcpUrl, 'predict', {}, undefined)).rejects.toBeInstanceOf(SpaceHttpError);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it('does not fall back based on text in an upstream error', async () => {
		vi.stubEnv('GRADIO_SKIP_INITIALIZE', 'false');
		const fetch = vi.fn(() => new Response('Backend returned HTTP 404', { status: 502 }));
		vi.stubGlobal('fetch', fetch);
		await expect(callGradioToolWithHeaders(mcpUrl, 'predict', {}, undefined)).rejects.toMatchObject({ status: 502 });
		expect(fetch).toHaveBeenCalledOnce();
	});

	it('never retries a tools/call when initialization is skipped', async () => {
		vi.stubEnv('GRADIO_SKIP_INITIALIZE', 'true');
		const fetch = vi.fn(() => new Response(null, { status: 404 }));
		vi.stubGlobal('fetch', fetch);
		await expect(callGradioToolWithHeaders(mcpUrl, 'predict', {}, undefined)).rejects.toMatchObject({ status: 404 });
		expect(fetch).toHaveBeenCalledOnce();
	});
});
