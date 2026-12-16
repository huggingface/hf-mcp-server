import { z } from 'zod';

// hints only, the jobs api validates flavors so new hardware needs no schema change
export const CPU_FLAVORS = ['cpu-basic', 'cpu-upgrade', 'cpu-performance', 'cpu-xl'] as const;

export const GPU_FLAVORS = [
	't4-small',
	't4-medium',
	'l4x1',
	'l4x4',
	'l40sx1',
	'l40sx4',
	'l40sx8',
	'a10g-small',
	'a10g-large',
	'a10g-largex2',
	'a10g-largex4',
	'a100-large',
	'a100x4',
	'a100x8',
	'h200',
	'h200x2',
	'h200x4',
	'h200x8',
	'rtx-pro-6000',
	'rtx-pro-6000x2',
	'rtx-pro-6000x4',
	'rtx-pro-6000x8',
] as const;

export const ALL_FLAVORS = [...CPU_FLAVORS, ...GPU_FLAVORS] as const;

export const JOB_ARCHS = ['amd64', 'arm64'] as const;
export type JobArch = (typeof JOB_ARCHS)[number];

/**
 * Job status stages (from OpenAPI spec)
 */
export type JobStage = 'SCHEDULING' | 'RUNNING' | 'COMPLETED' | 'CANCELED' | 'ERROR' | 'DELETED';

/**
 * Job status object from API
 */
export interface JobStatus {
	stage: JobStage;
	message?: string | null;
	/** Published API field (OpenAPI `status.exposeUrls`). */
	exposeUrls?: string[];
	/** @deprecated never sent by the Hub; kept for older fixtures. */
	expose_urls?: string[];
}

/**
 * Secrets as returned by the Jobs API: an array of secret names (OpenAPI `secrets: string[]`).
 * Older fixtures used a name-to-value map; both shapes are accepted when reading.
 */
export type JobSecretsInfo = string[] | Record<string, string | null>;

/**
 * Job owner information
 */
export interface JobOwner {
	id: string;
	name: string;
	type?: 'user' | 'org';
}

/**
 * Hugging Face Hub volume mounted into a Job container.
 */
export type JobVolumeType = 'bucket' | 'model' | 'dataset' | 'space';

export interface JobVolume {
	type: JobVolumeType;
	source: string;
	mountPath: string;
	revision?: string;
	readOnly?: boolean;
	path?: string;
}

/**
 * Job information from API
 * Based on OpenAPI schema
 */
export interface JobInfo {
	id: string;
	createdAt: string;
	dockerImage?: string;
	spaceId?: string;
	command?: string[];
	arguments?: string[];
	environment: Record<string, string>;
	secrets?: JobSecretsInfo;
	flavor: string;
	arch?: JobArch;
	status: JobStatus;
	owner: JobOwner;
	createdBy?: JobOwner;
	tags?: string[];
	labels?: Record<string, string>;
	timeout?: number;
	/** Max seconds the job may wait in the queue for hardware before failing. */
	schedulingTimeoutSeconds?: number;
	// Additional fields not in OpenAPI but present in responses
	url?: string;
	endpoint?: string;
	startedAt?: string;
	finishedAt?: string;
}

/**
 * Job specification for creating jobs
 */
export interface JobSpec {
	dockerImage?: string;
	spaceId?: string;
	command: string[];
	arguments?: string[];
	environment?: Record<string, string>;
	secrets?: Record<string, string>;
	flavor: string;
	arch?: JobArch;
	timeoutSeconds?: number;
	/** Max seconds the job may wait in the queue for hardware before failing (5-86400). */
	schedulingTimeoutSeconds?: number;
	volumes?: JobVolume[];
	labels?: Record<string, string>;
	expose?: { ports: number[] };
	/** Enterprise resource group used for billing attribution. */
	resourceGroupId?: string;
}

/**
 * Scheduled job specification
 */
export interface ScheduledJobSpec {
	schedule: string;
	suspend?: boolean;
	jobSpec: JobSpec;
}

/**
 * Scheduled job information from API
 */
export interface ScheduledJobSpecInfo extends Omit<JobSpec, 'command' | 'secrets'> {
	/** Absent when the schedule runs the image's default command. */
	command?: string[];
	secrets?: JobSecretsInfo;
	/** Published API field (OpenAPI `jobSpec.timeout`, seconds); `timeoutSeconds` is the create-payload name. */
	timeout?: number;
}

export interface ScheduledJobInfo {
	id: string;
	schedule: string;
	suspend: boolean;
	jobSpec: ScheduledJobSpecInfo;
	/** Published API fields (OpenAPI `status.lastJob`, `status.nextJobRunAt`). */
	status?: { lastJob?: { id: string; at: string } | null; nextJobRunAt?: string };
	/** @deprecated never sent by the Hub; kept for older fixtures. */
	lastRun?: string;
	/** @deprecated never sent by the Hub; kept for older fixtures. */
	nextRun?: string;
	owner: JobOwner;
	createdAt: string;
}

/**
 * Log event from SSE stream
 */
export interface LogEvent {
	timestamp: string;
	data: string;
}

/**
 * Zod schemas for command arguments
 */

// Common args shared across commands
const commonArgsSchema = z.object({
	namespace: z.string().optional().describe('Target namespace (username or organization). Defaults to current user.'),
});

/** Label keys and values follow the Hub Jobs API constraints. */
export const jobLabelSchema = z
	.string()
	.max(100)
	.regex(/^[a-zA-Z0-9_-]*$/);
export const jobLabelsSchema = z.record(jobLabelSchema, jobLabelSchema);

export const jobSubmissionLabelsSchema = z
	.object({
		name: jobLabelSchema.optional().describe('Job name, an alias for labels.name. Do not provide both.'),
		labels: jobLabelsSchema
			.optional()
			.describe('Job labels. Keys and values: max 100 characters; alphanumeric, dash, underscore.'),
	})
	.refine((args) => args.name === undefined || !Object.prototype.hasOwnProperty.call(args.labels ?? {}, 'name'), {
		message: '`name` and the `name` key in `labels` cannot both be provided.',
		path: ['name'],
	});

const submissionArgsSchema = jobSubmissionLabelsSchema.safeExtend({
	...commonArgsSchema.shape,
	resource_group_id: z
		.string()
		.optional()
		.describe('Enterprise resource group ID for billing attribution. Requires its organization as namespace.'),
});

const schedulingTimeoutArgSchema = z
	.union([z.string(), z.number().int().min(5).max(86_400)])
	.optional()
	.describe('Max queue wait for hardware before failing (e.g. "5m", "90s", or 5-86400 seconds). Default: 24h');

// Run command args
export const runArgsSchema = submissionArgsSchema.safeExtend({
	image: z
		.string()
		.describe('Docker image or HF Space URL (e.g., "python:3.12" or "hf.co/spaces/user/space")')
		.optional()
		.default('python:3.12'), // NOTE -- this is a deviation from the hf jobs command (which has no default)
	command: z
		.union([z.string(), z.array(z.string())])
		.describe(
			'Command to execute. Arrays are literal argv (recommended, e.g., ["python", "script.py"]); no implicit shell execution. ' +
				'Strings tokenize quotes and escaping, not shell execution; shell operators are rejected. ' +
				'For pipes, chaining, redirections, or variable expansion, explicitly use ["/bin/sh", "-lc", "..."] only if the image provides that shell. ' +
				'For multiline scripts, use array with newlines in arguments.'
		),
	flavor: z
		.string()
		.min(1)
		.optional()
		.default('cpu-basic')
		.describe(`Hardware flavor, e.g. ${ALL_FLAVORS.join(', ')}. Other flavors the Jobs API accepts also work.`),
	arch: z.enum(JOB_ARCHS).optional().describe('CPU architecture ("amd64" or "arm64"). Defaults to "amd64".'),
	env: z.record(z.string(), z.string()).optional().describe('Environment variables as key-value pairs'),
	secrets: z
		.record(z.string(), z.string())
		.optional()
		.describe('Secrets as key-value pairs. Use HF_TOKEN=$HF_TOKEN to include your token'),
	timeout: z.string().optional().describe('Max duration (e.g., "5m", "2h", "30s"). Default: 30m').default('30m'),
	scheduling_timeout: schedulingTimeoutArgSchema,
	volumes: z
		.array(z.string())
		.optional()
		.describe(
			'Volume mounts using hf:// URLs. Format: hf://TYPE/OWNER/NAME[/PATH]:/MOUNT_PATH[:ro|:rw]. ' +
				'TYPE is models, datasets, spaces, or buckets. ' +
				'Examples: ["hf://datasets/org/ds:/data:ro", "hf://buckets/org/b:/output"].'
		),
	detach: z
		.boolean()
		.optional()
		.default(false)
		.describe('If true, return immediately with job ID. If false (default), tail logs for up to 10 seconds.'),
});

// UV command args
export const uvArgsSchema = submissionArgsSchema.safeExtend({
	script: z
		.string()
		.describe('Python script: local file path, URL, or inline code. UV will handle dependencies automatically.'),
	//	repo: z.string().optional().describe('Persistent repository name for script storage'), // consider reinstating if we decide to cache scripts
	with_deps: z.array(z.string()).optional().describe('Additional package dependencies'),
	script_args: z.array(z.string()).optional().describe('Arguments to pass to the script'),
	python: z.string().optional().describe('Python interpreter version (e.g., "3.12")'),
	flavor: z.string().min(1).optional().default('cpu-basic').describe('Hardware flavor'),
	arch: z.enum(JOB_ARCHS).optional().describe('CPU architecture ("amd64" or "arm64"). Defaults to "amd64".'),
	env: z.record(z.string(), z.string()).optional().describe('Environment variables as key-value pairs'),
	secrets: z
		.record(z.string(), z.string())
		.optional()
		.describe('Secrets as key-value pairs. Use HF_TOKEN=$HF_TOKEN to include your token'),
	timeout: z.string().optional().default('30m').describe('Max duration'),
	scheduling_timeout: schedulingTimeoutArgSchema,
	volumes: z
		.array(z.string())
		.optional()
		.describe(
			'Volume mounts using hf:// URLs. Format: hf://TYPE/OWNER/NAME[/PATH]:/MOUNT_PATH[:ro|:rw]. ' +
				'TYPE is models, datasets, spaces, or buckets.'
		),
	detach: z
		.boolean()
		.optional()
		.default(false)
		.describe('If true, return immediately with job ID. If false (default), tail logs for up to 10 seconds.'),
});

// PS command args
export const psArgsSchema = commonArgsSchema.extend({
	labels: jobLabelsSchema.optional().describe('Match all supplied labels.'),
	all: z.boolean().optional().default(false).describe('Show all jobs (default: only running)'),
	status: z.string().optional().describe('Filter by status ("RUNNING", "COMPLETED", "CANCELED", "ERROR", "DELETED")'),
});

// Logs command args
export const jobLogTailSchema = z.number().int().min(1).max(2000);
export const logsArgsSchema = commonArgsSchema.extend({
	job_id: z.string().describe('Job ID to fetch logs from'),
	tail: jobLogTailSchema.default(20).describe('Number of lines to return (default: 20, max 2000)'),
});

// Inspect command args
export const inspectArgsSchema = commonArgsSchema.extend({
	job_id: z.union([z.string(), z.array(z.string())]).describe('Job ID(s) to inspect'),
});

// Cancel command args
export const cancelArgsSchema = commonArgsSchema.extend({
	job_id: z.string().describe('Job ID to cancel'),
});

// Scheduled run args
export const scheduledRunArgsSchema = runArgsSchema.safeExtend({
	schedule: z.string().describe('Schedule: cron expression or shorthand (@hourly, @daily, @weekly, @monthly, @yearly)'),
	suspend: z.boolean().optional().default(false).describe('Create in suspended state'),
});

// Scheduled UV args
export const scheduledUvArgsSchema = uvArgsSchema.safeExtend({
	schedule: z.string().describe('Schedule: cron expression or shorthand'),
	suspend: z.boolean().optional().default(false).describe('Create in suspended state'),
});

// Scheduled PS args
export const scheduledPsArgsSchema = commonArgsSchema.extend({
	labels: jobLabelsSchema.optional().describe('Match all supplied labels.'),
	all: z.boolean().optional().default(false).describe('Show all scheduled jobs (default: hide suspended)'),
});

// Scheduled inspect/delete/suspend/resume args
export const scheduledJobArgsSchema = commonArgsSchema.extend({
	scheduled_job_id: z.string().describe('Scheduled job ID'),
});

/**
 * Export type aliases for use in commands
 */
export type RunArgs = z.infer<typeof runArgsSchema>;
export type UvArgs = z.infer<typeof uvArgsSchema>;
export type PsArgs = z.infer<typeof psArgsSchema>;
export type LogsArgs = z.infer<typeof logsArgsSchema>;
export type InspectArgs = z.infer<typeof inspectArgsSchema>;
export type CancelArgs = z.infer<typeof cancelArgsSchema>;
export type ScheduledRunArgs = z.infer<typeof scheduledRunArgsSchema>;
export type ScheduledUvArgs = z.infer<typeof scheduledUvArgsSchema>;
export type ScheduledPsArgs = z.infer<typeof scheduledPsArgsSchema>;
export type ScheduledJobArgs = z.infer<typeof scheduledJobArgsSchema>;

export const updateLabelsArgsSchema = commonArgsSchema.extend({
	job_id: z.string().describe('Job ID whose labels to update'),
	labels: jobLabelsSchema.describe('Replace all job labels. An empty object clears all labels.'),
});
export const scheduledUpdateLabelsArgsSchema = scheduledJobArgsSchema.extend({
	labels: jobLabelsSchema.describe('Replace all scheduled job labels. An empty object clears all labels.'),
});
export type UpdateLabelsArgs = z.infer<typeof updateLabelsArgsSchema>;
export type ScheduledUpdateLabelsArgs = z.infer<typeof scheduledUpdateLabelsArgsSchema>;
