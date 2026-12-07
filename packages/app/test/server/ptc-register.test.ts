import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/server';
import { callPtcTool, FULL_WRITE_CAPABILITIES, PtcError } from '@llmindset/hf-mcp';
import { redactLoggedValue, registerPtcTools } from '../../src/server/ptc/register.js';
import * as queryLogger from '../../src/server/utils/query-logger.js';
import * as metrics from '../../src/server/ptc/metrics.js';
import {
	PTC_SERIES_BUCKETS,
	PTC_SERIES_BUCKET_MS,
	bucketCounts,
	ptcErrorBucket,
} from '../../src/shared/ptc-metrics.js';

vi.mock('@llmindset/hf-mcp', async (importOriginal) => ({
	...(await importOriginal<typeof import('@llmindset/hf-mcp')>()),
	callPtcTool: vi.fn(),
}));

type Handler = (params: Record<string, unknown>, ctx: unknown) => Promise<Record<string, unknown>>;
interface Registered {
	config: { inputSchema: { '~standard': { validate: (value: unknown) => unknown } } };
	handler: Handler;
}

function register(): Map<string, Registered> {
	const tools = new Map<string, Registered>();
	const server = {
		registerTool: (name: string, config: Registered['config'], handler: Handler) => {
			tools.set(name, { config, handler });
		},
	} as unknown as McpServer;
	registerPtcTools(server, {
		hfToken: 'hf_writetoken123456',
		user: { name: 'alice', auth: { type: 'access_token', accessToken: { role: 'write' } } } as never,
		capabilities: FULL_WRITE_CAPABILITIES,
		disabledTools: new Set(),
		logOptions: {},
	});
	return tools;
}

const CTX = { mcpReq: { signal: new AbortController().signal, _meta: {} } };

afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(callPtcTool).mockReset();
});

describe('PTC handler observability', () => {
	it('logs error: TOOL_ERROR when callPtcTool returns isError: true', async () => {
		const logSpy = vi.spyOn(queryLogger, 'logToolQuery').mockImplementation(() => {});
		const metricsSpy = vi.spyOn(metrics, 'recordPtcToolCall').mockImplementation(() => {});
		vi.mocked(callPtcTool).mockResolvedValue({
			structured: { error: 'space failed' },
			content: [{ type: 'text', text: 'space failed' }],
			isError: true,
		});
		const tools = register();
		const result = await tools.get('hf_models_search')?.handler({ query: 'llama' }, CTX);
		expect(result?.isError).toBe(true);
		expect(metricsSpy).toHaveBeenCalledWith(
			expect.anything(),
			'hf_models_search',
			expect.any(Number),
			'TOOL_ERROR',
			'ptc'
		);
		expect(logSpy).toHaveBeenCalledWith(
			'ptc:hf_models_search',
			expect.any(String),
			expect.any(Object),
			expect.objectContaining({ success: false, error: 'TOOL_ERROR' })
		);
	});

	it('returns a completed call even when query logging and metrics throw', async () => {
		vi.spyOn(queryLogger, 'logToolQuery').mockImplementation(() => {
			throw new Error('logger down');
		});
		vi.spyOn(metrics, 'recordPtcToolCall').mockImplementation(() => {
			throw new Error('metrics down');
		});
		vi.mocked(callPtcTool).mockResolvedValue({
			structured: { job: { id: 'job1' } },
			content: [{ type: 'text', text: '{}' }],
			isError: false,
		});
		const tools = register();
		const result = await tools.get('hf_job_run')?.handler({ command: ['ls'] }, CTX);
		expect(result).toMatchObject({ structuredContent: { job: { id: 'job1' } } });
		expect(result?.isError).toBeUndefined();
		expect(callPtcTool).toHaveBeenCalledTimes(1);
	});

	it('defers argument validation to callPtcTool so failures carry the ptc-error code and are counted', async () => {
		const record = vi.spyOn(metrics, 'recordPtcToolCall');
		vi.mocked(callPtcTool).mockRejectedValue(new PtcError('INVALID_ARGUMENT', 'invalid input. limit: too big'));
		const tools = register();
		const entry = tools.get('hf_models_search');
		// The advertised schema no longer rejects at the SDK layer...
		expect(entry?.config.inputSchema['~standard'].validate({ limit: 'nope' })).toEqual({ value: { limit: 'nope' } });
		// ...so the handler reports it with the code, and metrics see it.
		const result = await entry?.handler({ limit: 'nope' }, CTX);
		expect(result).toMatchObject({
			isError: true,
			_meta: { 'huggingface.co/ptc-error': { code: 'INVALID_ARGUMENT', retryable: false } },
		});
		expect(record).toHaveBeenCalledWith(
			expect.anything(),
			'hf_models_search',
			expect.any(Number),
			'INVALID_ARGUMENT',
			'ptc'
		);
	});

	it('logs only the error code when a diagnostic includes a rejected signed URL', async () => {
		const log = vi.spyOn(queryLogger, 'logToolQuery').mockImplementation(() => undefined);
		const ref = 'https://files.example.invalid/resource?sig=sample-private-signature';
		const message = `not a valid Hugging Face reference: ${ref}`;
		vi.mocked(callPtcTool).mockRejectedValue(new PtcError('INVALID_ARGUMENT', message));
		const result = await register().get('hf_repo_info')?.handler({ repo: ref }, CTX);
		expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: message }] });
		expect(log).toHaveBeenCalledWith(
			'ptc:hf_repo_info',
			'https://files.example.invalid/resource?sig=<redacted>',
			{},
			expect.objectContaining({ success: false, error: 'INVALID_ARGUMENT' })
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain('sample-private-signature');
	});

	it('logs uri/ref values without credentials', async () => {
		const log = vi.spyOn(queryLogger, 'logToolQuery').mockImplementation(() => undefined);
		vi.mocked(callPtcTool).mockResolvedValue({ structured: {}, content: [], isError: false });
		const tools = register();
		await tools
			.get('hf_repo_info')
			?.handler({ uri: 'https://user:pa55@huggingface.co/org/model?token=hf_abcdefghijklmnop&revision=main' }, CTX);
		const logged = String(log.mock.calls[0]?.[1]);
		expect(logged).not.toContain('pa55');
		expect(logged).not.toContain('hf_abcdefghijklmnop');
		expect(logged).toContain('revision=main');
	});

	it('records INTERNAL in metrics for unexpected TypeError while returning sanitized UPSTREAM_UNAVAILABLE', async () => {
		const logSpy = vi.spyOn(queryLogger, 'logToolQuery').mockImplementation(() => {});
		const metricsSpy = vi.spyOn(metrics, 'recordPtcToolCall').mockImplementation(() => {});
		vi.mocked(callPtcTool).mockRejectedValue(new TypeError('cannot read properties of undefined'));
		const result = await register().get('hf_models_search')?.handler({ query: 'llama' }, CTX);
		expect(result).toMatchObject({
			isError: true,
			_meta: { 'huggingface.co/ptc-error': { code: 'UPSTREAM_UNAVAILABLE', retryable: true } },
		});
		expect(metricsSpy).toHaveBeenCalledWith(
			expect.anything(),
			'hf_models_search',
			expect.any(Number),
			'INTERNAL',
			'ptc'
		);
		expect(logSpy).toHaveBeenCalledWith(
			'ptc:hf_models_search',
			'llama',
			{},
			expect.objectContaining({ success: false, error: 'INTERNAL' })
		);
	});
});

describe('PTC metrics aggregation & error taxonomy', () => {
	afterEach(() => {
		metrics.resetPtcMetricsForTests();
	});

	it('aggregates per-tool, per-bouquet, per-client errorCodes, byBouquet, and maxDurationMs', () => {
		metrics.resetPtcMetricsForTests();
		const clientA = { name: 'client-a', version: '1.0' };
		const clientB = { name: 'client-b', version: '2.0' };

		metrics.recordPtcToolCall(clientA, 'hf_models_search', 120, undefined, 'ptc');
		metrics.recordPtcToolCall(clientA, 'hf_models_search', 450, 'INVALID_ARGUMENT', 'ptc');
		metrics.recordPtcToolCall(clientB, 'hf_models_search', 200, 'UPSTREAM_HTTP', 'codemode');
		metrics.recordPtcToolCall(clientB, 'hf_models_search', 80, 'UPSTREAM_HTTP', 'codemode');

		const snap = metrics.getPtcMetrics();
		const search = snap.tools.find((t) => t.name === 'hf_models_search');
		const uncalled = snap.tools.find((t) => t.name === 'hf_repo_info');

		expect(search).toMatchObject({
			calls: 4,
			errors: 3,
			errorCodes: { INVALID_ARGUMENT: 1, UPSTREAM_HTTP: 2 },
			maxDurationMs: 450,
			byBouquet: {
				ptc: { calls: 2, errors: 1, errorCodes: { INVALID_ARGUMENT: 1 } },
				codemode: { calls: 2, errors: 2, errorCodes: { UPSTREAM_HTTP: 2 } },
			},
		});
		expect(uncalled).toMatchObject({
			calls: 0,
			errors: 0,
			errorCodes: {},
			maxDurationMs: 0,
			byBouquet: {},
		});
		expect(snap.bouquets.ptc.errorCodes).toEqual({ INVALID_ARGUMENT: 1 });
		expect(snap.bouquets.codemode.errorCodes).toEqual({ UPSTREAM_HTTP: 2 });
		expect(snap.bouquets.openaiptc.errorCodes).toEqual({});

		const cA = snap.clients.find((c) => c.name === 'client-a');
		const cB = snap.clients.find((c) => c.name === 'client-b');
		expect(cA?.errorCodes).toEqual({ INVALID_ARGUMENT: 1 });
		expect(cB?.errorCodes).toEqual({ UPSTREAM_HTTP: 2 });
	});

	it('classifies error codes into buckets with ptcErrorBucket and bucketCounts', () => {
		expect(ptcErrorBucket('TOOL_ERROR')).toBe('tool');
		for (const code of [
			'INVALID_ARGUMENT',
			'INVALID_CURSOR',
			'NOT_FOUND',
			'AUTH_REQUIRED',
			'FORBIDDEN',
			'CONFLICT',
			'UNSUPPORTED',
			'CANCELLED',
		]) {
			expect(ptcErrorBucket(code)).toBe('caller');
		}
		for (const code of ['UPSTREAM_HTTP', 'UPSTREAM_RESPONSE', 'UPSTREAM_UNAVAILABLE', 'INTERNAL', 'SOMETHING_NEW']) {
			expect(ptcErrorBucket(code)).toBe('server');
		}
		expect(
			bucketCounts({
				INVALID_ARGUMENT: 3,
				NOT_FOUND: 2,
				TOOL_ERROR: 4,
				UPSTREAM_HTTP: 1,
				INTERNAL: 2,
				UNKNOWN_FUTURE_CODE: 5,
			})
		).toEqual({ server: 8, caller: 5, tool: 4 });
	});

	it('tracks a 24h 5-minute rolling time series with bouquet breakdown and rollover', () => {
		vi.useFakeTimers();
		try {
			const base = Date.UTC(2026, 11, 7, 10, 0, 0);
			vi.setSystemTime(base);
			metrics.resetPtcMetricsForTests();

			metrics.recordPtcToolCall({ name: 'a' }, 'hf_models_search', 10, undefined, 'ptc');
			metrics.recordPtcToolCall({ name: 'a' }, 'hf_models_search', 20, 'INVALID_ARGUMENT', 'ptc');
			metrics.recordPtcToolCall({ name: 'b' }, 'hf_models_search', 30, 'INTERNAL', 'bench');

			vi.setSystemTime(base + PTC_SERIES_BUCKET_MS);
			metrics.recordPtcToolCall({ name: 'c' }, 'hf_models_search', 15, 'TOOL_ERROR', 'codemode');

			const snap = metrics.getPtcMetrics();
			expect(snap.series).toHaveLength(PTC_SERIES_BUCKETS);
			const prev = snap.series[PTC_SERIES_BUCKETS - 2];
			const curr = snap.series[PTC_SERIES_BUCKETS - 1];
			expect(prev).toEqual({
				startMs: base,
				calls: 3,
				server: 1,
				caller: 1,
				tool: 0,
				byBouquet: {
					ptc: { calls: 2, server: 0, caller: 1, tool: 0 },
					bench: { calls: 1, server: 1, caller: 0, tool: 0 },
				},
			});
			expect(curr).toEqual({
				startMs: base + PTC_SERIES_BUCKET_MS,
				calls: 1,
				server: 0,
				caller: 0,
				tool: 1,
				byBouquet: {
					codemode: { calls: 1, server: 0, caller: 0, tool: 1 },
				},
			});

			// Advance past 24h: old buckets roll off cleanly.
			vi.setSystemTime(base + PTC_SERIES_BUCKETS * PTC_SERIES_BUCKET_MS);
			const rolled = metrics.getPtcMetrics();
			expect(rolled.series[0]?.startMs).toBe(base + PTC_SERIES_BUCKET_MS);
			expect(rolled.series[0]?.calls).toBe(1);
			expect(rolled.series[PTC_SERIES_BUCKETS - 1]?.calls).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('redactLoggedValue', () => {
	it('removes userinfo, token-like parameters and bare HF tokens', () => {
		expect(redactLoggedValue('https://a:b@host/x')).toBe('https://<redacted>@host/x');
		expect(redactLoggedValue('https://h/p?X-Amz-Signature=abc&api_key=k&sig=s&q=ok')).toBe(
			'https://h/p?X-Amz-Signature=<redacted>&api_key=<redacted>&sig=<redacted>&q=ok'
		);
		expect(redactLoggedValue('use hf_AbCdEfGh12345678 please')).toBe('use hf_<redacted> please');
		expect(redactLoggedValue('hf://models/org/name')).toBe('hf://models/org/name');
		expect(redactLoggedValue('bert base uncased')).toBe('bert base uncased');
	});
});
