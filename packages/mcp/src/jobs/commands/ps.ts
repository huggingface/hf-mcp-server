import type { PsArgs } from '../types.js';
import type { JobsApiClient } from '../api-client.js';
import { formatJobsTable } from '../formatters.js';
import { toHfJobOutput, type JobsCommandResult } from '../jobs-output.js';

/**
 * Execute the 'ps' command
 * Lists jobs with optional filtering
 */
export async function psCommand(args: PsArgs, client: JobsApiClient): Promise<JobsCommandResult> {
	// Fetch all jobs from API
	const allJobs = await client.listJobs(args.namespace, args.labels);

	// Filter jobs
	let jobs = allJobs;

	// An explicit status replaces the default of showing only running jobs
	const statusFilter = args.status?.toUpperCase();
	if (statusFilter) {
		jobs = jobs.filter((job) => job.status.stage.toUpperCase().includes(statusFilter));
	} else if (!args.all) {
		jobs = jobs.filter((job) => job.status.stage === 'RUNNING');
	}

	// Format as markdown table
	const table = formatJobsTable(jobs);

	if (jobs.length === 0) {
		return {
			formatted: statusFilter
				? `No jobs found with status "${statusFilter}".`
				: args.all
					? 'No jobs found.'
					: 'No running jobs found. Use `{"args": {"all": true}}` to show all jobs.',
			outcome: {
				kind: 'jobs',
				jobs: [],
				total_jobs: allJobs.length,
			},
			totalResults: allJobs.length,
			resultsShared: 0,
		};
	}

	return {
		formatted: `**Jobs (${jobs.length} of ${allJobs.length} total):**

${table}`,
		outcome: {
			kind: 'jobs',
			jobs: jobs.map((job) => toHfJobOutput(job)),
			total_jobs: allJobs.length,
		},
		totalResults: allJobs.length,
		resultsShared: jobs.length,
	};
}
