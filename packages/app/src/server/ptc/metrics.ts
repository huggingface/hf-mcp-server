import { PTC_TOOLS, type PtcAccessTier } from '@llmindset/hf-mcp';
import {
	PTC_BOUQUETS,
	PTC_SERIES_BUCKETS,
	PTC_SERIES_BUCKET_MS,
	ptcErrorBucket,
	type PtcBouquet,
	type PtcBouquetMetrics,
	type PtcClientMetrics,
	type PtcMetricsResponse,
	type PtcTimeBucket,
	type PtcTimeBucketCounts,
	type PtcToolBouquetMetrics,
} from '../../shared/ptc-metrics.js';
import { forward } from '../cluster/ipc.js';

const MAX_CLIENTS = 500;

interface ToolCounter {
	calls: number;
	errors: number;
	errorCodes: Record<string, number>;
	totalDurationMs: number;
	maxDurationMs: number;
	lastCalled: string | null;
	byBouquet: Partial<Record<PtcBouquet, PtcToolBouquetMetrics>>;
}

interface Client {
	name?: string;
	version?: string;
}

interface SeriesSlot extends PtcTimeBucketCounts {
	startMs: number;
	byBouquet: Partial<Record<PtcBouquet, PtcTimeBucketCounts>>;
}

function emptySeriesSlot(startMs = 0): SeriesSlot {
	return { startMs, calls: 0, server: 0, caller: 0, tool: 0, byBouquet: {} };
}

function emptyBouquetMetrics(): PtcBouquetMetrics {
	return {
		requests: 0,
		toolCalls: 0,
		toolErrors: 0,
		errorCodes: {},
		access: { anonymous: 0, authenticated: 0, write: 0 },
		lastSeen: null,
	};
}

function normalizeBouquet(bouquet?: string): PtcBouquet {
	return bouquet !== undefined && (PTC_BOUQUETS as readonly string[]).includes(bouquet)
		? (bouquet as PtcBouquet)
		: 'ptc';
}

function emptyState() {
	return {
		startedAt: new Date().toISOString(),
		requests: 0,
		access: { anonymous: 0, authenticated: 0, write: 0 } as Record<PtcAccessTier, number>,
		bouquets: {
			ptc: emptyBouquetMetrics(),
			codemode: emptyBouquetMetrics(),
			openaiptc: emptyBouquetMetrics(),
			bench: emptyBouquetMetrics(),
		} as Record<PtcBouquet, PtcBouquetMetrics>,
		tools: new Map<string, ToolCounter>(),
		clients: new Map<string, PtcClientMetrics>(),
		errorCodes: {} as Record<string, number>,
		series: Array.from({ length: PTC_SERIES_BUCKETS }, () => emptySeriesSlot()),
	};
}

let state = emptyState();

function clientEntry(client: Client, bouquet: PtcBouquet, now: string): PtcClientMetrics {
	const name = (typeof client?.name === 'string' ? client.name.slice(0, 120) : '') || 'unknown';
	const version = typeof client?.version === 'string' ? client.version.slice(0, 60) : '';
	const key = JSON.stringify([bouquet, name, version]);
	let entry = state.clients.get(key);
	if (!entry) {
		if (state.clients.size >= MAX_CLIENTS) {
			// Evict the least recently seen client.
			const oldest = [...state.clients.entries()].sort((a, b) => a[1].lastSeen.localeCompare(b[1].lastSeen))[0];
			if (oldest) state.clients.delete(oldest[0]);
		}
		entry = {
			name,
			version,
			bouquet,
			requests: 0,
			toolCalls: 0,
			toolErrors: 0,
			errorCodes: {},
			anonymousRequests: 0,
			firstSeen: now,
			lastSeen: now,
		};
		state.clients.set(key, entry);
	}
	entry.lastSeen = now;
	return entry;
}

/** One MCP request served with a PTC bouquet (`ptc`, `codemode`, `openaiptc`, or `bench`). */
export const recordPtcRequest = forward(
	'ptc.recordRequest',
	(client: Client, access: PtcAccessTier, bouquet: PtcBouquet = 'ptc'): void => {
		const now = new Date().toISOString();
		const b = normalizeBouquet(bouquet);
		const entry = clientEntry(client, b, now);
		const bMetrics = state.bouquets[b];
		state.requests += 1;
		state.access[access] += 1;
		bMetrics.requests += 1;
		bMetrics.access[access] += 1;
		bMetrics.lastSeen = now;
		entry.requests += 1;
		if (access === 'anonymous') entry.anonymousRequests += 1;
	}
);

function recordSeriesPoint(nowMs: number, bouquet: PtcBouquet, errorCode?: string): void {
	const bucketIndex = Math.floor(nowMs / PTC_SERIES_BUCKET_MS);
	const bucketStart = bucketIndex * PTC_SERIES_BUCKET_MS;
	const slotIdx = bucketIndex % PTC_SERIES_BUCKETS;
	let slot = state.series[slotIdx];
	if (!slot || slot.startMs !== bucketStart) {
		slot = emptySeriesSlot(bucketStart);
		state.series[slotIdx] = slot;
	}
	slot.calls += 1;
	const bSlot = slot.byBouquet[bouquet] ?? (slot.byBouquet[bouquet] = { calls: 0, server: 0, caller: 0, tool: 0 });
	bSlot.calls += 1;
	if (errorCode) {
		const bucket = ptcErrorBucket(errorCode);
		slot[bucket] += 1;
		bSlot[bucket] += 1;
	}
}

/** One PTC tool call. */
export const recordPtcToolCall = forward(
	'ptc.recordToolCall',
	(client: Client, tool: string, durationMs: number, errorCode?: string, bouquet: PtcBouquet = 'ptc'): void => {
		const nowMs = Date.now();
		const now = new Date(nowMs).toISOString();
		const b = normalizeBouquet(bouquet);
		const bMetrics = state.bouquets[b];
		const counter: ToolCounter = state.tools.get(tool) ?? {
			calls: 0,
			errors: 0,
			errorCodes: {},
			totalDurationMs: 0,
			maxDurationMs: 0,
			lastCalled: null,
			byBouquet: {},
		};
		counter.calls += 1;
		counter.totalDurationMs += durationMs;
		counter.maxDurationMs = Math.max(counter.maxDurationMs, durationMs);
		counter.lastCalled = now;
		const toolBouquet = counter.byBouquet[b] ?? (counter.byBouquet[b] = { calls: 0, errors: 0, errorCodes: {} });
		toolBouquet.calls += 1;
		bMetrics.toolCalls += 1;
		bMetrics.lastSeen = now;
		const entry = clientEntry(client, b, now);
		entry.toolCalls += 1;
		if (errorCode) {
			counter.errors += 1;
			counter.errorCodes[errorCode] = (counter.errorCodes[errorCode] ?? 0) + 1;
			toolBouquet.errors += 1;
			toolBouquet.errorCodes[errorCode] = (toolBouquet.errorCodes[errorCode] ?? 0) + 1;
			bMetrics.toolErrors += 1;
			bMetrics.errorCodes[errorCode] = (bMetrics.errorCodes[errorCode] ?? 0) + 1;
			entry.toolErrors += 1;
			entry.errorCodes[errorCode] = (entry.errorCodes[errorCode] ?? 0) + 1;
			state.errorCodes[errorCode] = (state.errorCodes[errorCode] ?? 0) + 1;
		}
		state.tools.set(tool, counter);
		recordSeriesPoint(nowMs, b, errorCode);
	}
);

export function getPtcMetrics(): PtcMetricsResponse {
	const tools = PTC_TOOLS.map((tool) => {
		const counter = state.tools.get(tool.name);
		const byBouquet: Partial<Record<PtcBouquet, PtcToolBouquetMetrics>> = {};
		if (counter) {
			for (const b of PTC_BOUQUETS) {
				const tb = counter.byBouquet[b];
				if (tb) {
					byBouquet[b] = { calls: tb.calls, errors: tb.errors, errorCodes: { ...tb.errorCodes } };
				}
			}
		}
		return {
			name: tool.name,
			family: tool.family,
			calls: counter?.calls ?? 0,
			errors: counter?.errors ?? 0,
			errorCodes: counter ? { ...counter.errorCodes } : {},
			avgDurationMs: counter?.calls ? Math.round(counter.totalDurationMs / counter.calls) : 0,
			maxDurationMs: counter?.maxDurationMs ?? 0,
			lastCalled: counter?.lastCalled ?? null,
			byBouquet,
		};
	});
	const bouquets = Object.fromEntries(
		PTC_BOUQUETS.map((b) => [
			b,
			{
				...state.bouquets[b],
				access: { ...state.bouquets[b].access },
				errorCodes: { ...state.bouquets[b].errorCodes },
			},
		])
	) as Record<PtcBouquet, PtcBouquetMetrics>;
	const latestBucketIndex = Math.floor(Date.now() / PTC_SERIES_BUCKET_MS);
	const firstBucketIndex = latestBucketIndex - PTC_SERIES_BUCKETS + 1;
	const series: PtcTimeBucket[] = [];
	for (let i = 0; i < PTC_SERIES_BUCKETS; i += 1) {
		const idx = firstBucketIndex + i;
		const startMs = idx * PTC_SERIES_BUCKET_MS;
		const slot = state.series[((idx % PTC_SERIES_BUCKETS) + PTC_SERIES_BUCKETS) % PTC_SERIES_BUCKETS];
		if (slot && slot.startMs === startMs && slot.calls > 0) {
			const byBouquet: Partial<Record<PtcBouquet, PtcTimeBucketCounts>> = {};
			for (const b of PTC_BOUQUETS) {
				const tb = slot.byBouquet[b];
				if (tb && tb.calls > 0) byBouquet[b] = { ...tb };
			}
			series.push({
				startMs,
				calls: slot.calls,
				server: slot.server,
				caller: slot.caller,
				tool: slot.tool,
				byBouquet,
			});
		} else {
			series.push({ startMs, calls: 0, server: 0, caller: 0, tool: 0 });
		}
	}
	return {
		startedAt: state.startedAt,
		requests: state.requests,
		toolCalls: tools.reduce((sum, tool) => sum + tool.calls, 0),
		toolErrors: tools.reduce((sum, tool) => sum + tool.errors, 0),
		access: { ...state.access },
		bouquets,
		tools,
		clients: [...state.clients.values()]
			.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen))
			.map((c) => ({ ...c, errorCodes: { ...c.errorCodes } })),
		errorCodes: { ...state.errorCodes },
		series,
	};
}

export function resetPtcMetricsForTests(): void {
	state = emptyState();
}
