import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import {
	HfDatasetLogger,
	type HfDatasetTransportOptions,
	type LogEntry,
	redactHfTokens,
	redactSensitiveLogValues,
} from '../../../src/server/utils/hf-dataset-transport.js';
import type { CommitOutput, uploadFile } from '@huggingface/hub';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, rmSync, existsSync } from 'node:fs';

describe('HfDatasetLogger', () => {
	let logger: HfDatasetLogger;
	let testTempDir: string;

	beforeEach(() => {
		// Create isolated temp directory for each test
		testTempDir = join(tmpdir(), `hf-test-${Date.now()}`);
		mkdirSync(testTempDir, { recursive: true });
	});

	afterEach(async () => {
		if (logger) {
			await logger.destroy();
		}
		vi.useRealTimers();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		// Clean up temp directory
		if (existsSync(testTempDir)) {
			rmSync(testTempDir, { recursive: true, force: true });
		}
	});

	function createTestLogger(options: Partial<HfDatasetTransportOptions> = {}) {
		// Create a stub upload function that tracks calls
		const uploadCalls: unknown[] = [];
		const uploadStub = async (params: unknown): Promise<CommitOutput> => {
			uploadCalls.push(params);
			return {
				commit: { url: 'test-url', oid: 'test-oid' },
				hookOutput: 'test-hook-output',
			};
		};

		const logger = new HfDatasetLogger({
			loggingToken: 'test-token',
			datasetId: 'test/dataset',
			batchSize: 3,
			flushInterval: 1000, // Short interval for testing
			uploadFunction: uploadStub,
			...options,
		});

		// Attach the calls array to the logger for test access
		(logger as unknown as { uploadCalls: unknown[] }).uploadCalls = uploadCalls;
		return logger;
	}

	describe('Basic Buffer Management', () => {
		it('should buffer logs and flush when batch size is reached', async () => {
			logger = createTestLogger({ batchSize: 2 });

			// Add logs to reach batch size
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 1' });
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 2' });

			// Wait for flush to complete
			await new Promise((resolve) => setTimeout(resolve, 100));

			// Should have triggered upload
			expect((logger as unknown as { uploadCalls: unknown[] }).uploadCalls.length).toBe(1);

			// Buffer should be empty after flush
			expect(logger.getStatus().bufferSize).toBe(0);
		});

		it('should flush logs on timer interval', async () => {
			logger = createTestLogger({ flushInterval: 100 }); // Very short interval

			// Add a single log (below batch size)
			logger.processLog({ level: 30, time: Date.now(), msg: 'Timer test' });

			expect(logger.getStatus().bufferSize).toBe(1);

			// Wait for timer flush
			await new Promise((resolve) => setTimeout(resolve, 150));

			// Should have triggered upload
			expect((logger as unknown as { uploadCalls: unknown[] }).uploadCalls.length).toBe(1);
		});
	});

	describe('Upload Behavior', () => {
		it('writes structured Skills events to their own dataset folder', async () => {
			logger = createTestLogger({ batchSize: 1, logType: 'Skill' });
			logger.processLog({
				level: 30,
				time: Date.now(),
				pid: 123,
				hostname: 'test-host',
				msg: 'Skill event logged',
				methodName: 'skills/get',
				targetUri: 'skill://huggingface/example/SKILL.md',
				success: true,
			});

			await new Promise((resolve) => setTimeout(resolve, 100));

			const upload = (logger as unknown as { uploadCalls: unknown[] }).uploadCalls[0] as {
				file: { path: string; content: Blob };
			};
			expect(upload.file.path).toMatch(/^skills\/\d{4}-\d{2}-\d{2}\/logs-/u);
			const uploaded = JSON.parse(await upload.file.content.text()) as Record<string, unknown>;
			expect(uploaded).toMatchObject({
				methodName: 'skills/get',
				targetUri: 'skill://huggingface/example/SKILL.md',
				success: true,
			});
			expect(uploaded).not.toHaveProperty('level');
			expect(uploaded).not.toHaveProperty('pid');
			expect(uploaded).not.toHaveProperty('hostname');
			expect(uploaded).not.toHaveProperty('msg');
		});

		it('writes structured MCP Event protocol logs to their own dataset folder', async () => {
			logger = createTestLogger({ batchSize: 1, logType: 'Event' });
			logger.processLog({
				level: 30,
				time: Date.now(),
				pid: 123,
				hostname: 'test-host',
				msg: 'MCP event protocol request logged',
				methodName: 'events/poll',
				eventName: 'job.status_changed',
				outcome: 'delivered',
				deliveredEventCount: 1,
				success: true,
			});

			await new Promise((resolve) => setTimeout(resolve, 100));

			const upload = (logger as unknown as { uploadCalls: unknown[] }).uploadCalls[0] as {
				file: { path: string; content: Blob };
			};
			expect(upload.file.path).toMatch(/^events\/\d{4}-\d{2}-\d{2}\/logs-/u);
			const uploaded = JSON.parse(await upload.file.content.text()) as Record<string, unknown>;
			expect(uploaded).toMatchObject({
				methodName: 'events/poll',
				eventName: 'job.status_changed',
				outcome: 'delivered',
				deliveredEventCount: 1,
				success: true,
			});
			expect(uploaded).not.toHaveProperty('level');
			expect(uploaded).not.toHaveProperty('pid');
			expect(uploaded).not.toHaveProperty('hostname');
			expect(uploaded).not.toHaveProperty('msg');
		});

		it('should not upload when buffer is empty', async () => {
			logger = createTestLogger();

			// Trigger manual flush with empty buffer
			await (logger as unknown as { flush: () => Promise<void> }).flush();

			// Should not upload
			expect((logger as unknown as { uploadCalls: unknown[] }).uploadCalls.length).toBe(0);
		});

		it('should handle upload failures gracefully', async () => {
			const failingUpload = async () => {
				throw new Error('Upload failed');
			};

			logger = createTestLogger({ uploadFunction: failingUpload });

			// Add logs
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test' });

			// Trigger flush
			await (logger as unknown as { flush: () => Promise<void> }).flush();

			// Logger should still be functional after failure
			expect(logger.getStatus().uploadInProgress).toBe(false);
			expect(logger.getStatus().bufferSize).toBe(1); // Logs should be retained for retry
		});

		it('should retry logs after 409 conflict error', async () => {
			let attemptCount = 0;
			const conflictThenSuccessUpload = async (params: unknown): Promise<CommitOutput> => {
				attemptCount++;
				if (attemptCount === 1) {
					// First attempt: simulate 409 conflict
					const error = new Error('Conflict');
					(error as unknown as { status: number }).status = 409;
					throw error;
				}
				// Second attempt: succeed
				return {
					commit: { url: 'test-url', oid: 'test-oid' },
					hookOutput: 'test-hook-output',
				};
			};

			logger = createTestLogger({
				uploadFunction: conflictThenSuccessUpload,
				batchSize: 10, // Prevent auto-flush
				flushInterval: 60000, // Prevent timer flush
			});

			// Add logs
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 409 retry' });

			// First flush should fail with 409
			await (logger as unknown as { flush: () => Promise<void> }).flush();
			expect(logger.getStatus().bufferSize).toBe(1); // Logs retained
			expect(attemptCount).toBe(1); // First attempt made

			// Second flush should succeed
			await (logger as unknown as { flush: () => Promise<void> }).flush();
			expect(logger.getStatus().bufferSize).toBe(0); // Logs uploaded successfully
			expect(attemptCount).toBe(2); // Two attempts made
		});

		it('should serialize concurrent uploads without dropping newly buffered logs', async () => {
			let uploadCallCount = 0;
			const uploadResolvers: Array<(result: CommitOutput) => void> = [];
			const slowUpload = (): Promise<CommitOutput> => {
				uploadCallCount++;
				return new Promise((resolve) => {
					uploadResolvers.push(resolve);
				});
			};
			const uploadResult: CommitOutput = {
				commit: { url: 'test-url', oid: 'test-oid' },
				hookOutput: 'test-hook-output',
			};

			logger = createTestLogger({ uploadFunction: slowUpload, batchSize: 1 });

			// Add log to trigger flush
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 1' });

			expect(logger.getStatus().uploadInProgress).toBe(true);
			expect(uploadCallCount).toBe(1);

			// Try to flush again while upload is in progress
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 2' });
			await (logger as unknown as { flush: () => Promise<void> }).flush();
			expect(uploadCallCount).toBe(1);

			uploadResolvers[0]?.(uploadResult);
			await new Promise((resolve) => setImmediate(resolve));

			expect(uploadCallCount).toBe(2);
			uploadResolvers[1]?.(uploadResult);
			await new Promise((resolve) => setImmediate(resolve));
			expect(logger.getStatus().bufferSize).toBe(0);
		}, 3000);
	});

	describe('Bucket uploads and retry safety', () => {
		const bucket = { type: 'bucket', name: 'test/bucket' } as const;
		const log = (seq: number) => ({ level: 30, time: 1234, msg: 'request', seq });
		function files(upload: Mock<typeof uploadFile>) {
			return upload.mock.calls.map(([{ file }]) => {
				if (!('content' in file) || !(file.content instanceof Blob)) throw new Error('Expected a Blob upload');
				return { path: file.path, content: file.content };
			});
		}

		it('reports overflow and evicts only the oldest queued logs, never the pending retry', async () => {
			vi.useFakeTimers();
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const upload = vi
				.fn<typeof uploadFile>()
				.mockRejectedValueOnce(new Error('offline'))
				.mockResolvedValue(undefined);
			logger = createTestLogger({ target: bucket, logType: 'Query', batchSize: 5000, uploadFunction: upload });

			for (let i = 0; i < 15_002; i++) logger.processLog(log(i));
			expect(logger.getStatus()).toMatchObject({ bufferSize: 10_000, dropped: 2, uploadInProgress: true });
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('Buffer full'));

			await vi.advanceTimersByTimeAsync(0);
			expect(logger.getStatus()).toMatchObject({ bufferSize: 15_000, dropped: 2, uploadInProgress: false });
			await logger.destroy();
			const batches = files(upload);
			expect(batches).toHaveLength(3);
			expect(batches[0]?.content).toBe(batches[1]?.content);
			const firstQueued = await batches[2]?.content.text();
			expect(firstQueued?.split('\n')[0]).toBe('{"time":1234,"seq":5002}');
			expect(logger.getStatus().bufferSize).toBe(0);
		});

		it.each([
			['Logs', 'logs'],
			['Query', 'queries'],
			['System', 'sessions'],
			['Gradio', 'gradio'],
			['Skill', 'skills'],
			['Event', 'events'],
		])('uses the same %s path, schema and redaction in a bucket', async (logType, folder) => {
			const upload = vi.fn<typeof uploadFile>().mockResolvedValue(undefined);
			logger = new HfDatasetLogger({
				target: bucket,
				loggingToken: 'test-token',
				hubUrl: 'https://huggingface.co',
				uploadFunction: upload,
				logType,
			});
			logger.processLog({ ...log(1), note: `hf_${'x'.repeat(34)}`, nested: { token: 'private' } });
			await logger.destroy();

			expect(upload).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					repo: bucket,
					accessToken: 'test-token',
					hubUrl: 'https://huggingface.co',
				})
			);
			expect(upload.mock.calls[0]?.[0]).not.toHaveProperty('commitTitle');
			const [file] = files(upload);
			if (!file) throw new Error('Missing file');
			expect(file.path).toMatch(new RegExp(`^${folder}/\\d{4}-\\d{2}-\\d{2}/logs-.*\\.jsonl$`));
			expect(file.content.type).toBe('application/x-ndjson');
			const row = JSON.parse(await file.content.text());
			const fields = { seq: 1, note: 'REDACTED_TOKEN', nested: { token: '<redacted>' } };
			if (logType === 'Logs') {
				expect(row).toEqual({
					message: 'request',
					level: 30,
					time: 1234,
					sessionId: logger.getStatus().sessionId,
					data: JSON.stringify(fields),
				});
			} else {
				expect(row).toEqual({ time: 1234, ...fields });
			}
			expect(logger.getStatus().bufferSize).toBe(0);
		});

		it.each([
			{ type: 'bucket', timeout: 30_000, setting: undefined },
			{ type: 'dataset', timeout: 30_000, setting: 'invalid' },
			{ type: 'bucket', timeout: 50, setting: '50' },
		])(
			'aborts a stalled $type write at $timeout ms and retries the identical file',
			async ({ type, timeout, setting }) => {
				vi.useFakeTimers();
				vi.stubEnv('LOGGING_UPLOAD_TIMEOUT_MS', setting);
				let finishLate!: () => void;
				const upload = vi
					.fn<typeof uploadFile>()
					.mockImplementationOnce(
						() =>
							new Promise((resolve) => {
								finishLate = () => resolve(undefined);
							})
					)
					.mockResolvedValue(undefined);
				logger = createTestLogger({
					target: type === 'bucket' ? bucket : undefined,
					logType: 'Query',
					batchSize: 1,
					flushInterval: 120_000,
					uploadFunction: upload,
				});
				const original = log(1);
				logger.processLog(original);
				original.seq = 999;
				logger.processLog(log(2));
				const attempt = upload.mock.calls[0]?.[0];
				expect(attempt?.repo).toEqual({ type, name: `test/${type}` });
				await vi.advanceTimersByTimeAsync(timeout - 1);
				expect(attempt?.abortSignal?.aborted).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				expect(attempt?.abortSignal?.aborted).toBe(true);
				expect(logger.getStatus()).toMatchObject({ bufferSize: 2, uploadInProgress: false });
				await vi.advanceTimersByTimeAsync(999);
				expect(upload).toHaveBeenCalledTimes(1);
				await vi.advanceTimersByTimeAsync(1);
				finishLate();
				await logger.destroy();

				const [first, retry, next] = files(upload);
				expect(upload).toHaveBeenCalledTimes(3);
				expect(retry?.path).toBe(first?.path);
				expect(retry?.content).toBe(first?.content);
				expect(await retry?.content.text()).toBe('{"time":1234,"seq":1}');
				expect(next?.path).not.toBe(first?.path);
				expect(await next?.content.text()).toBe('{"time":1234,"seq":2}');
				expect(logger.getStatus().bufferSize).toBe(0);
			}
		);

		it('backs off automatically despite new events and timer ticks, caps the delay and resets after success', async () => {
			vi.useFakeTimers();
			const upload = vi.fn<typeof uploadFile>().mockRejectedValue(new Error('offline'));
			logger = createTestLogger({ target: bucket, batchSize: 2, flushInterval: 500, uploadFunction: upload });
			logger.processLog(log(1));
			logger.processLog(log(2));
			let attempts = 1;
			for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
				await vi.advanceTimersByTimeAsync(delay - 1);
				logger.processLog(log(3));
				expect(upload).toHaveBeenCalledTimes(attempts);
				await vi.advanceTimersByTimeAsync(1);
				expect(upload).toHaveBeenCalledTimes(++attempts);
			}
			expect(new Set(files(upload).map((file) => file.path)).size).toBe(1);
			upload.mockResolvedValueOnce(undefined);
			await vi.advanceTimersByTimeAsync(60_000);
			// Successful retry immediately starts the first newer batch, which fails.
			expect(upload).toHaveBeenCalledTimes(attempts + 2);
			expect(logger.getStatus().bufferSize).toBe(8);
			upload.mockResolvedValue(undefined);
			await vi.advanceTimersByTimeAsync(999);
			expect(upload).toHaveBeenCalledTimes(attempts + 2);
			await vi.advanceTimersByTimeAsync(1);
			expect(upload).toHaveBeenCalledTimes(attempts + 3);
			expect(logger.getStatus().bufferSize).toBe(0);
		});

		it('flushes a partial batch on the normal interval after recovering from a failure', async () => {
			vi.useFakeTimers();
			const upload = vi
				.fn<typeof uploadFile>()
				.mockRejectedValueOnce(new Error('offline'))
				.mockResolvedValue(undefined);
			logger = createTestLogger({ target: bucket, batchSize: 2, flushInterval: 5000, uploadFunction: upload });
			logger.processLog(log(1));
			logger.processLog(log(2));
			logger.processLog(log(3));
			await vi.advanceTimersByTimeAsync(4999);
			expect(upload).toHaveBeenCalledTimes(2);
			expect(logger.getStatus().bufferSize).toBe(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(upload).toHaveBeenCalledTimes(3);
			expect(logger.getStatus().bufferSize).toBe(0);
		});

		it('drains a failed in-flight batch first on shutdown, then coalesces the backlog including the partial tail', async () => {
			vi.useFakeTimers();
			let fail!: () => void;
			const upload = vi
				.fn<typeof uploadFile>()
				.mockImplementationOnce(
					() =>
						new Promise((_, reject) => {
							fail = () => reject(new Error('offline'));
						})
				)
				.mockResolvedValue(undefined);
			logger = createTestLogger({ target: bucket, logType: 'Query', batchSize: 2, uploadFunction: upload });
			for (let seq = 1; seq <= 7; seq++) logger.processLog(log(seq));
			const closing = logger.destroy();
			expect(upload).toHaveBeenCalledTimes(1);
			fail();
			await closing;
			const batches = files(upload);
			expect(batches).toHaveLength(3);
			expect(batches[0]?.content).toBe(batches[1]?.content);
			expect(new Set(batches.map((batch) => batch.path)).size).toBe(2);
			const rows = await Promise.all(
				batches
					.slice(1)
					.map(async ({ content }) => (await content.text()).split('\n').map((line) => JSON.parse(line).seq))
			);
			expect(rows).toEqual([
				[1, 2],
				[3, 4, 5, 6, 7],
			]);
			expect(logger.getStatus().bufferSize).toBe(0);
			expect(vi.getTimerCount()).toBe(0);
		});

		it('bypasses backoff once on shutdown and reports all unsent rows on final failure', async () => {
			vi.useFakeTimers();
			const upload = vi.fn<typeof uploadFile>().mockRejectedValue(new Error('offline'));
			logger = createTestLogger({ target: bucket, batchSize: 2, uploadFunction: upload });
			for (let seq = 1; seq <= 5; seq++) logger.processLog(log(seq));
			await vi.advanceTimersByTimeAsync(0);
			await logger.destroy();
			expect(logger.getStatus()).toMatchObject({ bufferSize: 5, uploadInProgress: false });
			await vi.advanceTimersByTimeAsync(120_000);
			expect(upload).toHaveBeenCalledTimes(2);
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	describe('Error Resilience', () => {
		it('should handle malformed log entries gracefully', () => {
			logger = createTestLogger();

			// Test various malformed inputs - none should crash
			expect(() => logger.processLog(null as unknown as LogEntry)).not.toThrow();
			expect(() => logger.processLog(undefined as unknown as LogEntry)).not.toThrow();
			expect(() => logger.processLog({} as LogEntry)).not.toThrow();
			expect(() => logger.processLog({ level: 'invalid' } as unknown as LogEntry)).not.toThrow();

			// Test circular reference
			const circularObj = { level: 30, time: Date.now(), msg: 'test' };
			(circularObj as unknown as { circular: unknown }).circular = circularObj;
			expect(() => logger.processLog(circularObj as LogEntry)).not.toThrow();

			// Logger should still be functional
			expect(logger.getStatus()).toBeDefined();
		});

		it('should handle concurrent processLog calls', async () => {
			logger = createTestLogger({ batchSize: 50 });

			// Simulate concurrent logging
			const promises = [];
			for (let i = 0; i < 100; i++) {
				promises.push(
					Promise.resolve().then(() => {
						logger.processLog({
							level: 30,
							time: Date.now(),
							msg: `Concurrent message ${i}`,
						});
					})
				);
			}

			// Should handle all concurrent calls without crashing
			await Promise.all(promises);

			const status = logger.getStatus();
			expect(status).toBeDefined();
			expect(status.bufferSize).toBeLessThanOrEqual(10000); // Should respect max buffer size
		});
	});

	describe('Status and Health Check', () => {
		it('should provide accurate status information', () => {
			logger = createTestLogger();

			// Add some logs
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 1' });
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test 2' });

			const status = logger.getStatus();

			expect(status).toHaveProperty('bufferSize');
			expect(status).toHaveProperty('uploadInProgress');
			expect(status).toHaveProperty('sessionId');

			expect(status.bufferSize).toBe(2);
			expect(status.uploadInProgress).toBe(false);
			expect(status.sessionId).toBeDefined();
		});
	});

	describe('Shutdown Behavior', () => {
		it('should flush remaining logs on shutdown', async () => {
			logger = createTestLogger();

			// Add logs
			logger.processLog({ level: 30, time: Date.now(), msg: 'Shutdown test' });

			// Destroy logger
			await logger.destroy();

			// Should have flushed logs
			expect((logger as unknown as { uploadCalls: unknown[] }).uploadCalls.length).toBe(1);
		});

		it('uploads logs buffered behind an in-progress upload on shutdown', async () => {
			const uploadedBatches: number[] = [];
			const uploadResolvers: Array<() => void> = [];
			const slowUpload = (params: unknown): Promise<CommitOutput> => {
				const title = (params as { commitTitle: string }).commitTitle;
				uploadedBatches.push(Number(/Add (\d+) log entries/.exec(title)?.[1]));
				return new Promise((resolve) => {
					uploadResolvers.push(() => resolve({ commit: { url: 'u', oid: 'o' }, hookOutput: '' }));
				});
			};

			logger = createTestLogger({ uploadFunction: slowUpload, batchSize: 2 });
			logger.processLog({ level: 30, time: Date.now(), msg: 'batch-1a' });
			logger.processLog({ level: 30, time: Date.now(), msg: 'batch-1b' });
			expect(logger.getStatus().uploadInProgress).toBe(true);

			// Arrives while the first batch is still uploading.
			logger.processLog({ level: 30, time: Date.now(), msg: 'late' });

			const destroyed = logger.destroy();
			uploadResolvers[0]?.();
			await new Promise((resolve) => setImmediate(resolve));
			uploadResolvers[1]?.();
			await destroyed;

			expect(uploadedBatches).toEqual([2, 1]);
			expect(logger.getStatus().bufferSize).toBe(0);
		});

		it('should handle shutdown gracefully even if flush fails', async () => {
			const failingUpload = async () => {
				throw new Error('Upload failed');
			};

			logger = createTestLogger({ uploadFunction: failingUpload });

			// Add logs
			logger.processLog({ level: 30, time: Date.now(), msg: 'Test' });

			// Destroy should not throw even if flush fails
			await expect(logger.destroy()).resolves.not.toThrow();
		});
	});

	describe('Memory Management', () => {
		it('should maintain reasonable memory usage under load', () => {
			logger = createTestLogger({ batchSize: 50 });

			// Add many logs
			for (let i = 0; i < 2000; i++) {
				logger.processLog({
					level: 30,
					time: Date.now(),
					msg: `Load test message ${i}`,
				});
			}

			const status = logger.getStatus();
			// Should not accumulate unlimited logs
			expect(status.bufferSize).toBeLessThanOrEqual(10000);
		});

		it('should handle large log messages efficiently', () => {
			logger = createTestLogger({ batchSize: 2 });

			// Create large log message
			const largeMessage = 'x'.repeat(10000);

			expect(() => {
				logger.processLog({
					level: 30,
					time: Date.now(),
					msg: largeMessage,
				});
			}).not.toThrow();

			const status = logger.getStatus();
			expect(status.bufferSize).toBe(1);
		});
	});

	describe('Token redaction', () => {
		it('redacts supported Hugging Face credential formats without corrupting identifiers', () => {
			const credentials = [
				`hf_${'a'.repeat(34)}`,
				`hf_app_${'b'.repeat(32)}`,
				`hf_oauth_${'c'.repeat(32)}.${'d'.repeat(32)}.${'e'.repeat(32)}`,
				`hf_oauth__refresh_${'f'.repeat(34)}`,
				`hf_jwt_${'g'.repeat(32)}.${'h'.repeat(32)}.${'i'.repeat(32)}`,
				`hf_s3_${'j'.repeat(32)}.${'k'.repeat(32)}.${'l'.repeat(32)}`,
				`oauth_app_secret_${'m'.repeat(34)}`,
			];
			for (const credential of credentials) {
				expect(redactHfTokens(`Bearer ${credential} extra`)).toBe('Bearer REDACTED_TOKEN extra');
			}
			for (const identifier of [
				'hf_sandbox',
				'hf_sandbox_exec',
				'hf_sandbox_fs',
				'hf_semantic_search',
				'hf_oauth_config',
				'hf_jwt_debug',
				'hf_s3_client',
			]) {
				expect(redactHfTokens(identifier)).toBe(identifier);
			}
			expect(redactHfTokens(`hf_${'a'.repeat(35)}`)).toBe(`hf_${'a'.repeat(35)}`);
		});

		it('redacts nested sensitive values while preserving their keys', () => {
			expect(
				redactSensitiveLogValues({
					secrets: { HF_TOKEN: `hf_oauth_${'a'.repeat(64)}` },
					environment: { SAFE: 'value' },
					nested: {
						access_token: `hf_${'b'.repeat(34)}`,
						clientSecret: 'secret',
						'x-api-key': 'key',
						label: 'keep',
					},
				})
			).toEqual({
				secrets: '<redacted>',
				environment: '<redacted>',
				nested: {
					access_token: '<redacted>',
					clientSecret: '<redacted>',
					'x-api-key': '<redacted>',
					label: 'keep',
				},
			});
		});

		it('redacts tokens before upload', async () => {
			const uploadCalls: unknown[] = [];
			const uploadStub = async (params: unknown): Promise<CommitOutput> => {
				uploadCalls.push(params);
				return {
					commit: { url: 'test-url', oid: 'test-oid' },
					hookOutput: 'test-hook-output',
				};
			};

			logger = new HfDatasetLogger({
				loggingToken: 'test-token',
				datasetId: 'test/dataset',
				batchSize: 10,
				flushInterval: 60000,
				uploadFunction: uploadStub,
			});

			logger.processLog({
				level: 30,
				time: Date.now(),
				msg: `Contains hf_oauth_${'x'.repeat(32)}.${'y'.repeat(32)}.${'z'.repeat(32)} in message`,
				apiKey: 'non-hf-secret',
			});

			await (logger as unknown as { flush: () => Promise<void> }).flush();

			const blobContent = uploadCalls[0] as {
				file: { content: Blob };
			};
			const uploaded = await blobContent.file.content.text();

			expect(uploaded).toContain('REDACTED_TOKEN');
			expect(uploaded).not.toContain('hf_oauth_');
			expect(uploaded).not.toContain('non-hf-secret');
		});
	});
});
