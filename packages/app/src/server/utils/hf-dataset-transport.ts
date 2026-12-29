import build from 'pino-abstract-transport';
import { uploadFile } from '@huggingface/hub';
import type { uploadFile as UploadFileFunction } from '@huggingface/hub';
import { randomUUID } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { LOG_HTTP_EVENT, observeFetchResponses } from './http-response-observer.js';
import { handleDatasetFlushRequests } from './dataset-flush-protocol.js';
import { validateConfiguredHubUrl } from './hub-url-policy.js';
import type { Transform } from 'node:stream';
import safeStringify from 'fast-safe-stringify';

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
	datasetId: string;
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

export class HfDatasetLogger {
	private loggingToken: string;
	private datasetId: string;
	private hubUrl?: string;
	private logBuffer: LogEntry[] = [];
	private batchSize: number;
	private flushInterval: number;
	private flushTimer?: NodeJS.Timeout;
	private isShuttingDown = false;
	private uploadInProgress = false;
	private inFlightUpload?: Promise<boolean>;
	private sessionId: string;
	private uploadFunction: typeof UploadFileFunction;
	private readonly maxBufferSize: number;
	private logType: string;

	constructor(options: HfDatasetTransportOptions) {
		this.loggingToken = options.loggingToken;
		this.datasetId = options.datasetId;
		const rawHubUrl = options.hubUrl || process.env.LOGGING_HUB_URL?.trim() || undefined;
		this.hubUrl = rawHubUrl ? validateConfiguredHubUrl(rawHubUrl, 'LOGGING_HUB_URL') : undefined;
		this.batchSize = options.batchSize || 100;
		this.maxBufferSize = Math.max(this.batchSize * 2, 10_000);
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
			`[HF Dataset ${this.logType}] Initialized - Dataset: ${this.datasetId}, Session: ${this.sessionId}, FlushInterval: ${this.flushInterval}ms, BatchSize: ${this.batchSize}`
		);
	}

	processLog(logEntry: LogEntry): void {
		try {
			if (this.logBuffer.length >= this.maxBufferSize) {
				this.logBuffer.shift();
			}

			this.logBuffer.push(logEntry);

			if (this.logBuffer.length >= this.batchSize) {
				//		console.log(`[HF Dataset ${this.logType}] Triggering flush due to batch size (${this.batchSize})`);
				void this.flush();
			}
		} catch (error) {
			console.error(`[HF Dataset ${this.logType}] Error processing log:`, error);
		}
	}

	private startFlushTimer(): void {
		this.flushTimer = setInterval(() => {
			if (this.logBuffer.length > 0) {
				console.log(`[HF Dataset ${this.logType}] Timer flush triggered - Buffer: ${this.logBuffer.length} logs`);
				void this.flush();
			}
		}, this.flushInterval);
	}

	private async flush(): Promise<void> {
		//		console.log(
		//			`[HF Dataset ${this.logType}] Flush called - Buffer: ${this.logBuffer.length}, InProgress: ${this.uploadInProgress}`
		//		);

		if (this.uploadInProgress || this.logBuffer.length === 0) {
			return;
		}

		// Detach the current batch so records received during the upload remain
		// buffered for the next flush.
		const logsToUpload = this.logBuffer.splice(0, this.logBuffer.length);
		this.uploadInProgress = true;
		const upload = this.uploadBatch(logsToUpload);
		this.inFlightUpload = upload;
		const uploadSucceeded = await upload;
		if (this.inFlightUpload === upload) {
			this.inFlightUpload = undefined;
		}

		if (uploadSucceeded && !this.isShuttingDown && this.logBuffer.length >= this.batchSize) {
			void this.flush();
		}
	}

	/** Upload one detached batch; on failure, return it to the front of the buffer. */
	private async uploadBatch(logsToUpload: LogEntry[]): Promise<boolean> {
		console.log(`[HF Dataset ${this.logType}] Starting upload of ${logsToUpload.length} logs`);

		try {
			await this.uploadLogs(logsToUpload);
			console.log(`[HF Dataset ${this.logType}] ✅ Uploaded ${logsToUpload.length} logs to ${this.datasetId}`);
			return true;
		} catch (error) {
			// Restore the failed batch ahead of records that arrived while it
			// was uploading, while retaining the configured buffer bound.
			this.logBuffer = [...logsToUpload, ...this.logBuffer].slice(-this.maxBufferSize);
			console.error(`[HF Dataset ${this.logType}] ❌ Upload failed, will retry on next flush:`, error);
			return false;
		} finally {
			this.uploadInProgress = false;
		}
	}

	private async uploadLogs(logs: LogEntry[]): Promise<void> {
		const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
		const filename = `logs-${timestamp}-${this.sessionId}.jsonl`;

		const dateFolder = new Date().toISOString().split('T')[0];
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
		const pathInRepo = `${folder}/${dateFolder}/${filename}`;

		console.log(`[HF Dataset ${this.logType}] Uploading to path: ${pathInRepo}`);

		// Create JSONL content directly in memory
		const logData = logs
			.map((log) => safeStringifyLog(log, this.sessionId, this.logType))
			.filter(Boolean) // Remove empty strings from null/undefined logs
			.join('\n');

		// Upload directly from memory with timeout
		const uploadTimeout = 30000; // 30 seconds
		let timeoutHandle: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				this.uploadFunction({
					repo: { type: 'dataset', name: this.datasetId },
					file: {
						path: pathInRepo,
						content: new Blob([logData], { type: 'application/x-ndjson' }),
					},
					accessToken: this.loggingToken,
					...(this.hubUrl ? { hubUrl: this.hubUrl } : {}),
					abortSignal: AbortSignal.timeout(uploadTimeout),
					commitTitle: `Add ${logs.length} log entries`,
					commitDescription: `Session: ${this.sessionId}, Time: ${new Date().toISOString()}`,
				}),
				new Promise<never>((_, reject) => {
					timeoutHandle = setTimeout(() => reject(new Error('Upload timeout')), uploadTimeout);
					timeoutHandle.unref();
				}),
			]);
		} finally {
			if (timeoutHandle) clearTimeout(timeoutHandle);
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

		console.log(`[HF Dataset ${this.logType}] Shutting down...`);

		// Clear the flush timer
		if (this.flushTimer) {
			clearInterval(this.flushTimer);
		}

		// Final flush attempt. An upload already in progress would make flush()
		// return immediately, dropping everything buffered behind it, so wait
		// for it first and then upload the remainder.
		try {
			while (this.inFlightUpload) {
				await this.inFlightUpload;
			}
			await this.flush();
		} catch (error) {
			console.error(`[HF Dataset ${this.logType}] Error during final log flush:`, error);
		}
	}

	// Simple health check method
	getStatus(): {
		bufferSize: number;
		uploadInProgress: boolean;
		sessionId: string;
	} {
		return {
			bufferSize: this.logBuffer.length,
			uploadInProgress: this.uploadInProgress,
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
	console.warn(`[HF Dataset ${logType}] Dataset logging disabled: ${reason}`);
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

	// All logs go to a single dataset; use LOGGING_DATASET_ID
	const datasetId = process.env.LOGGING_DATASET_ID;
	if (!datasetId) {
		return createNoOpTransport('no dataset ID configured', logType);
	}

	const loggingToken = process.env.LOGGING_HF_TOKEN || process.env.DEFAULT_HF_TOKEN;
	if (!loggingToken) {
		console.warn(
			`[HF Dataset ${logType}] No HF token available (LOGGING_HF_TOKEN or DEFAULT_HF_TOKEN). Dataset logging disabled.`
		);
		return createNoOpTransport('no HF token available', logType);
	}

	// Log that we're using HF dataset logging
	console.log(`[HF Dataset ${logType}] Logging to dataset: ${datasetId}`);

	try {
		// Create the HF dataset logger instance
		const hfLogger = new HfDatasetLogger({
			loggingToken,
			datasetId,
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
						console.error(`[HF Dataset ${logType}] Transport error (ignoring):`, error);
					}
				}
			},
			{
				async close(_err: Error) {
					// Ensure all logs are flushed on close
					try {
						await hfLogger.destroy();
					} catch (error) {
						console.error(`[HF Dataset ${logType}] Error during close (ignoring):`, error);
					}
				},
			}
		);
		stream.once('close', stopObserving);
		return stream;
	} catch (error) {
		console.error(`[HF Dataset ${logType}] Failed to initialize, falling back to no-op:`, error);
		return createNoOpTransport('initialization failed', logType);
	}
}
