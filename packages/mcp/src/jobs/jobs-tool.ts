import { z } from 'zod';
import { JobsApiClient } from './api-client.js';
import { updateLabelsCommand, scheduledUpdateLabelsCommand } from './commands/update-labels.js';
import { runCommand, uvCommand } from './commands/run.js';
import { psCommand } from './commands/ps.js';
import { logsCommand } from './commands/logs.js';
import type { JobsProgressCallback } from './progress.js';
import { inspectCommand, cancelCommand } from './commands/inspect.js';
import {
	scheduledRunCommand,
	scheduledUvCommand,
	scheduledPsCommand,
	scheduledInspectCommand,
	scheduledDeleteCommand,
	scheduledSuspendCommand,
	scheduledResumeCommand,
} from './commands/scheduled.js';
import { formatCommandHelp, extractFieldDetails } from './schema-help.js';
import { CPU_FLAVORS, GPU_FLAVORS } from './types.js';
import { DEFAULT_LOG_WAIT_SECONDS } from './sse-handler.js';
import {
	HF_JOBS_OPERATIONS,
	HF_JOBS_OUTPUT_SCHEMA,
	type HfJobsOperation,
	type HfJobsOutcome,
} from './hf-jobs-output-schema.js';
import { createHfJobsToolResult, type HfJobsToolResult, type JobsCommandResult } from './jobs-output.js';
import type {
	RunArgs,
	UvArgs,
	PsArgs,
	LogsArgs,
	InspectArgs,
	CancelArgs,
	UpdateLabelsArgs,
	ScheduledUpdateLabelsArgs,
	ScheduledRunArgs,
	ScheduledUvArgs,
	ScheduledPsArgs,
	ScheduledJobArgs,
} from './types.js';

// Re-export types
export * from './types.js';
export * from './hf-jobs-output-schema.js';
export * from './jobs-output.js';
export { JobsApiClient } from './api-client.js';

// Import Zod schemas for validation
import {
	runArgsSchema,
	uvArgsSchema,
	psArgsSchema,
	logsArgsSchema,
	inspectArgsSchema,
	cancelArgsSchema,
	updateLabelsArgsSchema,
	scheduledUpdateLabelsArgsSchema,
	scheduledRunArgsSchema,
	scheduledUvArgsSchema,
	scheduledPsArgsSchema,
	scheduledJobArgsSchema,
} from './types.js';

const OPERATION_NAMES = HF_JOBS_OPERATIONS;
type OperationName = HfJobsOperation;

const OPERATION_EXAMPLES: Partial<Record<OperationName, string>> = {
	'update-labels': `{"operation":"update-labels","args":{"job_id":"your-job-id","labels":{"team":"ml"}}}`,
	'scheduled update-labels': `{"operation":"scheduled update-labels","args":{"scheduled_job_id":"your-job-id","labels":{}}}`,
	run: `{
  "operation": "run",
  "args": {
    "image": "python:3.12",
    "command": ["python", "-c", "print('Hello from HF Jobs!')"],
    "flavor": "cpu-basic"
  }
}`,
	uv: `{
  "operation": "uv",
  "args": {
    "script": "import random\\nprint(42 + random.randint(1, 5))"
  }
}`,
	ps: `{"operation": "ps"}`,
	logs: `{
  "operation": "logs",
  "args": {"job_id": "your-job-id"}
}`,
	inspect: `{
  "operation": "inspect",
  "args": {"job_id": "your-job-id"}
}`,
	cancel: `{
  "operation": "cancel",
  "args": {"job_id": "your-job-id"}
}`,
	'scheduled run': `{
  "operation": "scheduled run",
  "args": {
    "schedule": "@hourly",
    "image": "python:3.12",
    "command": ["python", "backup.py"]
  }
}`,
	'scheduled uv': `{
  "operation": "scheduled uv",
  "args": {
    "schedule": "0 9 * * 1-5",
    "script": "import datetime\\nprint('daily check', datetime.datetime.utcnow())"
  }
}`,
	'scheduled ps': `{"operation": "scheduled ps"}`,
	'scheduled inspect': `{
  "operation": "scheduled inspect",
  "args": {"scheduled_job_id": "your-scheduled-job-id"}
}`,
	'scheduled delete': `{
  "operation": "scheduled delete",
  "args": {"scheduled_job_id": "your-scheduled-job-id"}
}`,
	'scheduled suspend': `{
  "operation": "scheduled suspend",
  "args": {"scheduled_job_id": "your-scheduled-job-id"}
}`,
	'scheduled resume': `{
  "operation": "scheduled resume",
  "args": {"scheduled_job_id": "your-scheduled-job-id"}
}`,
};

/**
 * Map of operation names to their validation schemas
 */
const OPERATION_SCHEMAS: Record<OperationName, z.ZodSchema> = {
	run: runArgsSchema,
	uv: uvArgsSchema,
	ps: psArgsSchema,
	logs: logsArgsSchema,
	inspect: inspectArgsSchema,
	cancel: cancelArgsSchema,
	'update-labels': updateLabelsArgsSchema,
	'scheduled update-labels': scheduledUpdateLabelsArgsSchema,
	'scheduled run': scheduledRunArgsSchema,
	'scheduled uv': scheduledUvArgsSchema,
	'scheduled ps': scheduledPsArgsSchema,
	'scheduled inspect': scheduledJobArgsSchema,
	'scheduled delete': scheduledJobArgsSchema,
	'scheduled suspend': scheduledJobArgsSchema,
	'scheduled resume': scheduledJobArgsSchema,
};

const HELP_FLAG = 'help';
const operationRequiresArgsCache = new Map<OperationName, boolean>();

const CPU_FLAVOR_LIST = CPU_FLAVORS.join(', ');
const GPU_FLAVOR_LIST = GPU_FLAVORS.join(', ');
const HARDWARE_FLAVORS_SECTION = [
	`**CPU:** ${CPU_FLAVOR_LIST}`,
	`**GPU:** ${GPU_FLAVOR_LIST}`,
	'Other flavors the Jobs API accepts also work.',
].join('\n');

const UNKNOWN_OPERATION_INSTRUCTIONS = `Available operations:
- run, uv, ps, logs, inspect, cancel, update-labels
- scheduled run, scheduled uv, scheduled ps, scheduled inspect, scheduled delete, scheduled suspend, scheduled resume, scheduled update-labels

Call this tool with no operation for full usage instructions.`;

function formatUnknownOperationMessage(requestedOperation?: string): string {
	return `Unknown operation: "${requestedOperation ?? 'unknown'}"
${UNKNOWN_OPERATION_INSTRUCTIONS}`;
}

function isHelpRequested(args: Record<string, unknown> | undefined): boolean {
	if (!args) {
		return false;
	}

	const helpValue = args[HELP_FLAG];
	return helpValue === true || helpValue === 'true';
}

function removeHelpFlag(args: Record<string, unknown> | undefined): Record<string, unknown> {
	if (!args || !(HELP_FLAG in args)) {
		return args ?? {};
	}

	const { [HELP_FLAG]: _ignored, ...rest } = args;
	return rest;
}

function isOperationName(value: string): value is OperationName {
	return (OPERATION_NAMES as readonly string[]).includes(value);
}

function formatExampleSnippet(operation: OperationName): string | undefined {
	const example = OPERATION_EXAMPLES[operation];
	if (!example) {
		return undefined;
	}

	return `Call this tool with:\n\`\`\`json\n${example}\n\`\`\``;
}

function renderExampleSection(title: string, operation: OperationName): string {
	const snippet = formatExampleSnippet(operation);
	if (!snippet) {
		return '';
	}

	return `### ${title}
${snippet}
`;
}

function operationRequiresArgs(operation: OperationName): boolean {
	const cached = operationRequiresArgsCache.get(operation);
	if (cached !== undefined) {
		return cached;
	}

	const schema = OPERATION_SCHEMAS[operation];
	if (!schema) {
		operationRequiresArgsCache.set(operation, false);
		return false;
	}

	const fields = extractFieldDetails(schema);
	const requiresArgs = fields.some((field) => !field.isOptional);
	operationRequiresArgsCache.set(operation, requiresArgs);
	return requiresArgs;
}

function formatCommandHelpWithExample(operation: OperationName, schema: z.ZodSchema): string {
	let help = formatCommandHelp(operation, schema);
	const exampleSnippet = formatExampleSnippet(operation);

	if (exampleSnippet) {
		help += `\n\n### Example\n${exampleSnippet}`;
	}

	return help;
}

function extractTopLevelArgs(params: { [key: string]: unknown }): Record<string, unknown> {
	const legacyArgs: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(params)) {
		if (key === 'operation' || key === 'args') {
			continue;
		}
		legacyArgs[key] = value;
	}
	return legacyArgs;
}

/**
 * Validate operation arguments against a Zod schema
 * Returns a ToolResult with detailed error message if validation fails
 */
function validateArgs<T extends z.ZodTypeAny>(
	schema: T,
	args: unknown,
	operationName: string
): { success: true; data: z.infer<T> } | { success: false; errorMessage: string } {
	const result = schema.safeParse(args);

	if (result.success) {
		return { success: true, data: result.data };
	}

	// Format Zod errors into a helpful message
	const errors = result.error.issues;
	const missingFields: string[] = [];
	const invalidFields: string[] = [];

	for (const err of errors) {
		const field = err.path.join('.');
		if (err.code === 'invalid_type' && err.input === undefined) {
			missingFields.push(`  • ${field}: ${err.message}`);
		} else {
			invalidFields.push(`  • ${field}: ${err.message}`);
		}
	}

	let errorMessage = `Error: Invalid parameters for '${operationName}'\n\n`;

	if (missingFields.length > 0) {
		errorMessage += `Missing required parameters:\n${missingFields.join('\n')}\n\n`;
	}

	if (invalidFields.length > 0) {
		errorMessage += `Invalid parameters:\n${invalidFields.join('\n')}\n\n`;
	}

	errorMessage += `Call this tool with {"operation": "${operationName}", "args": {"help": true}} to see valid arguments.`;

	return {
		success: false,
		errorMessage,
	};
}

/**
 * Usage instructions when tool is called with no arguments
 */
const USAGE_INSTRUCTIONS = `# HuggingFace Jobs API

Manage compute jobs on Hugging Face infrastructure.

## Available Commands

### Job Management
- **run** - Run a job with a Docker image
- **uv** - Run a Python script with UV (inline dependencies)
- **ps** - List jobs matching all supplied labels
- **logs** - Fetch job logs
- **inspect** - Get detailed job information
- **cancel** - Cancel a running job
- **update-labels** - Replace all labels (empty labels object clears all)

### Scheduled Jobs
- **scheduled run** - Create a scheduled job
- **scheduled uv** - Create a scheduled UV job
- **scheduled ps** - List scheduled jobs matching all supplied labels
- **scheduled inspect** - Get scheduled job details
- **scheduled delete** - Delete a scheduled job
- **scheduled suspend** - Pause a scheduled job
- **scheduled resume** - Resume a suspended job
- **scheduled update-labels** - Replace all scheduled job labels (empty labels object clears all)

## Examples

${renderExampleSection('Run a simple job', 'run')}${renderExampleSection('Run a Python script with UV', 'uv')}

## Deep Hub Dataset/Repo Analysis

Use Jobs for deep analysis prompts involving Hugging Face datasets, models, Spaces, repos, traces, or large Hub files—especially when the user asks to "analyze", "find trends", "process all rows/files", "run a complete analysis", "take your time", or "install/use Python libraries".

Recommended workflow:
1. Inspect the repo with \`hub_repo_details\` for schema, splits, and parquet URLs.
2. Run \`operation: "uv"\` with a self-contained Python script; do not call \`{"operation": "uv"}\` by itself except to request help.
3. Always put third-party packages in \`with_deps\`; do not assume packages like \`pandas\`, \`polars\`, \`pyarrow\`, \`datasets\`, or \`huggingface_hub\` are installed. Prefer \`with_deps\` over relying on inline PEP 723 script metadata.
4. Prefer converted parquet URLs for Hub datasets when available; they are often more reliable for mixed JSONL/session repos than \`datasets.load_dataset(...)\`.
5. Print the final report at the end of the job. If the initial response only shows installation logs or partial output, call \`logs\` with the exact returned job ID and a larger \`tail\`, e.g. \`{"tail": 500}\`.
6. Jobs do not automatically inherit the MCP server's Hugging Face token inside the container. For private/gated data or uploads, pass \`secrets: { "HF_TOKEN": "$HF_TOKEN" }\`.

Example:
\`\`\`json
{
  "operation": "uv",
  "args": {
    "with_deps": ["polars", "pyarrow", "huggingface_hub"],
    "timeout": "60m",
    "flavor": "cpu-upgrade",
    "script": "import polars as pl\\nurl = 'PARQUET_URL_FROM_HUB_REPO_DETAILS'\\ndf = pl.read_parquet(url)\\nprint(df.shape)\\nprint(df.head())"
  }
}
\`\`\`

If output is incomplete, fetch more logs:
\`\`\`json
{
  "operation": "logs",
  "args": {
    "job_id": "JOB_ID_FROM_RUN_RESPONSE",
    "tail": 500
  }
}
\`\`\`

## Hardware Flavors

${HARDWARE_FLAVORS_SECTION}

## Command Format Guidelines

**Array format (default):**
- Arrays are literal argv; no implicit shell execution. JSON keeps arguments intact (URLs with \`&\`, spaces, etc.)
- For pipes, chaining, redirections, or variable expansion, explicitly use ["/bin/sh", "-lc", "..."] only if the image provides that shell.
- Works with any language: Python, bash, node, npm, uv, etc.

**String format (simple cases only):**
- Still accepted for backwards compatibility: strings tokenize quotes and escaping, not shell execution
- Rejects shell operators; use literal argv for special characters in arguments, or an explicit shell for shell syntax
- \`$HF_TOKEN\` stays literal—forward it via \`secrets: { "HF_TOKEN": "$HF_TOKEN" }\`

**Multiline inline scripts:**
- Include newline characters directly in the argument (e.g., \`"first line\\nsecond line"\`)
- UV inline scripts are automatically base64-decoded inside the container; just send the raw script text

## Volumes

Attach Hub repositories or buckets into the job container with \`hf://\` volume URLs.

Format: \`hf://[TYPE/]OWNER/NAME[/PATH]:/MOUNT_PATH[:ro|:rw]\`

- \`TYPE\` is one of \`models\`, \`datasets\`, \`spaces\`, \`buckets\`, or \`container-creds\`; omitted type defaults to models.
- \`OWNER/NAME\` source IDs are required.
- Repositories are read-only; buckets default to \`:rw\`.
- For Jobs and schedules, \`hf://container-creds/OWNER/NAME:/docker\` mounts a Docker config.json for one cr.hf.co container repository. No subpath or revision. Pull only by default; append \`:rw\` to grant push access. Only use with trusted code. No HF_TOKEN forwarding is needed.

Example:
\`\`\`json
{
  "operation": "run",
  "args": {
    "image": "python:3.12",
    "command": ["python", "-c", "import os; print(os.listdir('/data'))"],
    "volumes": ["hf://datasets/org/dataset:/data:ro"]
  }
}
\`\`\`

### Show command-specific help
Call this tool with:
\`\`\`json
{"operation": "<operation>", "args": {"help": true}}
\`\`\`

## Tips

- Submissions accept \`name\` and \`labels\` (string key/value pairs). \`name\` is an alias for \`labels.name\`; do not supply both. Names are not unique identifiers: continue using job IDs for operations.
- Label keys and values allow up to 100 alphanumeric, dash, or underscore characters.
- Filter ps/scheduled ps with \`labels: {"name": "my-job"}\`. All supplied labels must match.
- update-labels/scheduled update-labels replace all user labels, including the name; omitted labels are removed and \`{}\` clears them.

- The uv-scripts organisation contains examples for common tasks. Inspect them with \`hf_fs\` (\`ls hf://datasets/uv-scripts\`) or \`hub_repo_details\`.
- Jobs default to non-detached mode (tail logs for up to ${DEFAULT_LOG_WAIT_SECONDS}s or until completion). Set \`detach: true\` to return immediately.
- Prefer array commands to avoid shell parsing surprises
- To access private Hub assets, include \`secrets: { "HF_TOKEN": "$HF_TOKEN" }\` (or \`${'${HF_TOKEN}'}\`) to inject your auth token.
- When not detached, logs are time-limited (${DEFAULT_LOG_WAIT_SECONDS}s max or until job completes) - check job page for full logs
`;

/**
 * Jobs tool configuration
 */
export const HF_JOBS_TOOL_CONFIG = {
	name: 'hf_jobs',
	title: 'Hugging Face Jobs',
	description:
		'Remote compute on CPU or GPU hardware (e.g. A100, H200) for Hugging Face workflows: run Python/UV scripts or Docker containers remotely. Run Python/UV or Docker jobs to deeply analyze Hub datasets, repos, traces, models, and large files; compute trends/statistics; run batch inference/evaluation; or perform long-running work with installed libraries. ' +
		'Use for dataset/repo analysis prompts when local chat inspection is insufficient. Includes submit, logs, inspect, cancel, schedule, labels/names, and volume mounting. ' +
		'Minimal run: {"operation":"run","args":{"image":"python:3.12","command":["python","-c","print(123)"]}}. ' +
		'Command arrays are literal argv; strings tokenize quotes and escaping, not shell execution. ' +
		'For pipes, chaining, redirections, or variable expansion, explicitly use ["/bin/sh", "-lc", "..."] only if the image provides that shell. ' +
		'Help: {"operation":"run","args":{"help":true}}; full usage: {}. ' +
		'Follow up with logs or inspect using args: {"job_id":"<returned job ID>"}.',
	schema: z.object({
		operation: z
			.enum(OPERATION_NAMES)
			.optional()
			.describe(`Operation to execute. Valid values: ${OPERATION_NAMES.map((cmd) => `"${cmd}"`).join(', ')}`),
		args: z.record(z.string(), z.unknown()).optional().describe('Operation-specific arguments as a JSON object'),
	}),
	outputSchema: HF_JOBS_OUTPUT_SCHEMA,
	annotations: {
		title: 'Hugging Face Jobs',
		destructiveHint: true,
		idempotentHint: false,
		readOnlyHint: false,
		openWorldHint: true,
	},
} as const;

/**
 * Jobs tool implementation
 */
export class HfJobsTool {
	private client: JobsApiClient;
	private hfToken?: string;
	private isAuthenticated: boolean;

	constructor(hfToken?: string, isAuthenticated?: boolean, namespace?: string) {
		this.hfToken = hfToken;
		this.isAuthenticated = isAuthenticated ?? !!hfToken;
		this.client = new JobsApiClient(hfToken, namespace);
	}

	/**
	 * Execute a jobs operation
	 */
	async execute(
		params: { operation?: string; args?: Record<string, unknown> },
		options?: { onProgress?: JobsProgressCallback }
	): Promise<HfJobsToolResult> {
		// If not authenticated, show upgrade message
		if (!this.isAuthenticated) {
			const message =
				'Jobs are available for Pro, Team and Enterprise users. Go to https://huggingface.co/pricing to get started.';
			return respond(undefined, message, {
				kind: 'unavailable',
				message,
				upgrade_url: 'https://huggingface.co/pricing',
			});
		}

		const requestedOperation = params.operation;

		// If no operation provided, return usage instructions
		if (!requestedOperation) {
			return respond(undefined, USAGE_INSTRUCTIONS, {
				kind: 'usage',
				available_operations: [...HF_JOBS_OPERATIONS],
				instructions: USAGE_INSTRUCTIONS,
			});
		}

		const normalizedOperation = requestedOperation.toLowerCase();
		if (!isOperationName(normalizedOperation)) {
			const message = formatUnknownOperationMessage(requestedOperation);
			return respond(undefined, message, { kind: 'error', code: 'unknown_operation', message }, true);
		}

		const operation = normalizedOperation;
		const legacyArgs = extractTopLevelArgs(params);
		const rawArgs = params.args ? params.args : Object.keys(legacyArgs).length > 0 ? legacyArgs : {};
		const schema = OPERATION_SCHEMAS[operation];
		const noArgsProvided = Object.keys(rawArgs).length === 0;

		if (schema && noArgsProvided && operationRequiresArgs(operation)) {
			const helpText = formatCommandHelpWithExample(operation, schema);
			const formatted = `No arguments provided for "${operation}".\n\n${helpText}`;
			return respond(operation, formatted, {
				kind: 'help',
				operation,
				reason: 'missing_arguments',
				instructions: helpText,
			});
		}
		const helpRequested = isHelpRequested(rawArgs);

		if (helpRequested) {
			if (!schema) {
				const message = `No help available for '${requestedOperation}'.`;
				return respond(operation, message, { kind: 'error', code: 'execution', message }, true);
			}

			const helpText = formatCommandHelpWithExample(operation, schema);
			return respond(operation, helpText, {
				kind: 'help',
				operation,
				reason: 'requested',
				instructions: helpText,
			});
		}

		const cleanedArgs = removeHelpFlag(rawArgs);
		let parsedArgs: Record<string, unknown> = cleanedArgs;

		// Validate operation arguments if schema exists
		if (schema) {
			const validation = validateArgs(schema, cleanedArgs, operation);
			if (!validation.success) {
				return respond(
					operation,
					validation.errorMessage,
					{ kind: 'error', code: 'validation', message: validation.errorMessage },
					true
				);
			}
			parsedArgs = validation.data as Record<string, unknown>;
		}

		try {
			let result: JobsCommandResult;

			switch (operation) {
				case 'update-labels':
					result = await updateLabelsCommand(parsedArgs as UpdateLabelsArgs, this.client, this.hfToken);
					break;
				case 'scheduled update-labels':
					result = await scheduledUpdateLabelsCommand(
						parsedArgs as ScheduledUpdateLabelsArgs,
						this.client,
						this.hfToken
					);
					break;
				case 'run':
					result = await runCommand(parsedArgs as RunArgs, this.client, this.hfToken, options?.onProgress);
					break;

				case 'uv':
					result = await uvCommand(parsedArgs as UvArgs, this.client, this.hfToken, options?.onProgress);
					break;

				case 'ps':
					result = await psCommand(parsedArgs as PsArgs, this.client);
					break;

				case 'logs':
					result = await logsCommand(parsedArgs as LogsArgs, this.client, this.hfToken, options?.onProgress);
					break;

				case 'inspect':
					result = await inspectCommand(parsedArgs as InspectArgs, this.client);
					break;

				case 'cancel':
					result = await cancelCommand(parsedArgs as CancelArgs, this.client);
					break;

				case 'scheduled run':
					result = await scheduledRunCommand(parsedArgs as ScheduledRunArgs, this.client, this.hfToken);
					break;

				case 'scheduled uv':
					result = await scheduledUvCommand(parsedArgs as ScheduledUvArgs, this.client, this.hfToken);
					break;

				case 'scheduled ps':
					result = await scheduledPsCommand(parsedArgs as ScheduledPsArgs, this.client);
					break;

				case 'scheduled inspect':
					result = await scheduledInspectCommand(parsedArgs as ScheduledJobArgs, this.client);
					break;

				case 'scheduled delete':
					result = await scheduledDeleteCommand(parsedArgs as ScheduledJobArgs, this.client);
					break;

				case 'scheduled suspend':
					result = await scheduledSuspendCommand(parsedArgs as ScheduledJobArgs, this.client);
					break;

				case 'scheduled resume':
					result = await scheduledResumeCommand(parsedArgs as ScheduledJobArgs, this.client);
					break;

				default: {
					const message = formatUnknownOperationMessage(requestedOperation);
					return respond(undefined, message, { kind: 'error', code: 'unknown_operation', message }, true);
				}
			}

			return createHfJobsToolResult(operation, result);
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			const message = `Error executing ${requestedOperation}: ${errorMessage}`;
			return respond(operation, message, { kind: 'error', code: 'execution', message }, true);
		}
	}
}

function respond(
	operation: HfJobsOperation | undefined,
	formatted: string,
	outcome: HfJobsOutcome,
	isError: boolean = false
): HfJobsToolResult {
	return createHfJobsToolResult(operation, {
		formatted,
		outcome,
		totalResults: 0,
		resultsShared: 0,
		...(isError ? { isError: true } : {}),
	});
}
