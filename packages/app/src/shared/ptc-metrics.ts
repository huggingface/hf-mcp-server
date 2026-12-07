/** Served PTC bouquet names (`?bouquet=ptc` and its aliases). */
export const PTC_BOUQUETS = ['ptc', 'codemode', 'openaiptc', 'bench'] as const;
export type PtcBouquet = (typeof PTC_BOUQUETS)[number];

export type PtcErrorBucket = 'server' | 'caller' | 'tool';

const CALLER_ERROR_CODES = new Set([
	'INVALID_ARGUMENT',
	'INVALID_CURSOR',
	'NOT_FOUND',
	'AUTH_REQUIRED',
	'FORBIDDEN',
	'CONFLICT',
	'UNSUPPORTED',
	'CANCELLED',
]);

export function ptcErrorBucket(code: string): PtcErrorBucket {
	if (code === 'TOOL_ERROR') return 'tool';
	if (CALLER_ERROR_CODES.has(code)) return 'caller';
	return 'server';
}

export function bucketCounts(codes: Record<string, number>): Record<PtcErrorBucket, number> {
	const counts: Record<PtcErrorBucket, number> = { server: 0, caller: 0, tool: 0 };
	for (const [code, count] of Object.entries(codes)) {
		counts[ptcErrorBucket(code)] += count;
	}
	return counts;
}

export const PTC_SERIES_BUCKET_MS = 5 * 60 * 1000;
export const PTC_SERIES_BUCKETS = 288; // 24 hours at 5-minute resolution

export interface PtcTimeBucketCounts {
	calls: number;
	server: number;
	caller: number;
	tool: number;
}

export interface PtcTimeBucket extends PtcTimeBucketCounts {
	startMs: number;
	byBouquet?: Partial<Record<PtcBouquet, PtcTimeBucketCounts>>;
}

export interface PtcToolBouquetMetrics {
	calls: number;
	errors: number;
	errorCodes: Record<string, number>;
}

/** Process-local (or cluster-aggregated) PTC bouquet usage, served at /api/ptc-metrics. */
export interface PtcToolMetrics {
	name: string;
	family: string;
	calls: number;
	errors: number;
	errorCodes: Record<string, number>;
	avgDurationMs: number;
	maxDurationMs: number;
	lastCalled: string | null;
	byBouquet: Partial<Record<PtcBouquet, PtcToolBouquetMetrics>>;
}

export interface PtcBouquetMetrics {
	requests: number;
	toolCalls: number;
	toolErrors: number;
	errorCodes: Record<string, number>;
	access: { anonymous: number; authenticated: number; write: number };
	lastSeen: string | null;
}

export interface PtcClientMetrics {
	name: string;
	version: string;
	bouquet: PtcBouquet;
	/** MCP requests served with the PTC bouquet (tools/list, tools/call, ...). */
	requests: number;
	toolCalls: number;
	toolErrors: number;
	errorCodes: Record<string, number>;
	anonymousRequests: number;
	firstSeen: string;
	lastSeen: string;
}

export interface PtcMetricsResponse {
	startedAt: string;
	requests: number;
	toolCalls: number;
	toolErrors: number;
	/** Requests by the access level that decided the listed tools. */
	access: { anonymous: number; authenticated: number; write: number };
	/** Usage split by served bouquet alias (ptc, codemode, openaiptc, bench). */
	bouquets: Record<PtcBouquet, PtcBouquetMetrics>;
	tools: PtcToolMetrics[];
	clients: PtcClientMetrics[];
	errorCodes: Record<string, number>;
	/** Rolling 24h time series at 5-minute resolution (288 buckets, oldest to newest). */
	series: PtcTimeBucket[];
}
