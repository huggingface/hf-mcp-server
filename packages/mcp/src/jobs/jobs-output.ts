import type { ToolResult } from '../types/tool-result.js';
import {
	HF_JOBS_OUTPUT_SCHEMA,
	type HfJobOutput,
	type HfJobsOperation,
	type HfJobsOutcome,
	type HfJobsOutput,
	type HfScheduledJobOutput,
} from './hf-jobs-output-schema.js';
import type { JobInfo, JobOwner, JobSecretsInfo, ScheduledJobInfo } from './types.js';

export interface JobsCommandResult {
	formatted: string;
	outcome: HfJobsOutcome;
	totalResults: number;
	resultsShared: number;
	isError?: boolean;
}

export interface HfJobsToolResult extends ToolResult {
	structuredContent: HfJobsOutput;
}

/**
 * The Jobs API's owner/createdBy objects are not schema-stable (e.g. extra
 * profile fields, or a missing `type`). Pick only the fields the output
 * schema promises instead of spreading the raw API object.
 */
function normalizeOwner(owner: JobOwner): { id: string; name: string; type?: 'user' | 'org' } {
	return {
		id: owner.id,
		name: owner.name,
		...(owner.type === 'user' || owner.type === 'org' ? { type: owner.type } : {}),
	};
}

function redactStrings(values: unknown, redact: (value: string) => string): string[] | undefined {
	return Array.isArray(values)
		? values.filter((value): value is string => typeof value === 'string').map(redact)
		: undefined;
}

function redactLabels(
	labels: Record<string, string> | undefined,
	redact: (value: string) => string
): Record<string, string> | undefined {
	if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return undefined;
	return Object.fromEntries(
		Object.entries(labels)
			.filter((entry): entry is [string, string] => typeof entry[1] === 'string')
			.map(([key, value]) => [key, redact(value)])
	);
}

export function toHfJobOutput(
	job: JobInfo,
	fallbackUrl?: string,
	additionalSensitiveValues: readonly string[] = []
): HfJobOutput {
	const sensitiveValues = collectSensitiveValues(job, additionalSensitiveValues);
	const redact = (value: string): string => redactSensitiveText(value, sensitiveValues);
	const command = redactStrings(job.command, redact);
	const args = redactStrings(job.arguments, redact);
	const tags = redactStrings(job.tags, redact);
	const labels = redactLabels(job.labels, redact);
	return {
		id: job.id,
		...(job.url || fallbackUrl ? { url: redact(job.url ?? fallbackUrl ?? '') } : {}),
		...(job.endpoint ? { endpoint: redact(job.endpoint) } : {}),
		created_at: job.createdAt,
		...(job.finishedAt ? { finished_at: job.finishedAt } : {}),
		...(job.dockerImage ? { docker_image: redact(job.dockerImage) } : {}),
		...(job.spaceId ? { space_id: redact(job.spaceId) } : {}),
		...(command ? { command } : {}),
		...(args ? { arguments: args } : {}),
		environment_variable_names: Object.keys(job.environment ?? {}).sort(),
		secret_names: secretNames(job.secrets),
		flavor: job.flavor,
		...(typeof job.arch === 'string' ? { arch: job.arch } : {}),
		status: {
			stage: job.status.stage,
			...(typeof job.status.message === 'string'
				? { message: redact(job.status.message) }
				: job.status.message === null
					? { message: null }
					: {}),
			...(exposeUrls(job) ? { expose_urls: exposeUrls(job)?.map(redact) } : {}),
		},
		owner: normalizeOwner(job.owner),
		...(job.createdBy ? { created_by: normalizeOwner(job.createdBy) } : {}),
		...(tags ? { tags } : {}),
		...(labels ? { labels } : {}),
		...(typeof job.timeout === 'number' ? { timeout_seconds: job.timeout } : {}),
		...(typeof job.schedulingTimeoutSeconds === 'number'
			? { scheduling_timeout_seconds: job.schedulingTimeoutSeconds }
			: {}),
	};
}

export function toHfScheduledJobOutput(
	job: ScheduledJobInfo,
	additionalSensitiveValues: readonly string[] = []
): HfScheduledJobOutput {
	const sensitiveValues = collectSensitiveValues(job.jobSpec, additionalSensitiveValues);
	const redact = (value: string): string => redactSensitiveText(value, sensitiveValues);
	const command = redactStrings(job.jobSpec.command, redact);
	const args = redactStrings(job.jobSpec.arguments, redact);
	const labels = redactLabels(job.jobSpec.labels, redact);
	return {
		id: job.id,
		schedule: job.schedule,
		suspended: Boolean(job.suspend),
		...(scheduledLastRun(job) ? { last_run: scheduledLastRun(job) } : {}),
		...(scheduledNextRun(job) ? { next_run: scheduledNextRun(job) } : {}),
		owner: normalizeOwner(job.owner),
		created_at: job.createdAt,
		job_spec: {
			...(job.jobSpec.dockerImage ? { docker_image: redact(job.jobSpec.dockerImage) } : {}),
			...(job.jobSpec.spaceId ? { space_id: redact(job.jobSpec.spaceId) } : {}),
			...(command ? { command } : {}),
			...(args ? { arguments: args } : {}),
			environment_variable_names: Object.keys(job.jobSpec.environment ?? {}).sort(),
			secret_names: secretNames(job.jobSpec.secrets),
			flavor: job.jobSpec.flavor,
			...(typeof job.jobSpec.arch === 'string' ? { arch: job.jobSpec.arch } : {}),
			...(scheduledTimeout(job) !== undefined ? { timeout_seconds: scheduledTimeout(job) } : {}),
			...(typeof job.jobSpec.schedulingTimeoutSeconds === 'number'
				? { scheduling_timeout_seconds: job.jobSpec.schedulingTimeoutSeconds }
				: {}),
			...(job.jobSpec.volumes
				? {
						volumes: job.jobSpec.volumes.map((volume) => ({
							type: volume.type,
							source: volume.source,
							mount_path: volume.mountPath,
							...(volume.revision ? { revision: volume.revision } : {}),
							...(typeof volume.readOnly === 'boolean' ? { read_only: volume.readOnly } : {}),
							...(volume.path ? { path: volume.path } : {}),
						})),
					}
				: {}),
			...(labels ? { labels } : {}),
			...(Array.isArray(job.jobSpec.expose?.ports) ? { exposed_ports: job.jobSpec.expose.ports } : {}),
		},
	};
}

/** Secret names: the Hub returns an array of names; older fixtures used a name-to-value map. */
export function secretNames(secrets: JobSecretsInfo | undefined): string[] {
	if (Array.isArray(secrets)) return secrets.filter((name): name is string => typeof name === 'string').sort();
	return Object.keys(secrets ?? {}).sort();
}

/** Secret values, only when known (the caller's own submission). A Hub name array carries none. */
function secretValues(secrets: JobSecretsInfo | undefined): string[] {
	if (!secrets || Array.isArray(secrets)) return [];
	return Object.values(secrets).filter((value): value is string => typeof value === 'string');
}

export function exposeUrls(job: Pick<JobInfo, 'status'>): string[] | undefined {
	const urls = job.status.exposeUrls ?? job.status.expose_urls;
	return Array.isArray(urls) ? urls.filter((url): url is string => typeof url === 'string') : undefined;
}

export function scheduledLastRun(job: ScheduledJobInfo): string | undefined {
	return job.status?.lastJob?.at ?? job.lastRun;
}

export function scheduledNextRun(job: ScheduledJobInfo): string | undefined {
	return job.status?.nextJobRunAt ?? job.nextRun;
}

function scheduledTimeout(job: ScheduledJobInfo): number | undefined {
	const timeout = job.jobSpec.timeout ?? job.jobSpec.timeoutSeconds;
	return typeof timeout === 'number' ? timeout : undefined;
}

/**
 * Environment values shorter than this are not redacted: values such as 1, true or cpu are not
 * secrets, and redacting them would mangle every log line. Secret values are always redacted.
 */
export const MIN_ENV_REDACT_LENGTH = 4;

export function collectSensitiveValues(
	source: { environment?: Record<string, string>; secrets?: JobSecretsInfo },
	additionalValues: readonly (string | undefined)[] = []
): string[] {
	return [
		...Object.values(source.environment ?? {}).filter(
			(value) => typeof value === 'string' && value.length >= MIN_ENV_REDACT_LENGTH
		),
		...secretValues(source.secrets),
		...additionalValues.filter((value): value is string => typeof value === 'string'),
	]
		.filter((value) => value.length > 0)
		.filter((value, index, all) => all.indexOf(value) === index)
		.sort((left, right) => right.length - left.length);
}

export function redactSensitiveText(text: string, sensitiveValues: readonly string[]): string {
	return sensitiveValues.reduce((redacted, value) => redacted.split(value).join('<redacted>'), text);
}

export function createHfJobsToolResult(
	operation: HfJobsOperation | undefined,
	result: JobsCommandResult
): HfJobsToolResult {
	const structuredContent = HF_JOBS_OUTPUT_SCHEMA.parse({
		...(operation ? { operation } : {}),
		outcome: result.outcome,
		total_results: result.totalResults,
		results_shared: result.resultsShared,
	});

	return {
		formatted: result.formatted,
		totalResults: result.totalResults,
		resultsShared: result.resultsShared,
		structuredContent,
		...(result.isError ? { isError: true } : {}),
	};
}
