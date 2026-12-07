import { z } from 'zod';
import { completenessSchema } from '../core/completeness.js';
import { definePtcTool, READ_ONLY, type PtcContext, type PtcTool } from '../core/tool.js';
import { PtcError, ptcHttpError, toPtcError } from '../core/errors.js';
import {
	DATASETS_SERVER_ORIGIN,
	HUB_ORIGIN,
	hubFetch,
	openCursor,
	PtcRepoMovedError,
	sealCursor,
} from '../core/hub-http.js';
import { parseRef, refSchema, repoItem } from '../core/refs.js';

// ---------------------------------------------------------------- helpers

type Json = Record<string, unknown>;
const rec = (v: unknown): Json | undefined =>
	v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}…[truncated]` : s);
const str = (v: unknown, max = 512): string | undefined => (typeof v === 'string' && v ? clip(v, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
function compact<T extends Json>(value: T): T {
	return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

const count = z.number().int().nonnegative();
const datasetRefSchema = z
	.object({ kind: z.literal('dataset'), id: z.string(), uri: z.string(), url: z.string() })
	.strict();
type DatasetRef = z.infer<typeof datasetRefSchema>;

function datasetTarget(ref: string): DatasetRef {
	const parsed = parseRef(ref, 'dataset');
	if (parsed.kind !== 'dataset') throw new PtcError('INVALID_ARGUMENT', 'dataset must be a dataset repository.');
	if (parsed.revision) {
		throw new PtcError('INVALID_ARGUMENT', 'the Dataset Viewer serves the main branch only; drop the @revision.');
	}
	return { ...repoItem('dataset', parsed.id), kind: 'dataset' };
}

/** Allowlisted datasets-server X-Error-Code values indicating permanent viewer incompatibility. */
const VIEWER_UNSUPPORTED_CODES = new Set([
	'DatasetWithScriptNotSupportedError',
	'NotSupportedDisabledViewerError',
	'ConfigNamesError',
]);

const RETRY_429_DELAYS_MS = [400, 900] as const;
const RETRY_429_MAX_DELAY_MS = 2_000;

function retry429DelayMs(headers: Headers, attempt: number): number {
	const header = headers.get('retry-after')?.trim();
	const secs = header ? Number(header) : Number.NaN;
	if (Number.isFinite(secs) && secs >= 0) {
		return Math.min(RETRY_429_MAX_DELAY_MS, Math.max(0, Math.round(secs * 1000)));
	}
	return (RETRY_429_DELAYS_MS[attempt] ?? 900) + Math.floor(Math.random() * 150);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new PtcError('CANCELLED', 'request cancelled.'));
	if (ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(new PtcError('CANCELLED', 'request cancelled.'));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener('abort', onAbort);
			resolve();
		}, ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function parseSplitPairs(data: Json): { config: string; split: string }[] {
	return arr(data.splits).flatMap((raw) => {
		const v = rec(raw);
		const config = str(v?.config, 256);
		const split = str(v?.split, 256);
		return config && split ? [{ config, split }] : [];
	});
}

function formatSplitSample(splits: { config: string; split: string }[]): string {
	const sample = splits
		.slice(0, 15)
		.map((s) => `${s.config}/${s.split}`)
		.join(', ');
	const more = splits.length > 15 ? ` (+${String(splits.length - 15)} more)` : '';
	return `${sample}${more}`;
}

async function viewer(path: string, params: Record<string, string | undefined>, ctx: PtcContext): Promise<Json> {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, value);
	const subject = `dataset viewer ${path.slice(1)}`;
	for (let attempt = 0; ; attempt++) {
		const res = await hubFetch(
			{
				origin: DATASETS_SERVER_ORIGIN,
				path,
				params: search,
				subject,
				timeoutMs: 20_000,
				allowStatus: [429, 500, 501],
			},
			ctx
		);
		if (res.status === 429) {
			if (attempt < RETRY_429_DELAYS_MS.length) {
				await sleepWithSignal(retry429DelayMs(res.headers, attempt), ctx.signal);
				continue;
			}
			throw new PtcError(
				'UPSTREAM_HTTP',
				`${subject}: rate limited (HTTP 429); reduce concurrent requests and retry.`,
				true
			);
		}
		if (res.status === 501 || res.status === 500) {
			const rawCode = res.headers.get('x-error-code')?.trim();
			const knownCode = rawCode && VIEWER_UNSUPPORTED_CODES.has(rawCode) ? rawCode : undefined;
			if (res.status === 501 || knownCode) {
				const detail = knownCode ? ` (${knownCode})` : '';
				throw new PtcError(
					'UNSUPPORTED',
					`Dataset Viewer is unavailable/unsupported for this dataset${detail}; inspect files with hf_repo_list_files / hf_repo_read_text.`,
					false
				);
			}
			throw ptcHttpError(res.status, subject, res.headers.get('x-error-message'));
		}
		const data = rec(res.data);
		if (!data) throw new PtcError('UPSTREAM_RESPONSE', `${subject}: malformed upstream data.`);
		return data;
	}
}

/**
 * For a gated dataset, ask the Hub whether this caller may read its content. `/api/datasets/:id` reports
 * `gated` for everyone (repo config, not per-caller access), whereas `/auth-check` needs content access:
 * 200 = access granted, 401 = anonymous, 403 = authenticated but not granted (or still pending).
 */
async function gatedAccess(encoded: string, datasetId: string, ctx: PtcContext): Promise<number | undefined> {
	try {
		const res = await hubFetch(
			{
				origin: HUB_ORIGIN,
				path: `/api/datasets/${encoded}/auth-check`,
				subject: `dataset ${datasetId} access check`,
				allowStatus: [401, 403, 404],
				as: 'none',
			},
			ctx
		);
		return res.status;
	} catch (error) {
		if (ctx.signal?.aborted) throw error;
		return undefined;
	}
}

/**
 * When the Dataset Viewer returns 401/403/404, probe the Hub dataset API (zero cost on happy path)
 * to distinguish renamed repos, gated repos the caller cannot read, and existing datasets without Viewer data.
 */
async function diagnoseViewerError(datasetId: string, original: PtcError, ctx: PtcContext): Promise<PtcError> {
	if (original.code !== 'NOT_FOUND' && original.code !== 'AUTH_REQUIRED' && original.code !== 'FORBIDDEN') {
		return original;
	}
	const noViewer = `inspect files with hf_repo_list_files / hf_repo_read_text.`;
	try {
		const encoded = datasetId.split('/').map(encodeURIComponent).join('/');
		const res = await hubFetch(
			{
				origin: HUB_ORIGIN,
				path: `/api/datasets/${encoded}`,
				subject: `dataset ${datasetId}`,
				allowStatus: [401, 403, 404],
			},
			ctx
		);
		if (res.status === 200) {
			const gated = rec(res.data)?.gated;
			if (gated) {
				const mode = typeof gated === 'string' ? gated : 'gated';
				const page = `${HUB_ORIGIN}/datasets/${datasetId}`;
				const access = await gatedAccess(encoded, datasetId, ctx);
				if (access === 401) {
					return new PtcError(
						'AUTH_REQUIRED',
						`dataset ${datasetId} is gated (${mode}); authenticate with a Hugging Face token whose account has accepted its conditions at ${page}.`
					);
				}
				if (access === 403) {
					return new PtcError(
						'FORBIDDEN',
						`dataset ${datasetId} is gated (${mode}) and this account has not been granted access${mode === 'manual' ? ' (or the request is still pending)' : ''}; request access at ${page}.`
					);
				}
				if (access === 200) {
					return new PtcError(
						original.code,
						`dataset ${datasetId} is gated (${mode}) and this account has access, but Dataset Viewer data is unavailable for it; ${noViewer}`
					);
				}
				return new PtcError(
					original.code,
					`dataset ${datasetId} is gated (${mode}) and Dataset Viewer data is unavailable; if this account has not accepted its conditions, request access at ${page}; otherwise ${noViewer}`
				);
			}
			return new PtcError(
				original.code,
				`dataset ${datasetId} exists, but Dataset Viewer data is unavailable for it; ${noViewer}`
			);
		}
	} catch (error) {
		if (error instanceof PtcRepoMovedError) {
			return new PtcError(
				'NOT_FOUND',
				`dataset ${datasetId} moved to ${error.to}; retry with hf://datasets/${error.to}.`
			);
		}
		if (ctx.signal?.aborted) throw error;
	}
	return original;
}

/** Compact Hugging Face `datasets` feature type, e.g. string, list<int64>, ClassLabel(neg, pos), Image. */
function featureType(feature: unknown, depth = 0): string {
	if (depth > 4) return '…';
	if (Array.isArray(feature)) return `list<${featureType(feature[0], depth + 1)}>`;
	const f = rec(feature);
	if (!f) return 'unknown';
	const type = f._type;
	if (type === 'Value') return str(f.dtype, 64) ?? 'unknown';
	if (type === 'ClassLabel') {
		const names = arr(f.names).filter((n): n is string => typeof n === 'string');
		const shown = names.slice(0, 10).join(', ');
		return `ClassLabel(${shown}${names.length > 10 ? `, … ${String(names.length)} classes` : ''})`;
	}
	if (type === 'Sequence' || type === 'List' || type === 'LargeList')
		return `list<${featureType(f.feature, depth + 1)}>`;
	if (typeof type === 'string') return type;
	const fields = Object.entries(f);
	const shown = fields.slice(0, 20).map(([k, v]) => `${k}: ${featureType(v, depth + 1)}`);
	return `{${shown.join(', ')}${fields.length > 20 ? ', …' : ''}}`;
}

const columnSchema = z.object({ name: z.string(), type: z.string() }).strict();
const MAX_COLUMNS = 200;
function columns(features: unknown): z.infer<typeof columnSchema>[] {
	// /info returns {name: feature}; /rows returns [{name, type}].
	const entries = Array.isArray(features)
		? features.map((f) => [rec(f)?.name, rec(f)?.type] as const)
		: Object.entries(rec(features) ?? {});
	return entries
		.flatMap(([name, type]) =>
			typeof name === 'string' ? [{ name: clip(name, 256), type: clip(featureType(type), 500) }] : []
		)
		.slice(0, MAX_COLUMNS);
}

// ---------------------------------------------------------------- hf_dataset_structure

const offsetRange = (total: number, noun: string): string =>
	`${String(total)} ${noun}${total === 1 ? '' : 's'} in total${total > 0 ? `, so use an offset from 0 to ${String(total - 1)}` : ', so use offset 0'}`;

const SECTIONS = ['splits', 'schema', 'sizes', 'parquet', 'statistics'] as const;
type Section = (typeof SECTIONS)[number];
const MAX_SPLITS = 200;
const MAX_CONFIGS = 20;
const MAX_PARQUET = 50;
const MAX_STAT_ITEMS = 20;

const splitSchema = z
	.object({
		config: z.string(),
		split: z.string(),
		numRows: count.optional(),
		numColumns: count.optional(),
		parquetSize: count.optional(),
		memorySize: count.optional(),
		// Size of the original data files.
		originalSize: count.optional(),
	})
	.strict();
type Split = z.infer<typeof splitSchema>;

function sizeEntry(raw: unknown): Split | undefined {
	const v = rec(raw);
	const config = str(v?.config, 256);
	const split = str(v?.split, 256);
	if (!v || !config || !split) return undefined;
	return compact({
		config,
		split,
		numRows: num(v.num_rows),
		numColumns: num(v.num_columns),
		parquetSize: num(v.num_bytes_parquet_files),
		memorySize: num(v.num_bytes_memory),
		originalSize: num(v.num_bytes_original_files),
	});
}

/** Keep scalar statistics; bound histograms and frequency tables. */
function compactStatistics(raw: unknown): Json {
	const out: Json = {};
	for (const [key, value] of Object.entries(rec(raw) ?? {})) {
		if (value === null || ['number', 'string', 'boolean'].includes(typeof value)) {
			out[key] = typeof value === 'string' ? clip(value, 200) : value;
		} else if (key === 'histogram') {
			const h = rec(value);
			const hist = arr(h?.hist);
			if (hist.length <= MAX_STAT_ITEMS) out.histogram = { hist, bin_edges: arr(h?.bin_edges) };
			else out.histogramOmitted = true;
		} else if (key === 'frequencies') {
			const top = Object.entries(rec(value) ?? {})
				.filter((e): e is [string, number] => typeof e[1] === 'number')
				.sort((a, b) => b[1] - a[1]);
			out.frequencies = Object.fromEntries(top.slice(0, MAX_STAT_ITEMS).map(([k, n]) => [clip(k, 200), n]));
			if (top.length > MAX_STAT_ITEMS) out.frequenciesTruncated = true;
		}
	}
	return out;
}

const structureOutput = z
	.object({
		dataset: datasetRefSchema,
		config: z.string().optional(),
		split: z.string().optional(),
		splits: z.array(splitSchema).max(MAX_SPLITS).optional(),
		splitsTruncated: z
			.boolean()
			.optional()
			.describe(`Only the first ${String(MAX_SPLITS)} splits; numSplits is the total.`),
		numSplits: count.optional(),
		totals: z
			.object({
				numRows: count.optional(),
				parquetSize: count.optional(),
				memorySize: count.optional(),
				originalSize: count.optional(),
			})
			.strict()
			.optional()
			.describe('Whole dataset, or the config when set.'),
		schema: z
			.array(
				z
					.object({
						config: z.string(),
						columns: z.array(columnSchema).max(MAX_COLUMNS),
						columnsTruncated: z.boolean().optional(),
						numColumns: count.optional().describe('Total, when columnsTruncated.'),
					})
					.strict()
			)
			.max(MAX_CONFIGS)
			.optional(),
		schemaTruncated: z
			.boolean()
			.optional()
			.describe(`Only the first ${String(MAX_CONFIGS)} configs; pass config for others.`),
		numSchemaConfigs: count.optional(),
		parquet: z
			.object({
				files: z
					.array(
						z
							.object({
								config: z.string(),
								split: z.string(),
								// Direct download of the auto-converted parquet (refs/convert/parquet).
								url: z.string(),
								filename: z.string().optional(),
								size: count.optional(),
							})
							.strict()
					)
					.max(MAX_PARQUET),
				truncated: z.boolean(),
				numFiles: count.describe('All matching files.'),
			})
			.strict()
			.optional(),
		statistics: z
			.object({
				numExamples: count.optional(),
				columns: z
					.array(
						z.object({ name: z.string(), type: z.string(), statistics: z.record(z.string(), z.unknown()) }).strict()
					)
					.max(MAX_COLUMNS),
				columnsTruncated: z.boolean().optional(),
				numColumns: count.optional().describe('Total, when columnsTruncated.'),
				partial: z.boolean().optional(),
			})
			.strict()
			.optional(),
		partial: z.boolean().describe('The Dataset Viewer processed only part of the data.'),
		// Summed over the requested sections, so not necessarily distinct splits.
		pending: count.describe('Pending processing entries.'),
		failed: count.describe('Failed processing entries.'),
		// Requested sections that could not be fetched.
		unavailable: z
			.array(z.object({ section: z.enum(SECTIONS), code: z.string(), message: z.string() }).strict())
			.max(SECTIONS.length)
			.optional(),
		// How to narrow the request when a section was truncated.
		hints: z.array(z.string()).max(SECTIONS.length).optional(),
	})
	.strict();
type StructureOutput = z.infer<typeof structureOutput>;

const structureTool = definePtcTool({
	name: 'hf_dataset_structure',
	family: 'dataset',
	title: 'Hugging Face dataset structure',
	description:
		'Inspect Hugging Face dataset structure (splits, subsets, columns) by dataset ID. Use the Dataset Viewer for one dataset: schema, feature types, split counts, sizes and parquet URLs. For row counts across search hits use hf_datasets_search with sort="numRows" instead of probing each hit; gated datasets may lack Viewer data. Select sections to return or narrow to a subset and split; per-column statistics require both. Results may be partial. See hf_dataset_rows.',
	input: z
		.object({
			dataset: refSchema.describe('Dataset: hf://datasets/owner/name (preferred), "owner/name" or URL.'),
			config: z.string().min(1).max(256).optional().describe('Limit to one config (subset): a splits[].config value.'),
			split: z
				.string()
				.min(1)
				.max(256)
				.optional()
				.describe('Limit to one split (splits[].split); required for statistics.'),
			include: z
				.array(z.enum(SECTIONS))
				.min(1)
				.max(SECTIONS.length)
				.optional()
				.describe('Sections to return (default splits, schema, sizes, parquet).'),
			splitsOffset: z
				.number()
				.int()
				.min(0)
				.default(0)
				.describe(`Start index into splits (pages of ${String(MAX_SPLITS)} when splitsTruncated).`),
			schemaOffset: z
				.number()
				.int()
				.min(0)
				.default(0)
				.describe(`Start index into schema configs (pages of ${String(MAX_CONFIGS)} when schemaTruncated).`),
		})
		.strict(),
	output: structureOutput,
	access: 'anonymous',
	annotations: READ_ONLY,
	run: async (input, ctx) => {
		const dataset = datasetTarget(input.dataset);
		const include = new Set<Section>(input.include ?? ['splits', 'schema', 'sizes', 'parquet']);
		if (include.has('statistics') && (!input.config || !input.split)) {
			throw new PtcError('INVALID_ARGUMENT', 'statistics requires config and split (see the splits section).');
		}
		const base = { dataset: dataset.id, config: input.config };
		const wantSplit = (s: { split: string }) => !input.split || s.split === input.split;
		let partial = false;
		let pending = 0;
		let failed = 0;
		const status = (data: Json) => {
			partial ||= data.partial === true;
			pending += arr(data.pending).length;
			failed += arr(data.failed).length;
		};

		const out: Partial<StructureOutput> = {};
		const hints: string[] = [];
		let listed: Split[] | undefined;
		let sized: Split[] | undefined;
		let schemaTotal: number | undefined;
		const sections: Record<Section, () => Promise<void>> = {
			splits: async () => {
				const data = await viewer('/splits', base, ctx);
				status(data);
				listed = arr(data.splits).flatMap((raw) => {
					const v = rec(raw);
					const config = str(v?.config, 256);
					const split = str(v?.split, 256);
					return config && split && wantSplit({ split }) ? [{ config, split }] : [];
				});
			},
			sizes: async () => {
				const data = await viewer('/size', base, ctx);
				status(data);
				const size = rec(data.size) ?? {};
				sized = arr(size.splits)
					.map(sizeEntry)
					.filter((s): s is Split => !!s && wantSplit(s));
				// Config-scoped /size returns size.config; dataset-wide returns size.dataset plus size.configs[].
				const total = input.config
					? (rec(size.config) ??
						rec(arr(size.configs).find((c) => rec(c)?.config === input.config)) ??
						rec(arr(size.configs)[0]))
					: rec(size.dataset);
				if (total) {
					out.totals = compact({
						numRows: num(total.num_rows),
						parquetSize: num(total.num_bytes_parquet_files),
						memorySize: num(total.num_bytes_memory),
						originalSize: num(total.num_bytes_original_files),
					});
				}
			},
			schema: async () => {
				const data = await viewer('/info', base, ctx);
				status(data);
				const info = rec(data.dataset_info) ?? {};
				const configs = input.config ? [[input.config, info] as const] : Object.entries(info);
				const schemaStart = input.schemaOffset;
				schemaTotal = configs.length;
				out.schema = configs.slice(schemaStart, schemaStart + MAX_CONFIGS).map(([config, value]) => {
					const features = rec(rec(value)?.features) ?? {};
					const cols = columns(features);
					const total = Object.keys(features).length;
					return compact({
						config: clip(config, 256),
						columns: cols,
						columnsTruncated: total > cols.length ? true : undefined,
						numColumns: total > cols.length ? total : undefined,
					});
				});
				if (out.schema.some((c) => c.columnsTruncated)) {
					hints.push(`schema: at most ${String(MAX_COLUMNS)} columns per config are listed (see numColumns).`);
				}
				if (schemaStart + out.schema.length < configs.length || schemaStart > 0) {
					out.schemaTruncated = schemaStart + out.schema.length < configs.length || undefined;
					out.numSchemaConfigs = configs.length;
					if (schemaStart + out.schema.length < configs.length) {
						hints.push(
							`schema: configs ${String(schemaStart + 1)}-${String(schemaStart + out.schema.length)} of ${String(configs.length)}; pass schemaOffset=${String(schemaStart + out.schema.length)} or pass config to narrow.`
						);
					}
				}
			},
			parquet: async () => {
				const data = await viewer('/parquet', base, ctx);
				status(data);
				const files = arr(data.parquet_files).flatMap((raw) => {
					const v = rec(raw);
					const config = str(v?.config, 256);
					const split = str(v?.split, 256);
					const url = str(v?.url, 2048);
					if (!config || !split || !url || !wantSplit({ split })) return [];
					return [compact({ config, split, url, filename: str(v?.filename, 512), size: num(v?.size) })];
				});
				out.parquet = {
					files: files.slice(0, MAX_PARQUET),
					truncated: files.length > MAX_PARQUET,
					numFiles: files.length,
				};
				if (files.length > MAX_PARQUET) {
					hints.push(
						`parquet: first ${String(MAX_PARQUET)} of ${String(files.length)} files; pass config and split to narrow.`
					);
				}
			},
			statistics: async () => {
				const data = await viewer('/statistics', { ...base, split: input.split }, ctx);
				// Statistics of a partially processed split make the whole answer partial (statistics.partial too).
				status(data);
				const stats = arr(data.statistics).flatMap((raw) => {
					const v = rec(raw);
					const name = str(v?.column_name, 256);
					if (!name) return [];
					const type = str(v?.column_type, 64) ?? 'unknown';
					return [{ name, type, statistics: compactStatistics(v?.column_statistics) }];
				});
				if (stats.length > MAX_COLUMNS) {
					hints.push(`statistics: first ${String(MAX_COLUMNS)} of ${String(stats.length)} columns returned.`);
				}
				out.statistics = compact({
					numExamples: num(data.num_examples),
					columns: stats.slice(0, MAX_COLUMNS),
					columnsTruncated: stats.length > MAX_COLUMNS ? true : undefined,
					numColumns: stats.length > MAX_COLUMNS ? stats.length : undefined,
					partial: typeof data.partial === 'boolean' ? data.partial : undefined,
				});
			},
		};

		const requested = SECTIONS.filter((s) => include.has(s));
		const errors: { section: Section; error: PtcError }[] = [];
		await Promise.all(
			requested.map(async (section) => {
				try {
					await sections[section]();
				} catch (error) {
					if (ctx.signal?.aborted) throw error;
					errors.push({ section, error: toPtcError(error, `dataset viewer ${section}`) });
				}
			})
		);
		if (errors.length === requested.length && errors[0]) {
			throw await diagnoseViewerError(dataset.id, errors[0].error, ctx);
		}

		// Merge /splits and /size into one config/split list.
		const key = (s: Split) => `${s.config}\u0000${s.split}`;
		const sizes = new Map((sized ?? []).map((s) => [key(s), s] as const));
		const splits = listed ? listed.map((s) => ({ ...s, ...sizes.get(key(s)) })) : sized;
		const splitsStart = input.splitsOffset;
		// An offset past the end is a caller error, not an empty page (offset 0 on an empty list is fine).
		if (splits && splitsStart > 0 && splitsStart >= splits.length) {
			throw new PtcError(
				'INVALID_ARGUMENT',
				`splitsOffset ${String(splitsStart)} is past the end: ${offsetRange(splits.length, 'split')}.`
			);
		}
		if (schemaTotal !== undefined && input.schemaOffset > 0 && input.schemaOffset >= schemaTotal) {
			throw new PtcError(
				'INVALID_ARGUMENT',
				`schemaOffset ${String(input.schemaOffset)} is past the end: ${offsetRange(schemaTotal, 'schema config')}${input.config ? ' (config is set, so the schema lists only that config)' : ''}.`
			);
		}
		const pagedSplits = splits ? splits.slice(splitsStart, splitsStart + MAX_SPLITS) : undefined;
		const moreSplits = Boolean(splits && pagedSplits && splitsStart + pagedSplits.length < splits.length);
		const result: StructureOutput = {
			dataset,
			...out,
			...(input.config ? { config: input.config } : {}),
			...(input.split ? { split: input.split } : {}),
			...(pagedSplits ? { splits: pagedSplits } : {}),
			...(moreSplits && splits ? { splitsTruncated: true, numSplits: splits.length } : {}),
			...(!moreSplits && splits && splitsStart > 0 ? { numSplits: splits.length } : {}),
			partial,
			pending,
			failed,
			...(errors.length
				? { unavailable: errors.map((e) => ({ section: e.section, code: e.error.code, message: e.error.message })) }
				: {}),
			...(moreSplits && splits && pagedSplits
				? {
						hints: [
							`splits: ${String(splitsStart + 1)}-${String(splitsStart + pagedSplits.length)} of ${String(splits.length)}; pass splitsOffset=${String(splitsStart + pagedSplits.length)} or config to narrow.`,
						],
					}
				: {}),
		};
		if (hints.length) result.hints = [...(result.hints ?? []), ...hints].slice(0, SECTIONS.length);
		return result;
	},
});

// ---------------------------------------------------------------- hf_dataset_rows

/** Aggregate text budget for all cells of one page (keys + serialized values, markers excluded). */
const ROWS_CHAR_BUDGET = 60_000;
/** Sent with reason text_budget, so the caveat costs bytes only when it applies. */
const TEXT_BUDGET_HINT = `The ~${String(ROWS_CHAR_BUDGET / 1000)}k-character page budget was reached: later cells are replaced by a marker and the page may end early. Continue with nextCursor or request fewer rows.`;
const DEFAULT_MAX_CELL_CHARS = 2_000;
const MAX_CELL_CHARS_CAP = 20_000;
const MIN_CELL_CHARS = 200;
const BUDGET_MARKER = '…[omitted: page text budget reached]';

/** Below this, a cell that must be cut carries no useful content and becomes BUDGET_MARKER instead. */
const MIN_USEFUL_CELL_CHARS = 32;
const MAX_NESTING = 6;
const NESTED_MARKER = '…[nested value truncated]';
const OMITTED_KEYS = '…omittedKeys';
const truncationSuffix = (cut: number): string => `…[truncated ${String(cut)} chars]`;
const omittedItems = (n: number): string => `…[${String(n)} more items omitted]`;
const jsonLength = (value: unknown): number => (JSON.stringify(value) ?? '').length;
const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

interface Bounded {
	value: unknown;
	/** True only when something was actually cut or omitted. */
	truncated: boolean;
}

/**
 * Longest prefix plus truncation suffix whose measured length (raw for top-level cells, JSON-quoted when
 * nested) is at most `limit`; undefined when not even the suffix fits. Never splits a surrogate pair.
 */
function clipString(value: string, limit: number, measure: (s: string) => number): Bounded | undefined {
	if (measure(value) <= limit) return { value, truncated: false };
	const fits = (k: number) => measure(value.slice(0, k) + truncationSuffix(value.length - k)) <= limit;
	if (!fits(0)) return undefined;
	let lo = 0;
	let hi = Math.min(value.length - 1, limit);
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (fits(mid)) lo = mid;
		else hi = mid - 1;
	}
	let k = lo;
	while (k > 0 && (isHighSurrogate(value.charCodeAt(k - 1)) || !fits(k))) k--;
	return { value: value.slice(0, k) + truncationSuffix(value.length - k), truncated: true };
}

/** Fair share of `avail` for the next of `left` children, so early children cannot starve later ones. */
function share(avail: number, left: number, spread: number, floor: number): number {
	return left > 1 ? Math.max(Math.floor(avail / Math.min(left, spread)), Math.min(avail, floor)) : avail;
}

/**
 * Recursively truncate nested arrays/objects to at most `budget` JSON characters while keeping valid JSON
 * structure and short metadata keys (e.g. conversation message roles) intact. Omission markers are counted
 * inside the budget. Returns undefined when nothing meaningful fits.
 */
function boundStructured(value: unknown, budget: number, depth: number): Bounded | undefined {
	if (typeof value === 'string') return clipString(value, budget, jsonLength);
	if (jsonLength(value) <= budget) return { value, truncated: false };
	// Numbers, booleans and null cannot be cut.
	if (value === null || typeof value !== 'object') return undefined;
	if (depth >= MAX_NESTING) {
		return jsonLength(NESTED_MARKER) <= budget ? { value: NESTED_MARKER, truncated: true } : undefined;
	}
	return Array.isArray(value) ? boundArray(value, budget, depth) : boundObject(value as Json, budget, depth);
}

function boundArray(value: unknown[], budget: number, depth: number): Bounded | undefined {
	const out: unknown[] = [];
	let used = 2; // brackets; each element is charged one comma (conservative by one).
	let truncated = false;
	for (let i = 0; i < value.length; i++) {
		const left = value.length - i;
		// Keep room for the marker that replaces the rest if a later element does not fit.
		const reserve = left > 1 ? jsonLength(omittedItems(left - 1)) + 1 : 0;
		const avail = budget - used - 1 - reserve;
		const item = value[i];
		const scalar = item === null || typeof item !== 'object';
		const child = avail > 0 ? boundStructured(item, scalar ? avail : share(avail, left, 8, 80), depth + 1) : undefined;
		if (!child) {
			const marker = omittedItems(left);
			if (used + 1 + jsonLength(marker) > budget) return undefined; // only possible for the first element
			out.push(marker);
			return { value: out, truncated: true };
		}
		out.push(child.value);
		used += jsonLength(child.value) + 1;
		truncated ||= child.truncated;
	}
	return { value: out, truncated };
}

function boundObject(value: Json, budget: number, depth: number): Bounded | undefined {
	const entries = Object.entries(value);
	const out: Json = {};
	let used = 2; // braces; each entry is charged `"key":` plus one comma.
	let truncated = false;
	const markerCost = (n: number) => jsonLength(OMITTED_KEYS) + 1 + String(n).length + 1;
	for (let i = 0; i < entries.length; i++) {
		const [k, v] = entries[i] as [string, unknown];
		const left = entries.length - i;
		const reserve = left > 1 ? markerCost(left - 1) : 0;
		const avail = budget - used - jsonLength(k) - 2 - reserve;
		const scalar = v === null || typeof v !== 'object';
		const child = avail > 0 ? boundStructured(v, scalar ? avail : share(avail, left, 6, 60), depth + 1) : undefined;
		if (!child) {
			if (used + markerCost(left) > budget) return undefined; // only possible for the first entry
			out[OMITTED_KEYS] = left;
			return { value: out, truncated: true };
		}
		out[k] = child.value;
		used += jsonLength(k) + 2 + jsonLength(child.value);
		truncated ||= child.truncated;
	}
	return { value: out, truncated };
}

/**
 * Bound one cell to `limit` characters (raw length for strings, JSON length otherwise, matching textLength).
 * The result never exceeds `limit`, except that a cell which must be cut but has less than
 * MIN_USEFUL_CELL_CHARS left becomes BUDGET_MARKER (a fixed 36-char marker, not charged to the page budget).
 * @internal Exported for tests.
 */
export function boundCell(value: unknown, limit: number): Bounded {
	if (textLength(value) <= limit) return { value, truncated: false };
	if (limit < MIN_USEFUL_CELL_CHARS) return { value: BUDGET_MARKER, truncated: true };
	const bounded =
		typeof value === 'string' ? clipString(value, limit, (s) => s.length) : boundStructured(value, limit, 0);
	return bounded ?? { value: BUDGET_MARKER, truncated: true };
}

interface RowItem {
	rowIdx: number;
	row: Json;
	truncatedCells?: string[];
	omittedColumns?: number;
}

const textLength = (value: unknown): number =>
	typeof value === 'string' ? value.length : (JSON.stringify(value) ?? '').length;

const rowsTool = definePtcTool({
	name: 'hf_dataset_rows',
	family: 'dataset',
	title: 'Read rows from a Hugging Face dataset',
	description:
		'Read Hugging Face dataset rows (samples, previews, records) for a chosen subset and split. Use the Dataset Viewer to filter and sort with SQL-like expressions, or choose a separate full-text search in string columns. Returns row values and indices, column names and types, and indicators of truncated cells. Pages contain up to 100 rows; continue with nextCursor, or start at a row with offset. Avoid large parallel bursts (datasets-server rate-limits bursts; use hf_job_run or Parquet files for bulk scans). See hf_dataset_structure.',
	input: z
		.object({
			dataset: refSchema.describe('Dataset: hf://datasets/owner/name (preferred), "owner/name" or URL.'),
			config: z
				.string()
				.min(1)
				.max(256)
				.optional()
				.describe(
					'Config from hf_dataset_structure splits[].config, e.g. "default". Auto-resolved only when unambiguous.'
				),
			split: z
				.string()
				.min(1)
				.max(256)
				.optional()
				.describe('Split from hf_dataset_structure splits[].split, e.g. "train". Auto-resolved only when unambiguous.'),
			offset: z.number().int().min(0).default(0).describe('First row index.'),
			limit: z.number().int().min(1).max(100).default(20).describe('Rows to return (max 100).'),
			where: z
				.string()
				.min(1)
				.max(2000)
				.optional()
				.describe('SQL filter, columns double-quoted: "label" = 1 AND "lang" = \'en\'.'),
			orderby: z
				.string()
				.min(1)
				.max(500)
				.optional()
				.describe('Sort, columns double-quoted: "score" DESC (Dataset Viewer /filter).'),
			search: z
				.string()
				.min(1)
				.max(500)
				.optional()
				.describe('Full-text search in string columns; cannot be combined with where/orderby.'),
			maxCellChars: z
				.number()
				.int()
				.min(MIN_CELL_CHARS)
				.max(MAX_CELL_CHARS_CAP)
				.default(DEFAULT_MAX_CELL_CHARS)
				.describe(
					`Max chars per cell before truncation (default ${String(DEFAULT_MAX_CELL_CHARS)}, max ${String(MAX_CELL_CHARS_CAP)}).`
				),
			cursor: z
				.string()
				.max(4096)
				.optional()
				.describe('nextCursor from a previous call with the same arguments (overrides offset).'),
		})
		.strict(),
	output: z
		.object({
			dataset: datasetRefSchema,
			config: z.string(),
			split: z.string(),
			mode: z.enum(['rows', 'filter', 'search']),
			columns: z.array(columnSchema).max(MAX_COLUMNS),
			items: z
				.array(
					z
						.object({
							rowIdx: count,
							row: z.record(z.string(), z.unknown()),
							// Columns whose values were truncated (by the Dataset Viewer or this tool).
							truncatedCells: z.array(z.string()).max(MAX_COLUMNS).optional(),
							omittedColumns: count
								.optional()
								.describe(`Columns past the first ${String(MAX_COLUMNS)}, left out of row.`),
						})
						.strict()
				)
				.max(100),
			returnedCount: count,
			offset: count,
			nextCursor: z.string().nullable(),
			completeness: completenessSchema({
				total: count.optional().describe('Rows in the split, or matches for filter/search.'),
				partial: z.boolean().optional().describe('Only part of a large split was searched.'),
			}),
		})
		.strict(),
	access: 'anonymous',
	annotations: READ_ONLY,
	run: async (input, ctx) => {
		const dataset = datasetTarget(input.dataset);
		if (input.search && (input.where || input.orderby)) {
			throw new PtcError('INVALID_ARGUMENT', 'search cannot be combined with where/orderby; use one mode.');
		}
		const mode: 'rows' | 'filter' | 'search' = input.search
			? 'search'
			: input.where || input.orderby
				? 'filter'
				: 'rows';
		let config = input.config;
		let split = input.split;
		let resolvedFromSplits = false;
		if (!config || !split) {
			const splitsData = await viewer('/splits', { dataset: dataset.id }, ctx).catch(async (error: unknown) => {
				if (
					error instanceof PtcError &&
					(error.code === 'NOT_FOUND' || error.code === 'AUTH_REQUIRED' || error.code === 'FORBIDDEN')
				) {
					throw await diagnoseViewerError(dataset.id, error, ctx);
				}
				throw error;
			});
			const known = parseSplitPairs(splitsData);
			const pendingCount = arr(splitsData.pending).length;
			const failedCount = arr(splitsData.failed).length;
			const incomplete = pendingCount > 0 || failedCount > 0;
			const matching = known.filter((s) => (!config || s.config === config) && (!split || s.split === split));
			if (matching.length === 1 && matching[0] && !incomplete) {
				config = matching[0].config;
				split = matching[0].split;
				resolvedFromSplits = true;
			} else if (incomplete && matching.length <= 1) {
				const available = matching.length > 0 ? ` Currently listed: ${formatSplitSample(matching)}.` : '';
				if (matching.length === 0 && pendingCount > 0) {
					throw new PtcError(
						'UPSTREAM_UNAVAILABLE',
						`Dataset Viewer splits for ${dataset.id} are still processing; retry shortly or pass config and split explicitly.`,
						true
					);
				}
				throw new PtcError(
					'INVALID_ARGUMENT',
					`splits for dataset ${dataset.id} are incomplete (${String(pendingCount)} pending, ${String(failedCount)} failed); pass config and split explicitly or retry later.${available}`
				);
			} else if (matching.length === 0) {
				const detail = known.length > 0 ? ` Available: ${formatSplitSample(known)}.` : '';
				throw new PtcError('INVALID_ARGUMENT', `no matching config/split found for dataset ${dataset.id}.${detail}`);
			} else {
				throw new PtcError(
					'INVALID_ARGUMENT',
					`config and split are ambiguous for dataset ${dataset.id}; pass config and split explicitly. Available: ${formatSplitSample(matching)}.`
				);
			}
		}
		const binding = [
			'hf_dataset_rows',
			dataset.id,
			config,
			split,
			input.where,
			input.orderby,
			input.search,
			input.limit,
		];
		const cursorOffset = openCursor(input.cursor, binding, ctx);
		const offset = cursorOffset !== undefined ? Number(cursorOffset) : input.offset;
		const data = await viewer(
			`/${mode}`,
			{
				dataset: dataset.id,
				config,
				split,
				offset: String(offset),
				length: String(input.limit),
				where: input.where,
				orderby: input.orderby,
				query: input.search,
			},
			ctx
		).catch(async (error: unknown) => {
			const isRateLimit =
				error instanceof PtcError && error.code === 'UPSTREAM_HTTP' && error.message.includes('HTTP 429');
			if (
				!resolvedFromSplits &&
				!isRateLimit &&
				error instanceof PtcError &&
				(error.code === 'INVALID_ARGUMENT' || error.code === 'NOT_FOUND' || error.code === 'UPSTREAM_HTTP')
			) {
				// Validate config/split against /splits on error so bad split names never surface as opaque 500s.
				// Only the locally built "not found" error replaces the original; /splits failures fall through.
				let notFound: PtcError | undefined;
				try {
					const splitsData = await viewer('/splits', { dataset: dataset.id }, ctx);
					const known = parseSplitPairs(splitsData);
					if (known.length > 0 && !known.some((s) => s.config === config && s.split === split)) {
						notFound = new PtcError(
							'INVALID_ARGUMENT',
							`split "${split}" in config "${config}" not found for dataset ${dataset.id}. Available: ${formatSplitSample(known)}.`
						);
					}
				} catch (splitError) {
					if (ctx.signal?.aborted) throw splitError;
				}
				if (notFound) throw notFound;
			}
			if (
				error instanceof PtcError &&
				(error.code === 'NOT_FOUND' || error.code === 'AUTH_REQUIRED' || error.code === 'FORBIDDEN')
			) {
				throw await diagnoseViewerError(dataset.id, error, ctx);
			}
			if (mode === 'filter' && error instanceof PtcError && error.code === 'INVALID_ARGUMENT') {
				throw new PtcError(
					error.code,
					`${error.message} where/orderby require double-quoted column names and single-quoted strings, e.g. "col" = 'val'.`,
					error.retryable
				);
			}
			if (mode === 'rows' && error instanceof PtcError && error.code === 'UPSTREAM_UNAVAILABLE') {
				throw new PtcError(
					error.code,
					`${error.message} Try a smaller limit, or inspect Parquet files with hf_repo_list_files / hf_job_run.`,
					error.retryable
				);
			}
			// The Viewer's filter/search endpoints fail more often than plain row reads.
			if (mode !== 'rows' && error instanceof PtcError && error.retryable)
				throw new PtcError(
					error.code,
					`${error.message} Retry later, or read rows without where/orderby/search and filter them locally.`,
					true
				);
			throw error;
		});
		const rawRows = arr(data.rows).slice(0, input.limit);
		const cols = columns(data.features);
		// Fair share per cell, then a hard aggregate budget across every row and cell of the page.
		const width = Math.min(MAX_COLUMNS, Math.max(1, cols.length));
		const cellLimit = Math.max(
			MIN_CELL_CHARS,
			Math.min(input.maxCellChars, Math.floor(ROWS_CHAR_BUDGET / Math.max(1, rawRows.length * width)))
		);
		let used = 0;
		let consumed = 0;
		let budgetExhausted = false;
		const items: RowItem[] = [];
		for (const [index, raw] of rawRows.entries()) {
			// Stop at a row boundary once the budget is spent; nextCursor resumes from here.
			if (used >= ROWS_CHAR_BUDGET && items.length) {
				budgetExhausted = true;
				break;
			}
			consumed++;
			const v = rec(raw);
			const row = rec(v?.row);
			if (!v || !row) continue;
			const truncated = new Set(arr(v.truncated_cells).filter((c): c is string => typeof c === 'string'));
			const entries = Object.entries(row);
			const bounded: Json = {};
			for (const [key, value] of entries.slice(0, MAX_COLUMNS)) {
				const name = clip(key, 256);
				used += name.length;
				const cell = boundCell(value, Math.min(cellLimit, ROWS_CHAR_BUDGET - used));
				if (cell.truncated) truncated.add(name);
				if (cell.value !== BUDGET_MARKER) used += textLength(cell.value);
				else budgetExhausted = true;
				bounded[name] = cell.value;
			}
			items.push(
				compact({
					rowIdx: num(v.row_idx) ?? offset + index,
					row: bounded,
					truncatedCells: truncated.size ? [...truncated].slice(0, MAX_COLUMNS) : undefined,
					omittedColumns: entries.length > MAX_COLUMNS ? entries.length - MAX_COLUMNS : undefined,
				})
			);
		}
		const total = num(data.num_rows_total);
		const nextOffset = offset + consumed;
		const hasNext =
			consumed > 0 &&
			(consumed < rawRows.length || (total !== undefined ? nextOffset < total : rawRows.length >= input.limit));
		return {
			dataset,
			config,
			split,
			mode,
			columns: cols,
			items,
			returnedCount: items.length,
			offset,
			nextCursor: hasNext ? sealCursor(binding, ctx, String(nextOffset)) : null,
			completeness: compact({
				hasMore: hasNext,
				truncated: budgetExhausted || undefined,
				reason: budgetExhausted ? ('text_budget' as const) : undefined,
				hint: budgetExhausted ? TEXT_BUDGET_HINT : undefined,
				total,
				partial: typeof data.partial === 'boolean' ? data.partial : undefined,
			}),
		};
	},
});

/** Dataset Viewer: structure (+statistics) and rows. */
export const DATASET_TOOLS: readonly PtcTool[] = [structureTool, rowsTool];
