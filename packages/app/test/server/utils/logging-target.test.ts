import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLoggingTarget } from '../../../src/server/utils/logging-target.js';

const { pino } = vi.hoisted(() => ({
	pino: Object.assign(
		vi.fn(() => ({ info: vi.fn() })),
		{ stdTimeFunctions: { isoTime: () => '' } }
	),
}));
vi.mock('pino', () => ({ default: pino }));

describe('HF log destination', () => {
	beforeEach(() => {
		vi.stubEnv('LOGGING_DATASET_ID', undefined);
		vi.stubEnv('LOGGING_BUCKET_ID', undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
		pino.mockClear();
	});

	it('keeps logging opt-in and selects a single destination', () => {
		expect(getLoggingTarget()).toBeUndefined();
		vi.stubEnv('LOGGING_DATASET_ID', 'org/logs');
		vi.stubEnv('LOGGING_BUCKET_ID', ' ');
		expect(getLoggingTarget()).toEqual({ type: 'dataset', name: 'org/logs' });
		vi.stubEnv('LOGGING_BUCKET_ID', ' org/active ');
		expect(getLoggingTarget()).toEqual({ type: 'bucket', name: 'org/active' });
	});

	it('registers all six log streams with only a bucket configured', async () => {
		vi.stubEnv('LOGGING_BUCKET_ID', 'org/active');
		vi.stubEnv('LOGGING_HF_TOKEN', 'test-token');
		vi.stubEnv('NODE_ENV', 'production');
		vi.stubEnv('VITEST', 'false');
		for (const key of ['LOG_QUERY_EVENTS', 'LOG_SYSTEM_EVENTS', 'LOG_SKILL_EVENTS', 'LOG_MCP_EVENTS']) {
			vi.stubEnv(key, 'true');
		}
		await import('../../../src/server/utils/logger.js');
		await import('../../../src/server/utils/skill-event-logger.js');
		await import('../../../src/server/utils/mcp-event-logger.js');
		expect(pino).toHaveBeenCalledTimes(6);
		for (const logType of ['Query', 'System', 'Gradio', 'Skill', 'Event']) {
			expect(pino).toHaveBeenCalledWith(
				expect.objectContaining({
					transport: expect.objectContaining({ options: expect.objectContaining({ logType }) }),
				})
			);
		}
		expect(pino).toHaveBeenCalledWith(
			expect.objectContaining({ transport: expect.objectContaining({ targets: expect.any(Array) }) })
		);
	});
});
