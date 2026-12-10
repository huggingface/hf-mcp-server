import type { SkillCatalogStatus } from './skill-catalog-status.js';
import type { TransportType } from './constants.js';

export const SKILL_METRIC_METHODS = [
	'skills/list',
	'skills/get',
	'skills/resource-read',
	'skills/directory-read',
] as const;
export type SkillMetricMethod = (typeof SKILL_METRIC_METHODS)[number];
export type SkillMetricsProfile = 'legacy' | 'ptc';
export type SkillMetricsProfileFilter = 'all' | SkillMetricsProfile;
export type SkillsMetricsWindow = '15m' | '1h' | '24h';

/** Series resolution per window: 1m buckets for 15m/1h, 15m buckets (~96 bars) for 24h. */
export const SKILLS_SERIES_BUCKET_MS: Record<SkillsMetricsWindow, number> = {
	'15m': 60_000,
	'1h': 60_000,
	'24h': 15 * 60_000,
};

export interface SkillsMetricsFilters {
	window: SkillsMetricsWindow;
	/** Case-insensitive substring of either self-reported client field; at most 128 characters. */
	client: string;
	method: SkillMetricMethod | 'all';
	outcome: 'success' | 'failure' | 'all';
	/** Served Skills profile; omitted means 'all'. */
	profile?: SkillMetricsProfileFilter;
}

/** Sanitized, bounded catalog metadata used to allowlist per-skill attribution. */
export interface SkillCatalogEntrySummary {
	skillPath: string;
	name: string;
	description: string;
	uri: string;
	profiles: SkillMetricsProfile[];
	requiresCapabilities: string[];
	requiresTools: string[];
	resourceCount: number;
}

export interface SkillsMetricsCounts {
	requests: number;
	successes: number;
	failures: number;
	/** Successful resources/read of SKILL.md; skills/get returns metadata, not file content. */
	skillDocumentReads: number;
	/** Successful resources/read of any other skill file (e.g. references/). */
	supportingFileReads: number;
	/** Successful activations: skillDocumentReads + getSuccesses. */
	activations: number;
	/** skills/get requests, all outcomes. */
	getRequests: number;
	/** Successful skills/get requests only. */
	getSuccesses: number;
	listRequests: number;
	directoryRequests: number;
	anonymousRequests: number;
	authenticatedRequests: number;
	lastSeen: number | null;
}

export interface SkillsSkillMetrics extends SkillsMetricsCounts {
	skillPath: string;
	name: string;
	description: string;
	profiles: SkillMetricsProfile[];
	requiresCapabilities: string[];
	requiresTools: string[];
	resourceCount: number;
	/** True when present in the latest loaded catalog snapshot; false when retained from a prior snapshot. */
	inCatalog?: boolean;
	/** Distinct registered clients (excluding attribution overflow) that touched this skill. */
	distinctClients: number;
	lastActivatedAt: number | null;
}

export interface SkillsClientMetrics extends SkillsMetricsCounts {
	name: string;
	version: string;
	profiles: SkillMetricsProfile[];
	distinctSkillsActivated: number;
}

export interface SkillsMethodMetrics extends SkillsMetricsCounts {
	method: SkillMetricMethod;
}

/** Sparse active UTC minute bucket. */
export interface SkillsMinuteBucket extends SkillsMetricsCounts {
	minute: number;
}

/** Contiguous, window-aligned series bucket; [bucketStart, bucketEnd). */
export interface SkillsTimeBucket extends SkillsMetricsCounts {
	bucketStart: number;
	bucketEnd: number;
	/** True when this bucket ended before retention.availableSince (process was not yet running / outside retention). */
	uncovered: boolean;
}

interface SkillsRetention {
	maxAgeMs: number;
	/** Maximum retained 1-minute buckets (24h + the current partial minute). */
	maxBuckets: number;
	maxClients: number;
	maxSlicesPerMinute: number;
	/** Events currently retained across all minute buckets, before filters. */
	retainedEvents: number;
	retainedBuckets: number;
	retainedSlices: number;
	trackedClients: number;
	/**
	 * Process lifetime count of events whose client (or skill) attribution was folded into an
	 * overflow slice because a bound was reached. Totals, methods and time series stay exact.
	 */
	capacityEvictions: number;
	/** Process lifetime count of events aged out of the 24h ledger. */
	expiredEvents: number;
	/** Earliest timestamp from which coverage is complete; not the oldest matching event. */
	availableSince: number;
	/** Requested window includes time before complete coverage (including process startup). */
	truncated: boolean;
}

export interface SkillsLiveMetricsSnapshot {
	filters: SkillsMetricsFilters;
	generatedAt: number;
	/**
	 * Inclusive window start in Unix milliseconds. Events are coalesced per UTC minute (included when
	 * slice.lastAt >= windowStart), so a slice straddling windowStart includes its full minute count.
	 */
	windowStart: number;
	windowEnd: number;
	totals: SkillsMetricsCounts & {
		/** requests / full requested window minutes, NOT observed coverage. */
		requestsPerMinute: number;
	};
	/**
	 * Clients that have made a skills/list request anywhere in the retained ledger (the
	 * identifying feature of a Skills client), independent of the filters. Counts follow the
	 * selected filters. Client metadata is self-reported, bounded to 128 characters per field,
	 * not an identity. Sorted by activations, then requests.
	 */
	byClient: SkillsClientMetrics[];
	/** Clients with matching requests that have never called skills/list in the retained ledger. */
	nonListingClients: SkillsClientMetrics[];
	/** Selected requests from clients that have not called skills/list, so excluded from byClient. */
	nonListingClientRequests: number;
	/** Selected requests folded into the client overflow bucket (client registry was full). */
	clientOverflowRequests: number;
	/**
	 * Every catalog skill allowed by the profile filter (including zero-activity skills), plus any
	 * retained skill no longer in the catalog. sum(bySkill.requests) + unmatchedSkillRequests +
	 * totals.listRequests === totals.requests.
	 */
	bySkill: SkillsSkillMetrics[];
	/** Selected non-list requests not attributable to a catalog skill. */
	unmatchedSkillRequests: number;
	byMethod: SkillsMethodMetrics[];
	/** Sparse UTC minute buckets; absent minutes have zero events. Edge buckets may be partial. */
	timeline: SkillsMinuteBucket[];
	/** Width of each series bucket in milliseconds. */
	bucketMs: number;
	/** Contiguous window-aligned buckets; sum(series[field]) === totals[field]. */
	series: SkillsTimeBucket[];
	retention: SkillsRetention;
}
export interface SkillWorkerCatalogSummary {
	workerId: number;
	pid: number;
	stale: boolean;
	snapshot: SkillCatalogStatus;
}

export interface SkillsMetricsResponse {
	transport: TransportType;
	supported: boolean;
	unsupportedReason: string | null;
	snapshot: SkillCatalogStatus;
	/** Null on unsupported transports; never implies zero Skills usage there. */
	live: SkillsLiveMetricsSnapshot | null;
	/** Populated in cluster mode so operators can inspect each worker's catalog state. */
	workerSnapshots?: SkillWorkerCatalogSummary[];
}
