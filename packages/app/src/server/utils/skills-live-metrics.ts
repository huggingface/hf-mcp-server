import {
	SKILL_METRIC_METHODS,
	SKILLS_SERIES_BUCKET_MS,
	type SkillCatalogEntrySummary,
	type SkillMetricMethod,
	type SkillMetricsProfile,
	type SkillsClientMetrics,
	type SkillsLiveMetricsSnapshot,
	type SkillsMethodMetrics,
	type SkillsMetricsCounts,
	type SkillsMetricsFilters,
	type SkillsMinuteBucket,
	type SkillsSkillMetrics,
	type SkillsTimeBucket,
} from '../../shared/skills-metrics.js';

import { forward } from '../cluster/ipc.js';

const MINUTE_MS = 60_000;
export const SKILLS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** 24h of 1-minute buckets plus the current partial minute. */
const SKILLS_MAX_BUCKETS = SKILLS_MAX_AGE_MS / MINUTE_MS + 1;
export const SKILLS_MAX_CLIENTS = 500;
export const SKILLS_MAX_SLICES_PER_MINUTE = 1_024;
const SKILLS_MAX_CATALOG_SKILLS = 256;
const CLIENT_LIMIT = 128;
const SKILL_PATH_LIMIT = 256;
const NAME_LIMIT = 128;
const DESCRIPTION_LIMIT = 512;
const URI_LIMIT = 512;
const REQUIREMENT_LIMIT = 16;
const REQUIREMENT_TEXT_LIMIT = 64;
/** Client id used when attribution was folded into an overflow slice. */
const OVERFLOW_CLIENT = -1;
const WINDOWS = { '15m': 15 * MINUTE_MS, '1h': 60 * MINUTE_MS, '24h': SKILLS_MAX_AGE_MS };
const FILTER_KEYS = ['window', 'client', 'method', 'outcome', 'profile'];

/** Reject arrays, duplicate/unknown keys, nested values and overlong input without echoing it. */
export function parseSkillsMetricsFilters(query: Record<string, unknown>): SkillsMetricsFilters | null {
	if (Object.keys(query).some((key) => !FILTER_KEYS.includes(key))) return null;
	for (const value of Object.values(query)) {
		if (typeof value !== 'string' || value.length > CLIENT_LIMIT) return null;
	}
	const window = query.window ?? '1h';
	const client = query.client ?? '';
	const method = query.method ?? 'all';
	const outcome = query.outcome ?? 'all';
	const profile = query.profile ?? 'all';
	if (window !== '15m' && window !== '1h' && window !== '24h') return null;
	if (method !== 'all' && !SKILL_METRIC_METHODS.includes(method as SkillMetricMethod)) return null;
	if (outcome !== 'all' && outcome !== 'success' && outcome !== 'failure') return null;
	if (profile !== 'all' && profile !== 'legacy' && profile !== 'ptc') return null;
	return { window, client: client as string, method: method as SkillMetricMethod | 'all', outcome, profile };
}

/** URI is inspected transiently and is never retained. Decode the path, not query/fragment text. */
export function isSkillDocumentUri(uri: string | undefined): boolean {
	if (!uri) return false;
	try {
		return decodeURIComponent(new URL(uri).pathname).endsWith('/SKILL.md');
	} catch {
		return false;
	}
}

export interface SkillLiveEventInput {
	method: SkillMetricMethod;
	success: boolean;
	skillDocument: boolean;
	clientName?: string;
	clientVersion?: string;
	/** Served Skills profile; defaults to 'legacy'. */
	profile?: SkillMetricsProfile;
	isAuthenticated?: boolean;
	/** Attributed only when present in the catalog allowlist; never retained otherwise. */
	skillPath?: string;
}

/** Coalesced events sharing every dimension within one UTC minute. */
interface Slice {
	clientId: number;
	method: SkillMetricMethod;
	success: boolean;
	document: boolean;
	authenticated: boolean;
	profile: SkillMetricsProfile;
	/** Catalog-verified skill path, or '' when unmatched. */
	skillPath: string;
	count: number;
	firstAt: number;
	lastAt: number;
}

interface MinuteBucket {
	minute: number;
	slices: Map<string, Slice>;
}

interface ClientEntry {
	id: number;
	name: string;
	version: string;
	lastSeenAt: number;
	lastListedAt: number | null;
}

interface ClientAggregate extends SkillsClientMetrics {
	profileSet: Set<SkillMetricsProfile>;
	activatedSkills: Set<string>;
}

interface SkillAggregate extends SkillsSkillMetrics {
	clientIds: Set<number>;
}

function emptySkillsCounts(): SkillsMetricsCounts {
	return {
		requests: 0,
		successes: 0,
		failures: 0,
		skillDocumentReads: 0,
		supportingFileReads: 0,
		activations: 0,
		getRequests: 0,
		getSuccesses: 0,
		listRequests: 0,
		directoryRequests: 0,
		anonymousRequests: 0,
		authenticatedRequests: 0,
		lastSeen: null,
	};
}

function isActivation(slice: Slice): boolean {
	return (
		slice.success && (slice.method === 'skills/get' || (slice.method === 'skills/resource-read' && slice.document))
	);
}

function addSlice(count: SkillsMetricsCounts, slice: Slice): void {
	const n = slice.count;
	count.requests += n;
	if (slice.success) count.successes += n;
	else count.failures += n;
	if (slice.authenticated) count.authenticatedRequests += n;
	else count.anonymousRequests += n;
	switch (slice.method) {
		case 'skills/list':
			count.listRequests += n;
			break;
		case 'skills/get':
			count.getRequests += n;
			if (slice.success) count.getSuccesses += n;
			break;
		case 'skills/directory-read':
			count.directoryRequests += n;
			break;
		case 'skills/resource-read':
			if (slice.success) {
				if (slice.document) count.skillDocumentReads += n;
				else count.supportingFileReads += n;
			}
			break;
	}
	if (isActivation(slice)) count.activations += n;
	count.lastSeen = Math.max(count.lastSeen ?? slice.lastAt, slice.lastAt);
}

function addCounts(target: SkillsMetricsCounts, source: SkillsMetricsCounts): void {
	for (const field of [
		'requests',
		'successes',
		'failures',
		'skillDocumentReads',
		'supportingFileReads',
		'activations',
		'getRequests',
		'getSuccesses',
		'listRequests',
		'directoryRequests',
		'anonymousRequests',
		'authenticatedRequests',
	] as const) {
		target[field] += source[field];
	}
	if (source.lastSeen !== null) target.lastSeen = Math.max(target.lastSeen ?? source.lastSeen, source.lastSeen);
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Explicitly strip control characters from untrusted, self-reported display metadata. */
function boundedText(value: unknown, limit: number): string {
	return (typeof value === 'string' ? value : '').slice(0, limit).replace(CONTROL_CHARS, '');
}

function boundedList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const items = new Set<string>();
	for (const item of value.slice(0, REQUIREMENT_LIMIT)) {
		const text = boundedText(item, REQUIREMENT_TEXT_LIMIT);
		if (text) items.add(text);
	}
	return [...items];
}

function sanitizeCatalogEntry(entry: SkillCatalogEntrySummary): SkillCatalogEntrySummary | null {
	if (typeof entry !== 'object' || entry === null) return null;
	const skillPath: unknown = entry.skillPath;
	// The key must match recorded paths exactly, so reject rather than rewrite unusual values.
	if (typeof skillPath !== 'string' || !skillPath || skillPath.length > SKILL_PATH_LIMIT) return null;
	if (skillPath.replace(CONTROL_CHARS, '') !== skillPath) return null;
	const profiles = Array.isArray(entry.profiles) ? entry.profiles : [];
	const resourceCount = Number(entry.resourceCount);
	return {
		skillPath,
		name: boundedText(entry.name, NAME_LIMIT) || skillPath.slice(0, NAME_LIMIT),
		description: boundedText(entry.description, DESCRIPTION_LIMIT),
		uri: boundedText(entry.uri, URI_LIMIT),
		profiles: (['legacy', 'ptc'] as const).filter((profile) => profiles.includes(profile)),
		requiresCapabilities: boundedList(entry.requiresCapabilities),
		requiresTools: boundedList(entry.requiresTools),
		resourceCount: Number.isFinite(resourceCount) && resourceCount > 0 ? Math.floor(resourceCount) : 0,
	};
}

function sliceKey(
	clientId: number,
	method: SkillMetricMethod,
	success: boolean,
	document: boolean,
	authenticated: boolean,
	profile: SkillMetricsProfile,
	skillPath: string
): string {
	// skillPath is last so any separator characters inside it cannot collide with other fields.
	return `${String(clientId)}|${method}|${success ? 1 : 0}|${document ? 1 : 0}|${authenticated ? 1 : 0}|${profile}|${skillPath}`;
}

function byActivity<T extends SkillsMetricsCounts & { name: string }>(a: T, b: T): number {
	return b.activations - a.activations || b.requests - a.requests || a.name.localeCompare(b.name);
}

/**
 * Process-local rolling 24h ledger of pre-aggregated 1-minute buckets, independent of historical
 * event logging. Events in the same minute that share every dimension increment one counter, so
 * high-volume skills/list polling never evicts rare skill activations.
 */
export class SkillsLiveMetrics {
	/** Keyed by UTC minute start, in (approximately) chronological insertion order. */
	private buckets = new Map<number, MinuteBucket>();
	private clients = new Map<string, ClientEntry>();
	private clientsById = new Map<number, ClientEntry>();
	private nextClientId = 0;
	private catalog = new Map<string, SkillCatalogEntrySummary>();
	private catalogLoadedAt = Number.NEGATIVE_INFINITY;
	/** Recently retired catalog skills kept for lagging cluster workers and historical 24h rows. */
	private retiredCatalog = new Map<string, { entry: SkillCatalogEntrySummary; retiredAt: number }>();
	private readonly startedAt: number;
	private retainedEvents = 0;
	private retainedSlices = 0;
	private capacityEvictions = 0;
	private expiredEvents = 0;
	constructor(private readonly now: () => number = Date.now) {
		this.startedAt = now();
	}

	private rememberRetired(entry: SkillCatalogEntrySummary, at: number): void {
		this.retiredCatalog.delete(entry.skillPath);
		this.retiredCatalog.set(entry.skillPath, { entry, retiredAt: at });
		while (this.retiredCatalog.size > SKILLS_MAX_CATALOG_SKILLS) {
			const oldest = this.retiredCatalog.keys().next().value;
			if (oldest === undefined) break;
			this.retiredCatalog.delete(oldest);
		}
	}

	/**
	 * Update the catalog allowlist. When `loadedAt` is supplied (e.g. from cluster workers
	 * refreshing independently), an older worker snapshot never overwrites a newer active
	 * catalog; its removed skills stay in `retiredCatalog` (`inCatalog: false`) so in-flight
	 * events from lagging workers remain attributable.
	 */
	setCatalogSkills(skills: readonly SkillCatalogEntrySummary[], loadedAt?: number): void {
		if (!Array.isArray(skills)) return;
		const at = this.now();
		const next = new Map<string, SkillCatalogEntrySummary>();
		for (const skill of skills as readonly SkillCatalogEntrySummary[]) {
			if (next.size >= SKILLS_MAX_CATALOG_SKILLS) break;
			const entry = sanitizeCatalogEntry(skill);
			if (entry && !next.has(entry.skillPath)) next.set(entry.skillPath, entry);
		}
		const stamp = typeof loadedAt === 'number' && Number.isFinite(loadedAt) ? loadedAt : undefined;
		if (stamp !== undefined && stamp < this.catalogLoadedAt) {
			for (const entry of next.values()) {
				if (!this.catalog.has(entry.skillPath)) this.rememberRetired(entry, at);
			}
			return;
		}
		for (const [skillPath, previous] of this.catalog) {
			if (!next.has(skillPath)) this.rememberRetired(previous, at);
		}
		for (const skillPath of next.keys()) {
			this.retiredCatalog.delete(skillPath);
		}
		this.catalog = next;
		if (stamp !== undefined) this.catalogLoadedAt = stamp;
	}

	private expire(slice: Slice): void {
		this.expiredEvents += slice.count;
		this.retainedEvents -= slice.count;
		this.retainedSlices--;
	}

	/** Expire slices whose newest event is older than the 24h cutoff (inclusive start). */
	private prune(now: number): void {
		const cutoff = now - SKILLS_MAX_AGE_MS;
		for (const [minute, bucket] of this.buckets) {
			if (minute >= cutoff) break;
			if (minute + MINUTE_MS <= cutoff) {
				for (const slice of bucket.slices.values()) this.expire(slice);
				this.buckets.delete(minute);
				continue;
			}
			for (const [key, slice] of bucket.slices) {
				if (slice.lastAt < cutoff) {
					this.expire(slice);
					bucket.slices.delete(key);
				}
			}
			if (bucket.slices.size === 0) this.buckets.delete(minute);
		}
		for (const [skillPath, retired] of this.retiredCatalog) {
			if (retired.retiredAt < cutoff) this.retiredCatalog.delete(skillPath);
		}
	}

	/** A client's slices are all expired once its newest event is older than the cutoff. */
	private pruneClients(cutoff: number): void {
		for (const [key, entry] of this.clients) {
			if (entry.lastSeenAt < cutoff) {
				this.clients.delete(key);
				this.clientsById.delete(entry.id);
			}
		}
	}

	private resolveClient(name: string, version: string, at: number, listed: boolean): ClientEntry | undefined {
		const key = JSON.stringify([name, version]);
		let entry = this.clients.get(key);
		if (!entry) {
			if (this.clients.size >= SKILLS_MAX_CLIENTS) this.pruneClients(at - SKILLS_MAX_AGE_MS);
			if (this.clients.size >= SKILLS_MAX_CLIENTS) return undefined;
			entry = { id: this.nextClientId++, name, version, lastSeenAt: at, lastListedAt: null };
			this.clients.set(key, entry);
			this.clientsById.set(entry.id, entry);
		}
		entry.lastSeenAt = Math.max(entry.lastSeenAt, at);
		if (listed) entry.lastListedAt = Math.max(entry.lastListedAt ?? at, at);
		return entry;
	}

	record(input: SkillLiveEventInput): void {
		if (!SKILL_METRIC_METHODS.includes(input.method)) return;
		const at = this.now();
		this.prune(at);
		// Explicit allowlist: never spread input, even if the caller supplies extra fields.
		const method = input.method;
		const success = input.success === true;
		const document = method === 'skills/resource-read' && input.skillDocument === true;
		const authenticated = input.isAuthenticated === true;
		const profile: SkillMetricsProfile = input.profile === 'ptc' ? 'ptc' : 'legacy';
		// Security invariant: only catalog-owned path strings are ever retained.
		const knownSkill =
			method !== 'skills/list' && typeof input.skillPath === 'string'
				? (this.catalog.get(input.skillPath) ?? this.retiredCatalog.get(input.skillPath)?.entry)
				: undefined;
		let skillPath = knownSkill?.skillPath ?? '';
		const client = this.resolveClient(
			boundedText(input.clientName, CLIENT_LIMIT),
			boundedText(input.clientVersion, CLIENT_LIMIT),
			at,
			method === 'skills/list'
		);
		let clientId = client?.id ?? OVERFLOW_CLIENT;
		let folded = client === undefined;

		const minute = Math.floor(at / MINUTE_MS) * MINUTE_MS;
		let bucket = this.buckets.get(minute);
		if (!bucket) {
			bucket = { minute, slices: new Map() };
			this.buckets.set(minute, bucket);
		}
		let key = sliceKey(clientId, method, success, document, authenticated, profile, skillPath);
		if (!bucket.slices.has(key) && bucket.slices.size >= SKILLS_MAX_SLICES_PER_MINUTE) {
			// Level 1: drop client attribution, keep skill attribution.
			clientId = OVERFLOW_CLIENT;
			folded = true;
			key = sliceKey(clientId, method, success, document, authenticated, profile, skillPath);
			if (!bucket.slices.has(key) && bucket.slices.size >= SKILLS_MAX_SLICES_PER_MINUTE * 2) {
				// Level 2: also drop skill attribution (at most 64 additional slices per minute).
				skillPath = '';
				key = sliceKey(clientId, method, success, document, authenticated, profile, skillPath);
			}
		}
		if (folded) this.capacityEvictions++;
		const slice = bucket.slices.get(key);
		if (slice) {
			slice.count++;
			slice.firstAt = Math.min(slice.firstAt, at);
			slice.lastAt = Math.max(slice.lastAt, at);
		} else {
			bucket.slices.set(key, {
				clientId,
				method,
				success,
				document,
				authenticated,
				profile,
				skillPath,
				count: 1,
				firstAt: at,
				lastAt: at,
			});
			this.retainedSlices++;
		}
		this.retainedEvents++;
	}

	snapshot(filters: SkillsMetricsFilters): SkillsLiveMetricsSnapshot {
		const now = this.now();
		this.prune(now);
		const cutoff = now - SKILLS_MAX_AGE_MS;
		this.pruneClients(cutoff);
		const windowMs = WINDOWS[filters.window];
		const windowStart = now - windowMs;
		const bucketMs = SKILLS_SERIES_BUCKET_MS[filters.window];
		const availableSince = Math.max(this.startedAt, cutoff);
		const profileFilter = filters.profile ?? 'all';
		const needle = filters.client.toLowerCase();

		// skills/list is what identifies a Skills client, so only clients that have listed
		// (anywhere in the retained ledger, regardless of filters) get a byClient row.
		const clientMatches = new Map<number, { entry: ClientEntry; lister: boolean }>();
		for (const entry of this.clients.values()) {
			if (entry.name.toLowerCase().includes(needle) || entry.version.toLowerCase().includes(needle)) {
				clientMatches.set(entry.id, { entry, lister: entry.lastListedAt !== null && entry.lastListedAt >= cutoff });
			}
		}
		// Overflow slices carry no client metadata, so they only match an empty client filter.
		const overflowMatches = needle === '';

		const totals = emptySkillsCounts();
		let nonListingClientRequests = 0;
		let clientOverflowRequests = 0;
		let unmatchedSkillRequests = 0;
		const clients = new Map<number, ClientAggregate>();
		const skills = new Map<string, SkillAggregate>();
		const methods = new Map<SkillMetricMethod, SkillsMethodMetrics>(
			SKILL_METRIC_METHODS.map((method) => [method, { method, ...emptySkillsCounts() }])
		);
		const minutes = new Map<number, SkillsMinuteBucket>();

		const skillAggregate = (skillPath: string): SkillAggregate => {
			let aggregate = skills.get(skillPath);
			if (!aggregate) {
				const activeEntry = this.catalog.get(skillPath);
				const entry = activeEntry ?? this.retiredCatalog.get(skillPath)?.entry;
				aggregate = {
					skillPath,
					name: entry?.name ?? skillPath.slice(0, NAME_LIMIT),
					description: entry?.description ?? '',
					profiles: entry ? [...entry.profiles] : [],
					requiresCapabilities: entry ? [...entry.requiresCapabilities] : [],
					requiresTools: entry ? [...entry.requiresTools] : [],
					resourceCount: entry?.resourceCount ?? 0,
					inCatalog: activeEntry !== undefined,
					distinctClients: 0,
					lastActivatedAt: null,
					...emptySkillsCounts(),
					clientIds: new Set(),
				};
				skills.set(skillPath, aggregate);
			}
			return aggregate;
		};
		// Every catalog skill visible under the profile filter gets a row, even with zero activity.
		for (const entry of this.catalog.values()) {
			if (profileFilter === 'all' || entry.profiles.length === 0 || entry.profiles.includes(profileFilter)) {
				skillAggregate(entry.skillPath);
			}
		}

		for (const bucket of this.buckets.values()) {
			if (bucket.minute + MINUTE_MS <= windowStart || bucket.minute > now) continue;
			let minuteCounts: SkillsMinuteBucket | undefined;
			for (const slice of bucket.slices.values()) {
				if (slice.lastAt < windowStart || slice.firstAt > now) continue;
				if (filters.method !== 'all' && slice.method !== filters.method) continue;
				if (filters.outcome !== 'all' && slice.success !== (filters.outcome === 'success')) continue;
				if (profileFilter !== 'all' && slice.profile !== profileFilter) continue;
				const client = slice.clientId === OVERFLOW_CLIENT ? undefined : clientMatches.get(slice.clientId);
				if (slice.clientId === OVERFLOW_CLIENT ? !overflowMatches : !client) continue;

				addSlice(totals, slice);
				const method = methods.get(slice.method);
				if (method) addSlice(method, slice);
				if (!minuteCounts) {
					minuteCounts = minutes.get(bucket.minute) ?? { minute: bucket.minute, ...emptySkillsCounts() };
					minutes.set(bucket.minute, minuteCounts);
				}
				addSlice(minuteCounts, slice);

				if (client) {
					let aggregate = clients.get(slice.clientId);
					if (!aggregate) {
						aggregate = {
							name: client.entry.name,
							version: client.entry.version,
							profiles: [],
							distinctSkillsActivated: 0,
							...emptySkillsCounts(),
							profileSet: new Set(),
							activatedSkills: new Set(),
						};
						clients.set(slice.clientId, aggregate);
					}
					addSlice(aggregate, slice);
					aggregate.profileSet.add(slice.profile);
					if (slice.skillPath && isActivation(slice)) aggregate.activatedSkills.add(slice.skillPath);
					if (!client.lister) nonListingClientRequests += slice.count;
				} else {
					clientOverflowRequests += slice.count;
				}

				if (slice.skillPath) {
					const aggregate = skillAggregate(slice.skillPath);
					addSlice(aggregate, slice);
					if (slice.clientId !== OVERFLOW_CLIENT) aggregate.clientIds.add(slice.clientId);
					if (isActivation(slice)) {
						aggregate.lastActivatedAt = Math.max(aggregate.lastActivatedAt ?? slice.lastAt, slice.lastAt);
					}
				} else if (slice.method !== 'skills/list') {
					unmatchedSkillRequests += slice.count;
				}
			}
		}

		const clientRows = (lister: boolean): SkillsClientMetrics[] =>
			[...clients.entries()]
				.filter(([id]) => clientMatches.get(id)?.lister === lister)
				.map(([, { profileSet, activatedSkills, ...row }]) => ({
					...row,
					profiles: (['legacy', 'ptc'] as const).filter((profile) => profileSet.has(profile)),
					distinctSkillsActivated: activatedSkills.size,
				}))
				.sort(byActivity);

		const timeline = [...minutes.values()].sort((a, b) => a.minute - b.minute);
		const series: SkillsTimeBucket[] = [];
		const firstBucket = Math.floor(windowStart / bucketMs) * bucketMs;
		const lastBucket = Math.floor(now / bucketMs) * bucketMs;
		const seriesIndex = new Map<number, SkillsTimeBucket>();
		for (let bucketStart = firstBucket; bucketStart <= lastBucket; bucketStart += bucketMs) {
			const bucket: SkillsTimeBucket = {
				bucketStart,
				bucketEnd: bucketStart + bucketMs,
				uncovered: bucketStart + bucketMs <= availableSince,
				...emptySkillsCounts(),
			};
			series.push(bucket);
			seriesIndex.set(bucketStart, bucket);
		}
		for (const minute of timeline) {
			const bucket = seriesIndex.get(Math.floor(minute.minute / bucketMs) * bucketMs);
			if (bucket) addCounts(bucket, minute);
		}

		return {
			filters: { ...filters, profile: profileFilter },
			generatedAt: now,
			windowStart,
			windowEnd: now,
			totals: { ...totals, requestsPerMinute: totals.requests / (windowMs / MINUTE_MS) },
			byClient: clientRows(true),
			nonListingClients: clientRows(false),
			nonListingClientRequests,
			clientOverflowRequests,
			bySkill: [...skills.values()]
				.map(({ clientIds, ...row }) => ({ ...row, distinctClients: clientIds.size }))
				.sort(byActivity),
			unmatchedSkillRequests,
			byMethod: [...methods.values()],
			timeline,
			bucketMs,
			series,
			retention: {
				maxAgeMs: SKILLS_MAX_AGE_MS,
				maxBuckets: SKILLS_MAX_BUCKETS,
				maxClients: SKILLS_MAX_CLIENTS,
				maxSlicesPerMinute: SKILLS_MAX_SLICES_PER_MINUTE,
				retainedEvents: this.retainedEvents,
				retainedBuckets: this.buckets.size,
				retainedSlices: this.retainedSlices,
				trackedClients: this.clients.size,
				capacityEvictions: this.capacityEvictions,
				expiredEvents: this.expiredEvents,
				availableSince,
				truncated: windowStart < availableSince,
			},
		};
	}
}

export const skillsLiveMetrics = new SkillsLiveMetrics();
const recordSkillsLiveEventLocal = SkillsLiveMetrics.prototype.record.bind(skillsLiveMetrics);
skillsLiveMetrics.record = forward('skillsLiveMetrics.record', recordSkillsLiveEventLocal);
const setCatalogSkillsLocal = SkillsLiveMetrics.prototype.setCatalogSkills.bind(skillsLiveMetrics);
skillsLiveMetrics.setCatalogSkills = forward('skillsLiveMetrics.setCatalogSkills', setCatalogSkillsLocal);
