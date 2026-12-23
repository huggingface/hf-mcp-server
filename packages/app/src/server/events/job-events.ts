import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import {
	collectSensitiveValues,
	HfApiError,
	JobsApiClient,
	redactSensitiveText,
	type JobSecretsInfo,
} from '@llmindset/hf-mcp';
import { logger } from '../utils/logger.js';
import type { EventsPollParams, EventsPollResult } from './events.js';

export const JOB_STATUS_CHANGED = 'job.status_changed';

const FORBIDDEN = -32024;

const TERMINAL_STAGES = new Set(['COMPLETED', 'CANCELED', 'ERROR', 'DELETED']);
const ACTIVE_POLL_MS = 15_000;
// A finished job cannot change stage again, so slow the client right down.
const TERMINAL_POLL_MS = 600_000;

const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const NAMESPACE_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const STAGE_CURSOR_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export const JOB_STATUS_CHANGED_DESCRIPTOR = {
	name: JOB_STATUS_CHANGED,
	description:
		'Fires on every stage change of a Hugging Face Job run (for example SCHEDULING to RUNNING, then RUNNING to COMPLETED, ERROR, CANCELED, or DELETED). ' +
		'Start the job detached (waitSeconds=0 or detach=true), subscribe with its job_id (keep multi-event delivery / once=false so an intermediate RUNNING transition does not end the subscription), ' +
		'and end your turn instead of polling status or logs; fetch logs and unsubscribe once stage is COMPLETED, ERROR, CANCELED, or DELETED.',
	delivery: ['poll'],
	inputSchema: {
		type: 'object',
		properties: {
			job_id: {
				type: 'string',
				minLength: 1,
				description: 'Job run ID returned when starting or listing a job (not a scheduled job ID)',
			},
			namespace: {
				type: 'string',
				minLength: 1,
				description: 'User or organization that owns the job. Defaults to the authenticated user.',
			},
		},
		required: ['job_id'],
	},
	payloadSchema: {
		type: 'object',
		properties: {
			job_id: { type: 'string' },
			namespace: { type: 'string' },
			// No enum: the Hub also reports stages such as SCHEDULING that its OpenAPI spec omits.
			stage: {
				type: 'string',
				description:
					'Current job stage (for example CREATED, SCHEDULING, RUNNING, or terminal COMPLETED, ERROR, CANCELED, DELETED).',
			},
			message: { type: 'string' },
			url: { type: 'string' },
		},
		required: ['job_id', 'stage'],
	},
};

/** The slice of the Jobs API client the poll handler needs. */
export interface JobStatusReader {
	getJob(
		jobId: string,
		namespace?: string
	): Promise<{
		id: string;
		status: { stage: string; message?: string | null };
		owner?: { name?: string };
		url?: string;
		startedAt?: string;
		finishedAt?: string;
		environment?: Record<string, string>;
		secrets?: JobSecretsInfo;
	}>;
}

export interface JobEventsOptions {
	hfToken: string;
	username?: string;
	/** Test seam; defaults to the Hub Jobs API. */
	jobs?: JobStatusReader;
	now?: () => Date;
}

export function createJobPoller(options: JobEventsOptions) {
	const jobs = options.jobs ?? new JobsApiClient(options.hfToken, options.username);
	const now = options.now ?? (() => new Date());

	return async ({ arguments: args, cursor, maxAgeMs }: EventsPollParams): Promise<EventsPollResult> => {
		const jobId = args?.job_id;
		const namespace = args?.namespace;
		if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'job_id must be a valid job ID');
		}
		if (
			namespace !== undefined &&
			(typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace) || namespace === '.' || namespace === '..')
		) {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'namespace must be a valid user or organization name');
		}
		if (!options.jobs && !options.username && namespace === undefined) {
			throw new ProtocolError(
				ProtocolErrorCode.InternalError,
				'Unable to resolve job namespace (Hub whoami unavailable); pass namespace or retry later'
			);
		}

		let job: Awaited<ReturnType<JobStatusReader['getJob']>>;
		try {
			job = await jobs.getJob(jobId, namespace);
		} catch (error) {
			if (error instanceof HfApiError && (error.status === 401 || error.status === 403)) {
				throw new ProtocolError(FORBIDDEN as ProtocolErrorCode, 'Forbidden', { reason: 'No access to this job' });
			}
			if (error instanceof HfApiError && error.status === 404) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown job: ${jobId}`);
			}
			if (error instanceof HfApiError) {
				throw new ProtocolError(ProtocolErrorCode.InternalError, `Hub Jobs API error (${error.status ?? 'unknown'})`);
			}
			logger.warn({ err: error, jobId }, 'Unexpected failure polling job status');
			throw new ProtocolError(ProtocolErrorCode.InternalError, 'Failed to fetch job status');
		}

		const stage = job.status.stage;
		const nextPollMs = TERMINAL_STAGES.has(stage) ? TERMINAL_POLL_MS : ACTIVE_POLL_MS;

		// An unrecognised non-null cursor resets to the current stage with truncated: true per SEP-3415.
		if (typeof cursor === 'string' && !STAGE_CURSOR_PATTERN.test(cursor)) {
			return {
				resultType: 'complete',
				events: [],
				cursor: stage,
				truncated: true,
				hasMore: false,
				nextPollMs,
			};
		}

		// The cursor is the last stage the client saw. No cursor means "start from now".
		// A job that passes through several stages between polls reports only the latest.
		const changed = typeof cursor === 'string' && cursor !== stage;
		if (!changed) {
			return {
				resultType: 'complete',
				events: [],
				cursor: stage,
				truncated: false,
				hasMore: false,
				nextPollMs,
			};
		}

		const pollTime = now();
		const timestamp =
			(TERMINAL_STAGES.has(stage) && job.finishedAt) ||
			(stage === 'RUNNING' && job.startedAt) ||
			pollTime.toISOString();

		if (maxAgeMs !== undefined) {
			const eventTime = Date.parse(timestamp);
			if (Number.isFinite(eventTime) && eventTime < pollTime.getTime() - maxAgeMs) {
				return {
					resultType: 'complete',
					events: [],
					cursor: stage,
					truncated: true,
					hasMore: false,
					nextPollMs,
				};
			}
		}

		const sensitive = collectSensitiveValues(job, [options.hfToken]);
		const message = job.status.message ? redactSensitiveText(job.status.message, sensitive) : undefined;
		const url = job.url ? redactSensitiveText(job.url, sensitive) : undefined;
		const owner = namespace ?? job.owner?.name ?? options.username;
		return {
			resultType: 'complete',
			events: [
				{
					eventId: `${job.id}:${stage}`,
					name: JOB_STATUS_CHANGED,
					timestamp,
					data: {
						job_id: job.id,
						...(owner ? { namespace: owner } : {}),
						stage,
						...(message ? { message } : {}),
						...(url ? { url } : {}),
					},
				},
			],
			cursor: stage,
			truncated: false,
			hasMore: false,
			nextPollMs,
		};
	};
}
