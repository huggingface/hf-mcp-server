import { afterEach, describe, expect, it, vi } from 'vitest';
import { HfApiError } from '../../src/hf-api-call.js';
import { JobsApiClient } from '../../src/jobs/api-client.js';
import { HF_JOB_OUTPUT_SCHEMA, HF_JOBS_OUTPUT_SCHEMA } from '../../src/jobs/hf-jobs-output-schema.js';
import {
	collectSensitiveValues,
	redactSensitiveText,
	toHfJobOutput,
	toHfScheduledJobOutput,
} from '../../src/jobs/jobs-output.js';
import { HF_JOBS_TOOL_CONFIG, HfJobsTool } from '../../src/jobs/jobs-tool.js';
import { logsArgsSchema, runArgsSchema } from '../../src/jobs/types.js';
import type { JobInfo, JobOwner, ScheduledJobInfo } from '../../src/jobs/types.js';

const mocks = vi.hoisted(() => ({
	fetchJobLogs: vi.fn(),
}));

vi.mock('../../src/jobs/sse-handler.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../src/jobs/sse-handler.js')>();
	return {
		...actual,
		fetchJobLogs: mocks.fetchJobLogs,
	};
});

const job: JobInfo = {
	id: 'job-123',
	url: 'https://huggingface.co/jobs/alice/job-123',
	endpoint: 'https://job-123.example.com',
	createdAt: '2026-08-13T10:00:00.000Z',
	finishedAt: '2026-08-13T10:01:00.000Z',
	dockerImage: 'python:3.12',
	command: ['python', '-c', 'print("done")'],
	arguments: [],
	environment: { PUBLIC_SETTING: 'plain-value' },
	secrets: { HF_TOKEN: 'real-secret', EMPTY_SECRET: null },
	flavor: 'cpu-basic',
	arch: 'arm64',
	status: { stage: 'COMPLETED', message: null },
	owner: { id: 'user-1', name: 'alice', type: 'user' },
	createdBy: { id: 'user-1', name: 'alice', type: 'user' },
	tags: ['test'],
	labels: { purpose: 'test' },
	timeout: 60,
	schedulingTimeoutSeconds: 600,
};

const scheduledJob: ScheduledJobInfo = {
	id: 'scheduled-123',
	schedule: '@daily',
	suspend: false,
	lastRun: '2026-08-12T10:00:00.000Z',
	nextRun: '2026-08-14T10:00:00.000Z',
	owner: job.owner,
	createdAt: '2026-08-10T10:00:00.000Z',
	jobSpec: {
		dockerImage: 'python:3.12',
		command: ['python', 'daily.py'],
		arguments: [],
		environment: { PUBLIC_SETTING: 'plain-value' },
		secrets: { HF_TOKEN: 'real-secret' },
		flavor: 'cpu-basic',
		timeoutSeconds: 120,
		schedulingTimeoutSeconds: 300,
		volumes: [{ type: 'dataset', source: 'org/data', mountPath: '/data', readOnly: true }],
		expose: { ports: [7860] },
	},
};

afterEach(() => {
	vi.restoreAllMocks();
	mocks.fetchJobLogs.mockReset();
});

describe('legacy logs arguments', () => {
	it('accepts a bounded integer tail and preserves the default', () => {
		const args = { job_id: job.id };
		expect(logsArgsSchema.parse(args).tail).toBe(20);
		for (const tail of [1, 2000]) expect(logsArgsSchema.parse({ ...args, tail }).tail).toBe(tail);
		for (const tail of [-1, 0, 1.5, 2001]) expect(logsArgsSchema.safeParse({ ...args, tail }).success).toBe(false);
	});
});

describe('HF Jobs structured output', () => {
	it('documents structured run, help, and shell boundaries in discovery and help', async () => {
		const description = HF_JOBS_TOOL_CONFIG.description;
		const match = /Minimal run: (.*)\. Command arrays/.exec(description);
		expect(match).not.toBeNull();
		const example = HF_JOBS_TOOL_CONFIG.schema.parse(JSON.parse(match![1]!));
		expect(example.operation).toBe('run');
		expect(runArgsSchema.parse(example.args).command).toEqual(['python', '-c', 'print(123)']);
		expect(description).toContain('{"operation":"run","args":{"help":true}}');
		expect(description).toContain('full usage: {}');
		expect(description).toContain('"job_id":"<returned job ID>"');
		const tool = new HfJobsTool('token', true);
		const usage = await tool.execute({});
		const help = await tool.execute({ operation: 'run', args: { help: true } });
		expect(help.structuredContent.outcome.kind).toBe('help');
		for (const text of [description, usage.formatted, help.formatted, runArgsSchema.shape.command.description!]) {
			expect(text).toContain('literal argv');
			expect(text).toContain('not shell execution');
			expect(text).toContain('/bin/sh');
			expect(text).toContain('-lc');
			expect(text).toContain('only if the image provides that shell');
			expect(text).not.toContain('POSIX shell semantics');
		}
	});

	it('maps jobs to a strict names-only output without sensitive values', () => {
		const output = toHfJobOutput({
			...job,
			command: ['python', '-c', 'print("plain-value", "real-secret")'],
			status: { ...job.status, message: 'completed with real-secret' },
		});

		expect(output).toMatchObject({
			id: 'job-123',
			endpoint: 'https://job-123.example.com',
			created_at: '2026-08-13T10:00:00.000Z',
			environment_variable_names: ['PUBLIC_SETTING'],
			secret_names: ['EMPTY_SECRET', 'HF_TOKEN'],
			timeout_seconds: 60,
			scheduling_timeout_seconds: 600,
		});
		expect(JSON.stringify(output)).not.toContain('plain-value');
		expect(JSON.stringify(output)).not.toContain('real-secret');
	});

	it('maps scheduled jobs, specs, and volumes without sensitive values', () => {
		const output = toHfScheduledJobOutput({
			...scheduledJob,
			jobSpec: {
				...scheduledJob.jobSpec,
				command: ['python', '-c', 'print("plain-value", "real-secret")'],
			},
		});

		expect(output).toMatchObject({
			id: 'scheduled-123',
			suspended: false,
			job_spec: {
				environment_variable_names: ['PUBLIC_SETTING'],
				secret_names: ['HF_TOKEN'],
				timeout_seconds: 120,
				scheduling_timeout_seconds: 300,
				volumes: [
					{
						type: 'dataset',
						source: 'org/data',
						mount_path: '/data',
						read_only: true,
					},
				],
				exposed_ports: [7860],
			},
		});
		expect(JSON.stringify(output)).not.toContain('plain-value');
		expect(JSON.stringify(output)).not.toContain('real-secret');
	});

	it('hardens nullable and non-conforming fields in toHfJobOutput and toHfScheduledJobOutput', () => {
		const jobOutput = toHfJobOutput({
			...job,
			timeout: null as unknown as number,
			command: ['python', null, 42, 'plain-value'] as unknown as string[],
			arguments: null as unknown as string[],
			tags: ['ok', null] as unknown as string[],
			labels: { keep: 'plain-value', drop: null, num: 123 } as unknown as Record<string, string>,
			status: { stage: 'RUNNING', message: 123 as unknown as string },
		});
		expect(jobOutput.timeout_seconds).toBeUndefined();
		expect(jobOutput.command).toEqual(['python', '<redacted>']);
		expect(jobOutput.arguments).toBeUndefined();
		expect(jobOutput.tags).toEqual(['ok']);
		expect(jobOutput.labels).toEqual({ keep: '<redacted>' });
		expect(jobOutput.status).toEqual({ stage: 'RUNNING' });
		expect(() => HF_JOB_OUTPUT_SCHEMA.parse(jobOutput)).not.toThrow();

		const jobNullMessage = toHfJobOutput({
			...job,
			status: { stage: 'COMPLETED', message: null },
		});
		expect(jobNullMessage.status.message).toBeNull();

		const jobStringMessage = toHfJobOutput({
			...job,
			status: { stage: 'ERROR', message: 'failed with plain-value' },
		});
		expect(jobStringMessage.status.message).toBe('failed with <redacted>');

		const scheduledOutput = toHfScheduledJobOutput({
			...scheduledJob,
			suspend: null as unknown as boolean,
			jobSpec: {
				...scheduledJob.jobSpec,
				command: null as unknown as string[],
				arguments: ['--flag', null] as unknown as string[],
				labels: { keep: 'plain-value', drop: null } as unknown as Record<string, string>,
				volumes: [
					{
						type: 'dataset',
						source: 'org/data',
						mountPath: '/data',
						readOnly: null as unknown as boolean,
					},
				],
				expose: { ports: null as unknown as number[] },
			},
		});
		expect(scheduledOutput.suspended).toBe(false);
		expect(scheduledOutput.job_spec.command).toBeUndefined();
		expect(scheduledOutput.job_spec.arguments).toEqual(['--flag']);
		expect(scheduledOutput.job_spec.labels).toEqual({ keep: '<redacted>' });
		expect(scheduledOutput.job_spec.volumes).toEqual([{ type: 'dataset', source: 'org/data', mount_path: '/data' }]);
		expect(scheduledOutput.job_spec.exposed_ports).toBeUndefined();
	});

	it('tolerates owner objects with extra profile fields (e.g. avatarUrl) from the Jobs API', () => {
		const output = toHfJobOutput({
			...job,
			owner: { id: 'user-1', name: 'alice', type: 'user', avatarUrl: 'https://example.com/a.png' } as JobOwner,
		});

		expect(output.owner).toEqual({ id: 'user-1', name: 'alice', type: 'user' });
		expect(() => HF_JOB_OUTPUT_SCHEMA.parse(output)).not.toThrow();
	});

	it('tolerates a createdBy object missing type', () => {
		const output = toHfJobOutput({
			...job,
			createdBy: { id: 'user-1', name: 'alice' } as JobOwner,
		});

		expect(output.created_by).toEqual({ id: 'user-1', name: 'alice' });
		expect(() => HF_JOB_OUTPUT_SCHEMA.parse(output)).not.toThrow();
	});

	it('accepts baseline owner shapes with and without type', () => {
		const withType = toHfJobOutput({ ...job, owner: { id: 'user-1', name: 'alice', type: 'org' } });
		const withoutType = toHfJobOutput({ ...job, owner: { id: 'user-1', name: 'alice' } });

		expect(withType.owner).toEqual({ id: 'user-1', name: 'alice', type: 'org' });
		expect(withoutType.owner).toEqual({ id: 'user-1', name: 'alice' });
		expect(() => HF_JOB_OUTPUT_SCHEMA.parse(withType)).not.toThrow();
		expect(() => HF_JOB_OUTPUT_SCHEMA.parse(withoutType)).not.toThrow();
	});

	it('preserves job id and status when owner/createdBy metadata is malformed end-to-end via the tool', async () => {
		vi.spyOn(JobsApiClient.prototype, 'getJob').mockResolvedValue({
			...job,
			status: { stage: 'COMPLETED' },
			owner: { id: 'user-1', name: 'alice', type: 'user', avatarUrl: 'https://example.com/a.png' } as JobOwner,
			createdBy: { id: 'user-1', name: 'alice' } as JobOwner,
		});

		const result = await new HfJobsTool('token', true).execute({
			operation: 'inspect',
			args: { job_id: 'job-123' },
		});

		expect(result.isError).toBeUndefined();
		expect(result.structuredContent.outcome).toMatchObject({
			kind: 'inspections',
			inspections: [{ job_id: 'job-123', status: 'success', job: { id: 'job-123', status: { stage: 'COMPLETED' } } }],
		});
	});

	it('redacts known values longest-first', () => {
		const values = collectSensitiveValues(job, ['token']);
		expect(redactSensitiveText('plain-value real-secret token', values)).toBe('<redacted> <redacted> <redacted>');
	});

	it('reads the published Jobs API shapes: secrets as a name array and status.exposeUrls', () => {
		const apiJob: JobInfo = {
			...job,
			secrets: ['HF_TOKEN', 'WANDB_API_KEY'],
			environment: { MODE: 'production', N: '1' },
			status: { stage: 'RUNNING', exposeUrls: ['https://job-123--8000.hf.jobs'] },
		};
		const output = toHfJobOutput(apiJob);
		expect(output.secret_names).toEqual(['HF_TOKEN', 'WANDB_API_KEY']);
		expect(output.status.expose_urls).toEqual(['https://job-123--8000.hf.jobs']);
		// Names are not values: an array of names contributes nothing to redaction.
		const values = collectSensitiveValues(apiJob, ['hf_caller_token']);
		expect(values).toEqual(['hf_caller_token', 'production']);
		expect(redactSensitiveText('HF_TOKEN=hf_caller_token MODE=production N=1', values)).toBe(
			'HF_TOKEN=<redacted> MODE=<redacted> N=1'
		);
	});

	it('maps a published scheduled job: optional command, status timing and jobSpec.timeout', () => {
		const output = toHfScheduledJobOutput({
			id: 'sched-1',
			schedule: '@daily',
			suspend: false,
			createdAt: '2026-08-13T10:00:00.000Z',
			owner: { id: 'user-1', name: 'alice', type: 'user' },
			status: { lastJob: { id: 'job-9', at: '2026-08-13T09:00:00.000Z' }, nextJobRunAt: '2026-08-14T09:00:00.000Z' },
			jobSpec: { dockerImage: 'python:3.12', flavor: 'cpu-basic', environment: {}, timeout: 600, secrets: ['S'] },
		});
		expect(output).toMatchObject({
			last_run: '2026-08-13T09:00:00.000Z',
			next_run: '2026-08-14T09:00:00.000Z',
			job_spec: { timeout_seconds: 600, secret_names: ['S'] },
		});
		expect(output.job_spec.command).toBeUndefined();
	});

	it('returns schema-valid informational and validation outcomes', async () => {
		const unavailable = await new HfJobsTool(undefined, false).execute({});
		const usage = await new HfJobsTool('token', true).execute({});
		const help = await new HfJobsTool('token', true).execute({ operation: 'run' });
		const unknown = await new HfJobsTool('token', true).execute({ operation: 'not-real' });
		const validation = await new HfJobsTool('token', true).execute({
			operation: 'run',
			args: { command: 42 },
		});

		expect(unavailable.structuredContent.outcome.kind).toBe('unavailable');
		expect(usage.structuredContent.outcome.kind).toBe('usage');
		expect(help.structuredContent.outcome).toMatchObject({ kind: 'help', reason: 'missing_arguments' });
		expect(unknown.structuredContent.outcome).toMatchObject({ kind: 'error', code: 'unknown_operation' });
		expect(validation.structuredContent.outcome).toMatchObject({ kind: 'error', code: 'validation' });
		for (const result of [unavailable, usage, help, unknown, validation]) {
			expect(HF_JOBS_OUTPUT_SCHEMA.parse(result.structuredContent)).toEqual(result.structuredContent);
		}
		expect(unknown.isError).toBe(true);
		expect(validation.isError).toBe(true);
	});

	it('returns filtered jobs with accurate counts and sanitized Markdown-independent records', async () => {
		vi.spyOn(JobsApiClient.prototype, 'listJobs').mockResolvedValue([
			{ ...job, status: { stage: 'RUNNING' } },
			{ ...job, id: 'job-complete', status: { stage: 'COMPLETED' } },
		]);

		const result = await new HfJobsTool('token', true).execute({ operation: 'ps', args: {} });

		expect(result.structuredContent).toMatchObject({
			operation: 'ps',
			outcome: {
				kind: 'jobs',
				total_jobs: 2,
				jobs: [{ id: 'job-123' }],
			},
			total_results: 2,
			results_shared: 1,
		});
		expect(JSON.stringify(result)).not.toContain('plain-value');
		expect(JSON.stringify(result)).not.toContain('real-secret');
	});

	it('filters ps by the requested status without requiring all', async () => {
		vi.spyOn(JobsApiClient.prototype, 'listJobs').mockResolvedValue([
			{ ...job, id: 'job-running', status: { stage: 'RUNNING' } },
			{ ...job, id: 'job-failed', status: { stage: 'ERROR' } },
			{ ...job, id: 'job-complete', status: { stage: 'COMPLETED' } },
		]);
		const ps = async (args: Record<string, unknown>) => {
			const result = await new HfJobsTool('token', true).execute({ operation: 'ps', args });
			const outcome = result.structuredContent.outcome;
			return { text: result.formatted, ids: outcome.kind === 'jobs' ? outcome.jobs.map(({ id }) => id) : undefined };
		};

		expect((await ps({ status: 'ERROR' })).ids).toEqual(['job-failed']);
		expect((await ps({ status: 'completed' })).ids).toEqual(['job-complete']);
		expect((await ps({ status: 'ERROR', all: true })).ids).toEqual(['job-failed']);
		expect((await ps({})).ids).toEqual(['job-running']);
		expect((await ps({ all: true })).ids).toEqual(['job-running', 'job-failed', 'job-complete']);
		expect(await ps({ status: 'CANCELED' })).toEqual({ text: 'No jobs found with status "CANCELED".', ids: [] });
	});

	it('returns a sanitized scheduled job and acknowledgement outcomes', async () => {
		vi.spyOn(JobsApiClient.prototype, 'getScheduledJob').mockResolvedValue({
			...scheduledJob,
			jobSpec: {
				...scheduledJob.jobSpec,
				volumes: [{ type: 'container-creds', source: 'org/builder', mountPath: '/docker', readOnly: false }],
			},
		});
		vi.spyOn(JobsApiClient.prototype, 'deleteScheduledJob').mockResolvedValue();

		const inspect = await new HfJobsTool('token', true).execute({
			operation: 'scheduled inspect',
			args: { scheduled_job_id: 'scheduled-123' },
		});
		const deleted = await new HfJobsTool('token', true).execute({
			operation: 'scheduled delete',
			args: { scheduled_job_id: 'scheduled-123' },
		});

		expect(HF_JOBS_OUTPUT_SCHEMA.parse(inspect.structuredContent).outcome).toMatchObject({
			kind: 'scheduled_job',
			scheduled_job: {
				id: 'scheduled-123',
				job_spec: {
					volumes: [{ type: 'container-creds', source: 'org/builder', mount_path: '/docker', read_only: false }],
				},
			},
		});
		expect(deleted.structuredContent.outcome).toMatchObject({
			kind: 'acknowledgement',
			resource_id: 'scheduled-123',
			action: 'deleted',
		});
		expect(JSON.stringify(inspect)).not.toContain('plain-value');
		expect(JSON.stringify(inspect)).not.toContain('real-secret');
	});

	it('forwards scheduling_timeout from legacy run, uv and scheduled run as integer seconds', async () => {
		const runJob = vi.spyOn(JobsApiClient.prototype, 'runJob').mockResolvedValue(job);
		const createScheduledJob = vi.spyOn(JobsApiClient.prototype, 'createScheduledJob').mockResolvedValue(scheduledJob);
		const tool = new HfJobsTool('token', true);

		await tool.execute({ operation: 'run', args: { command: ['ls'], scheduling_timeout: '5m', detach: true } });
		await tool.execute({ operation: 'uv', args: { script: 'print(1)', scheduling_timeout: 90, detach: true } });
		await tool.execute({ operation: 'run', args: { command: ['ls'], detach: true } });
		const scheduled = await tool.execute({
			operation: 'scheduled run',
			args: { schedule: '@daily', command: ['ls'], scheduling_timeout: '2h' },
		});

		expect(runJob.mock.calls.map(([spec]) => spec.schedulingTimeoutSeconds)).toEqual([300, 90, undefined]);
		expect(runJob.mock.calls[2]?.[0]).not.toHaveProperty('schedulingTimeoutSeconds');
		expect(createScheduledJob.mock.calls[0]?.[0].jobSpec.schedulingTimeoutSeconds).toBe(7200);
		expect(scheduled.structuredContent.outcome).toMatchObject({
			kind: 'scheduled_job',
			scheduled_job: { job_spec: { scheduling_timeout_seconds: 300 } },
		});
	});

	it('rejects legacy scheduling_timeout values outside 5-86400 seconds', async () => {
		const runJob = vi.spyOn(JobsApiClient.prototype, 'runJob').mockResolvedValue(job);
		const tool = new HfJobsTool('token', true);
		for (const scheduling_timeout of ['2s', '25h', 4, 86_401]) {
			const result = await tool.execute({
				operation: 'run',
				args: { command: ['ls'], scheduling_timeout, detach: true },
			});
			expect(result.isError).toBe(true);
		}
		expect(runJob).not.toHaveBeenCalled();
	});

	it('preserves a created job when attached log collection fails', async () => {
		vi.spyOn(JobsApiClient.prototype, 'runJob').mockResolvedValue({ ...job, status: { stage: 'RUNNING' } });
		mocks.fetchJobLogs.mockRejectedValue(new Error('stream unavailable'));

		const result = await new HfJobsTool('token', true).execute({
			operation: 'run',
			args: { command: ['python', '-c', 'print("done")'] },
		});

		expect(result.isError).toBeUndefined();
		expect(result.structuredContent).toMatchObject({
			operation: 'run',
			outcome: {
				kind: 'job',
				job: { id: 'job-123' },
				logs_error: 'stream unavailable',
			},
			total_results: 1,
			results_shared: 1,
		});
		expect(result.formatted).toContain('Could not collect logs: stream unavailable');
	});

	it('fails closed instead of returning unredacted logs when job metadata is unavailable', async () => {
		vi.spyOn(JobsApiClient.prototype, 'getNamespace').mockResolvedValue('alice');
		vi.spyOn(JobsApiClient.prototype, 'getJob').mockRejectedValue(new Error('metadata unavailable'));

		const result = await new HfJobsTool('token', true).execute({
			operation: 'logs',
			args: { job_id: 'job-123' },
		});

		expect(mocks.fetchJobLogs).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
		expect(result.structuredContent.outcome).toMatchObject({ kind: 'error', code: 'execution' });
		expect(result.formatted).toContain('Could not safely retrieve logs');
	});

	it('correlates partial multi-job inspection results and sanitizes Markdown', async () => {
		vi.spyOn(JobsApiClient.prototype, 'getJob').mockImplementation(async (jobId) => {
			if (jobId === 'missing') throw new Error('Not found');
			return job;
		});

		const result = await new HfJobsTool('token', true).execute({
			operation: 'inspect',
			args: { job_id: ['job-123', 'missing'] },
		});

		expect(result.structuredContent).toMatchObject({
			operation: 'inspect',
			outcome: {
				kind: 'inspections',
				requested_job_ids: ['job-123', 'missing'],
				inspections: [
					{ job_id: 'job-123', status: 'success', job: { id: 'job-123' } },
					{ job_id: 'missing', status: 'error', message: 'Failed to fetch job missing: Not found' },
				],
			},
			total_results: 2,
			results_shared: 1,
		});
		expect(result.formatted).toContain('Failed to fetch job missing: Not found');
		expect(result.formatted).not.toContain('plain-value');
		expect(result.formatted).not.toContain('real-secret');
	});

	it('does not include an API response body in execution errors', async () => {
		vi.spyOn(JobsApiClient.prototype, 'listJobs').mockRejectedValue(
			new HfApiError(
				'API request failed: 400 Bad Request',
				400,
				'Bad Request',
				'{"secrets":{"HF_TOKEN":"real-secret"}}'
			)
		);

		const result = await new HfJobsTool('token', true).execute({ operation: 'ps', args: {} });

		expect(result.structuredContent.outcome).toMatchObject({ kind: 'error', code: 'execution' });
		expect(JSON.stringify(result)).not.toContain('real-secret');
		expect(result.formatted).not.toContain('Server response');
	});
});
