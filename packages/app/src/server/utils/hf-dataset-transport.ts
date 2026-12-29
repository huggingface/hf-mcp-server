import build from 'pino-abstract-transport';
import { uploadFile } from '@huggingface/hub';
import type { uploadFile as UploadFileFunction } from '@huggingface/hub';
import { randomUUID } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { LOG_HTTP_EVENT, observeFetchResponses } from './http-response-observer.js';
import { handleDatasetFlushRequests } from './dataset-flush-protocol.js';
import { validateConfiguredHubUrl } from './hub-url-policy.js';
import { getLoggingTarget, type LoggingTarget } from './logging-target.js';
import type { Transform } from 'node:stream';
import safeStringify from 'fast-safe-stringify';

const BACKLOG_ROWS = 10_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;
const REDACTED_TOKEN = 'REDACTED_TOKEN';
const REDACTED_VALUE = '<redacted>';
const HF_CREDENTIAL_PATTERNS = [
	/hf_oauth__refresh_[A-Za-z0-9]{34}(?![A-Za-z0-9])/g,
	/hf_(?:oauth|jwt|s3)_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
	/hf_app_[A-Za-z0-9]{32}(?![A-Za-z0-9])/g,
	/oauth_app_secret_[A-Za-z0-9]{34}(?![A-Za-z0-9])/g,
	/hf_[A-Za-z0-9]{34}(?![A-Za-z0-9])/g,
] as const;
const SENSITIVE_LOG_KEYS = new Set([
	'apikey',
	'accesstoken',
	'authorization',
	'clientsecret',
	'cookie',
	'credentials',
	'env',
	'environment',
	'hftoken',
	'idtoken',
	'password',
	'privatekey',
	'proxyauthorization',
	'refreshtoken',
	'secret',
	'secrets',
	'setcookie',
	'token',
	'xapikey',
]);

export interface HfDatasetTransportOptions {
	loggingToken: string;
	target?: LoggingTarget;
	datasetId?: string; // Legacy dataset-only callers
	hubUrl?: string;
	batchSize?: number;
	flushInterval?: number; // in milliseconds
	uploadFunction?: typeof UploadFileFunction;
	logType?: string; // For console output labeling
}

interface HfTransportOptions {
	hubUrl?: string;
	batchSize?: number;
	flushInterval?: number;
	logType?: string; // 'Query' or 'Logs'
}

export interface LogEntry {
	level: number;
	time: number;
	msg: string;
	[key: string]: unknown;
}

interface UploadBatch {
	count: number;
	path: string;
	content: Blob;
}

export class HfDatasetLogger {
	private loggingToken: string;
	private readonly target: LoggingTarget;
	private readonly uploadTimeoutMs: number;
	private hubUrl?: string;
	private logBuffer: LogEntry[] = [];
	private batchSize: number;
	private flushInterval: number;
	private flushTimer?: NodeJS.Timeout;
	private isShuttingDown = false;
	private pendingBatch?: UploadBatch;
	private lastBatchTime = 0;
	private retryTimer?: NodeJS.Timeout;
	private retryDelay = INITIAL_RETRY_MS;
	private dropped = 0;
	private inFlightUpload?: Promise<boolean>;
	private sessionId: string;
	private uploadFunction: typeof UploadFileFunction;
	private readonly maxBufferSize: number;
	private logType: string;

	constructor(options: HfDatasetTransportOptions) {
		this.loggingToken = options.loggingToken;
		const target: LoggingTarget | undefined =
			options.target ?? (options.datasetId ? { type: 'dataset', name: options.datasetId } : undefined);
		if (!target) throw new Error('Missing HF logging target');
		this.target = { ...target };
		const timeout = Number(process.env.LOGGING_UPLOAD_TIMEOUT_MS);
		this.uploadTimeoutMs = Number.isInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647 ? timeout : 30_000;
		const rawHubUrl = options.hubUrl || process.env.LOGGING_HUB_URL?.trim() || undefined;
		this.hubUrl = rawHubUrl ? validateConfiguredHubUrl(rawHubUrl, 'LOGGING_HUB_URL') : undefined;
		const batchSize = options.batchSize ?? 100;
		this.batchSize = Number.isSafeInteger(batchSize) && batchSize > 0 ? batchSize : 100;
		this.maxBufferSize = Math.max(this.batchSize * 2, BACKLOG_ROWS);
		this.flushInterval = calculateFlushInterval(options.flushInterval);
		this.sessionId = randomUUID();
		this.uploadFunction = options.uploadFunction || uploadFile;
		this.logType = options.logType || 'Logs';

		// Start the flush timer
		this.startFlushTimer();

		// Register shutdown handlers
		this.registerShutdownHandlers();

		// Log initialization with flush interval
		console.log(
			`[HF ${this.logType}] Initialized - Target: ${target.type} ${target.name}, Session: ${this.sessionId}, FlushInterval: ${this.flushInterval}ms, BatchSize: ${this.batchSize}`
		);
	}

	processLog(logEntry: LogEntry): void {
		if (this.logBuffer.length >= this.maxBufferSize) {
			this.logBuffer.shift();
			this.dropped++;
			if (this.dropped === 1 || this.dropped % 1000 === 0) {
				console.warn(`[HF ${this.logType}] Buffer full; dropped ${this.dropped} oldest queued logs so far`);
			}
		}

		this.logBuffer.push(logEntry);
		if (this.logBuffer.length >= this.batchSize) this.requestFlush();
	}

	private startFlushTimer(): void {
		this.flushTimer = setInterval(() => {
			if (this.logBuffer.length > 0) this.requestFlush();
		}, this.flushInterval);
	}

	// Neither arriving events nor interval ticks should bypass retry backoff.
	private requestFlush(): void {
		if (!this.isShuttingDown && !this.retryTimer && !this.inFlightUpload) void this.flush();
	}

	private async flush(): Promise<boolean> {
		if (this.inFlightUpload || (!this.pendingBatch && !this.logBuffer.length)) return false;

		// An explicit flush (including shutdown) takes precedence over the scheduled retry.
		clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.inFlightUpload = this.uploadBatch();
		const success = await this.inFlightUpload;
		this.inFlightUpload = undefined;
		if (success && this.logBuffer.length >= this.batchSize) this.requestFlush();
		return success;
	}

	private async uploadBatch(): Promise<boolean> {
		try {
			// A timed-out write may still land. Retry exactly the same object, never
			// re-serialize it with newer entries or assign it another filename.
			this.pendingBatch ??= this.takeBatch();
			await this.uploadLogs(this.pendingBatch);
			console.log(
				`[HF ${this.logType}] Uploaded ${this.pendingBatch.count} logs to ${this.target.name}/${this.pendingBatch.path}`
			);
			this.pendingBatch = undefined;
			this.retryDelay = INITIAL_RETRY_MS;
			return true;
		} catch (error) {
			const reason = redactHfTokens(error instanceof Error ? error.message : String(error));
			if (this.isShuttingDown) {
				console.error(`[HF ${this.logType}] Upload failed during shutdown: ${reason}`);
			} else {
				const delay = this.retryDelay;
				console.error(`[HF ${this.logType}] Upload failed; retrying in ${delay}ms: ${reason}`);
				this.retryTimer = setTimeout(() => {
					this.retryTimer = undefined;
					this.requestFlush();
				}, delay);
				this.retryDelay = Math.min(delay * 2, MAX_RETRY_MS);
			}
			return false;
		}
	}

	private takeBatch(): UploadBatch {
		// Back-to-back batches in the same session must have distinct object keys,
		// even when they drain in the same millisecond.
		this.lastBatchTime = Math.max(Date.now(), this.lastBatchTime + 1);
		const timestamp = new Date(this.lastBatchTime).toISOString().replace(/[:.]/g, '-');
		const filename = `logs-${timestamp}-${this.sessionId}.jsonl`;
		const dateFolder = timestamp.slice(0, 10);
		const folder =
			this.logType === 'Query'
				? 'queries'
				: this.logType === 'System'
					? 'sessions'
					: this.logType === 'Gradio'
						? 'gradio'
						: this.logType === 'Skill'
							? 'skills'
							: this.logType === 'Event'
								? 'events'
								: 'logs';
		// Batch size triggers a flush, not a throughput limit. Coalesce the backlog
		// behind a slow write instead of needing one round trip per threshold.
		const logs = this.logBuffer.slice(0, Math.max(this.batchSize, BACKLOG_ROWS));
		const logData = logs
			.map((log) => safeStringifyLog(log, this.sessionId, this.logType))
			.filter(Boolean)
			.join('\n');
		const content = new Blob([logData], { type: 'application/x-ndjson' });
		this.logBuffer.splice(0, logs.length);
		return { count: logs.length, path: `${folder}/${dateFolder}/${filename}`, content };
	}

	private async uploadLogs(batch: UploadBatch): Promise<void> {
		const controller = new AbortController();
		let timeoutHandle: NodeJS.Timeout | undefined;
		try {
			// Abort the SDK call, but bound our wait even if an underlying request ignores cancellation.
			await Promise.race([
				this.uploadFunction({
					repo: this.target,
					file: { path: batch.path, content: batch.content },
					accessToken: this.loggingToken,
					...(this.hubUrl ? { hubUrl: this.hubUrl } : {}),
					abortSignal: controller.signal,
					...(this.target.type === 'dataset'
						? {
								commitTitle: `Add ${batch.count} log entries`,
								commitDescription: `Session: ${this.sessionId}, Time: ${new Date().toISOString()}`,
							}
						: {}),
				}),
				new Promise<never>((_, reject) => {
					timeoutHandle = setTimeout(() => {
						const error = new Error(`Upload timeout after ${this.uploadTimeoutMs}ms`);
						reject(error);
						controller.abort(error);
					}, this.uploadTimeoutMs);
					timeoutHandle.unref();
				}),
			]);
		} finally {
			clearTimeout(timeoutHandle);
		}
	}

	private registerShutdownHandlers(): void {
		const shutdownHandler = async () => {
			await this.destroy();
		};

		// Register handlers for various shutdown signals (skip in tests to avoid MaxListeners warning)
		const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
		if (!isTest) {
			process.once('beforeExit', shutdownHandler);
			process.once('SIGINT', shutdownHandler);
			process.once('SIGTERM', shutdownHandler);
			process.once('exit', () => {
				// Synchronous cleanup if needed
				if (this.flushTimer) {
					clearInterval(this.flushTimer);
				}
			});
		}
	}

	async destroy(): Promise<void> {
		if (this.isShuttingDown) return;
		this.isShuttingDown = true;

		console.log(`[HF ${this.logType}] Shutting down; ${this.dropped} queued logs dropped`);

		clearInterval(this.flushTimer);
		clearTimeout(this.retryTimer);

		// Wait for any current attempt, then drain in bounded batches, including
		// the partial tail. Stop at the first final failure and report all unsent rows.
		await this.inFlightUpload;
		while (this.pendingBatch || this.logBuffer.length) {
			if (!(await this.flush())) break;
		}
	}

	// Simple health check method
	getStatus(): {
		bufferSize: number;
		dropped: number;
		uploadInProgress: boolean;
		sessionId: string;
	} {
		return {
			bufferSize: this.logBuffer.length + (this.inFlightUpload ? 0 : (this.pendingBatch?.count ?? 0)),
			dropped: this.dropped,
			uploadInProgress: !!this.inFlightUpload,
			sessionId: this.sessionId,
		};
	}
}

// Helper function to calculate flush interval with environment awareness
function calculateFlushInterval(optionsInterval?: number): number {
	const envInterval = parseInt(process.env.LOGGING_FLUSH_INTERVAL || '300000', 10);
	const interval = optionsInterval || envInterval;
	const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
	const isDev = process.env.NODE_ENV === 'development';
	const isAnalytics = process.env.ANALYTICS_MODE === 'true';

	if (isTest) return interval || 1000;
	if (isDev) return interval;
	if (isAnalytics) return interval; // Allow custom intervals in analytics mode
	return Math.max(interval, 300000); // Enforce minimum in production only
}

// Helper function to create a no-op transport
function createNoOpTransport(reason: string, logType = 'Logs'): Transform {
	console.warn(`[HF ${logType}] Remote logging disabled: ${reason}`);
	return build(function (source) {
		source.on('data', function (_obj: unknown) {
			// No-op
		});
	});
}

// Replace any string that looks like a Hugging Face token to keep uploads clean
export function redactHfTokens(value: string): string {
	if (!value) return value;
	return HF_CREDENTIAL_PATTERNS.reduce((redacted, pattern) => redacted.replace(pattern, REDACTED_TOKEN), value);
}

export function redactSensitiveLogValues(value: unknown): unknown {
	return redactSensitiveLogValue(value, new WeakSet<object>());
}

function redactSensitiveLogValue(value: unknown, seen: WeakSet<object>): unknown {
	if (Array.isArray(value)) {
		if (seen.has(value)) {
			return '<circular>';
		}
		seen.add(value);
		const redacted = value.map((entry) => redactSensitiveLogValue(entry, seen));
		seen.delete(value);
		return redacted;
	}
	if (value !== null && typeof value === 'object') {
		if (seen.has(value)) {
			return '<circular>';
		}
		seen.add(value);
		const redacted = Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [
				key,
				isSensitiveLogKey(key) ? REDACTED_VALUE : redactSensitiveLogValue(entry, seen),
			])
		);
		seen.delete(value);
		return redacted;
	}
	return typeof value === 'string' ? redactHfTokens(value) : value;
}

function isSensitiveLogKey(key: string): boolean {
	const normalized = key.replace(/[-_]/g, '').toLowerCase();
	return SENSITIVE_LOG_KEYS.has(normalized);
}

// Helper function to safely stringify log entries with consistent structure
function safeStringifyLog(log: LogEntry, sessionId: string, logType: string): string {
	if (!log) return ''; // Skip null/undefined logs
	log = redactSensitiveLogValues(log) as LogEntry;

	if (
		logType === 'Query' ||
		logType === 'System' ||
		logType === 'Gradio' ||
		logType === 'Skill' ||
		logType === 'Event'
	) {
		// For structured event logs, preserve pino's time field but strip other pino metadata
		// Pino adds level, time, pid, hostname, msg - we want to keep time but strip the rest
		const { level: _level, pid: _pid, hostname: _hostname, msg: _msg, ...logEntry } = log;

		// Return the log entry with pino's time field preserved
		return redactHfTokens(safeStringify.default(logEntry));
	}

	// For standard logs, preserve pino defaults while creating structured format
	const standardizedLog = {
		message: log.msg || 'No message',
		level: log.level,
		time: log.time, // Preserve pino's time field
		pid: log.pid, // Preserve process ID
		hostname: log.hostname, // Preserve hostname
		sessionId,
		data: (() => {
			// Extract all fields except the standard ones and stringify them
			const { msg: _msg, level: _level, time: _time, pid: _pid, hostname: _hostname, ...extraData } = log;
			return Object.keys(extraData).length > 0 ? JSON.stringify(extraData) : undefined;
		})(),
	};

	// Remove undefined fields for cleaner output
	Object.keys(standardizedLog).forEach((key) => {
		if (standardizedLog[key as keyof typeof standardizedLog] === undefined) {
			delete standardizedLog[key as keyof typeof standardizedLog];
		}
	});

	return redactHfTokens(safeStringify.default(standardizedLog));
}

// Factory function for Pino transport using pino-abstract-transport
export default async function (opts: HfTransportOptions = {}): Promise<Transform> {
	const logType = opts.logType || 'Logs';

	// Early returns for no-op cases
	if (process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') {
		return createNoOpTransport('disabled during tests', logType);
	}

	const target = getLoggingTarget();
	if (!target) {
		return createNoOpTransport('no logging target configured', logType);
	}

	const loggingToken = process.env.LOGGING_HF_TOKEN || process.env.DEFAULT_HF_TOKEN;
	if (!loggingToken) {
		console.warn(
			`[HF ${logType}] No HF token available (LOGGING_HF_TOKEN or DEFAULT_HF_TOKEN). Remote logging disabled.`
		);
		return createNoOpTransport('no HF token available', logType);
	}

	try {
		const hfLogger = new HfDatasetLogger({
			loggingToken,
			target,
			hubUrl: opts.hubUrl,
			batchSize: opts.batchSize || parseInt(process.env.LOGGING_BATCH_SIZE || '100', 10),
			flushInterval: calculateFlushInterval(opts.flushInterval),
			logType,
		});
		// Undici diagnostics are thread-local. Pino workers report only a fixed label and status.
		const stopObserving = observeFetchResponses((source, status) => {
			parentPort?.postMessage({ code: 'EVENT', name: LOG_HTTP_EVENT, args: [source === 'hubApi', status] });
		}, opts.hubUrl || process.env.LOGGING_HUB_URL);
		// Final upload on shutdown is requested over the worker port (see dataset-flush-protocol.ts),
		// because thread-stream's end() blocks the main thread and kills slow close hooks after ~10s.
		handleDatasetFlushRequests(parentPort, logType, async () => {
			await hfLogger.destroy();
			return hfLogger.getStatus().bufferSize;
		});
		// Return a proper Pino transport using async iterator pattern (recommended)
		const stream = build(
			async function (source) {
				for await (const obj of source) {
					// Process each log entry with error isolation
					try {
						hfLogger.processLog(obj);
					} catch (error) {
						// Never let transport errors affect the main logger
						console.error(`[HF ${logType}] Transport error (ignoring):`, error);
					}
				}
			},
			{
				async close(_err: Error) {
					// Ensure all logs are flushed on close
					try {
						await hfLogger.destroy();
					} catch (error) {
						console.error(`[HF ${logType}] Error during close (ignoring):`, error);
					}
				},
			}
		);
		stream.once('close', stopObserving);
		return stream;
	} catch (error) {
		console.error(`[HF ${logType}] Failed to initialize, falling back to no-op:`, error);
		return createNoOpTransport('initialization failed', logType);
	}
}
