import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColumnDef } from '@tanstack/react-table';
import type {
	SkillsClientMetrics,
	SkillsMetricsCounts,
	SkillsMetricsResponse,
	SkillsSkillMetrics,
	SkillsTimeBucket,
} from '../../src/shared/skills-metrics.js';
import {
	DEFAULT_SKILLS_FILTERS,
	hasActiveSkillsFilters,
	skillsMetricsFetcher,
	skillsMetricsUrl,
} from '../../src/web/lib/skills-metrics.js';

const { swr } = vi.hoisted(() => ({ swr: vi.fn() }));
vi.mock('swr', () => ({ default: swr }));
// The web bundle resolves `@/components/*` (used by DataTable) but Vitest does not, so render rows with a minimal table.
vi.mock('../../src/web/components/data-table-utils', () => ({ createSortableHeader: (title: string) => () => title }));
vi.mock('../../src/web/components/data-table', async () => {
	const { flexRender, getCoreRowModel, useReactTable } = await import('@tanstack/react-table');
	return {
		DataTable: ({
			columns,
			data,
			searchPlaceholder,
		}: {
			columns: ColumnDef<unknown>[];
			data: unknown[];
			searchPlaceholder?: string;
		}) => {
			const table = useReactTable({ columns, data, getCoreRowModel: getCoreRowModel() });
			return React.createElement(
				'table',
				{ 'data-search': searchPlaceholder },
				React.createElement(
					'tbody',
					null,
					table.getRowModel().rows.map((row) =>
						React.createElement(
							'tr',
							{ key: row.id, 'data-row': 'true' },
							row
								.getVisibleCells()
								.map((cell) =>
									React.createElement('td', { key: cell.id }, flexRender(cell.column.columnDef.cell, cell.getContext()))
								)
						)
					)
				)
			);
		},
	};
});
import { Tabs, TabsContent } from '../../src/web/components/ui/tabs.js';
import { SkillsMetricsCard, SkillsMetricsSnapshot } from '../../src/web/components/SkillsMetricsCard.js';

const counts: SkillsMetricsCounts = {
	requests: 5,
	successes: 3,
	failures: 2,
	skillDocumentReads: 2,
	supportingFileReads: 1,
	activations: 3,
	getRequests: 2,
	getSuccesses: 1,
	listRequests: 1,
	directoryRequests: 1,
	anonymousRequests: 4,
	authenticatedRequests: 1,
	lastSeen: 60_000,
};
const zero: SkillsMetricsCounts = {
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

function skillRow(skillPath: string, overrides: Partial<SkillsSkillMetrics> = {}): SkillsSkillMetrics {
	return {
		...counts,
		skillPath,
		name: skillPath,
		description: '',
		profiles: ['legacy', 'ptc'],
		requiresCapabilities: [],
		requiresTools: [],
		resourceCount: 2,
		distinctClients: 1,
		lastActivatedAt: 60_000,
		...overrides,
	};
}

function clientRow(name: string, overrides: Partial<SkillsClientMetrics> = {}): SkillsClientMetrics {
	return { ...counts, name, version: 'v1', profiles: ['legacy'], distinctSkillsActivated: 1, ...overrides };
}

function bucket(bucketStart: number, overrides: Partial<SkillsTimeBucket> = {}): SkillsTimeBucket {
	return { ...zero, bucketStart, bucketEnd: bucketStart + 60_000, uncovered: false, ...overrides };
}

function fixture(): SkillsMetricsResponse {
	return {
		transport: 'streamableHttpJson',
		supported: true,
		unsupportedReason: null,
		snapshot: {
			state: 'ready',
			loadedAt: 0,
			lastAttemptAt: 60_000,
			lastFailureAt: null,
			nextRefreshAt: 120_000,
			refreshing: false,
			skillCount: 4,
			resourceCount: 12,
			remainingTtlMs: 1000,
			servingPreviousSnapshot: false,
			refreshFailures: 0,
			sizeVerification: 'verified',
			warning: null,
		},
		live: {
			filters: { ...DEFAULT_SKILLS_FILTERS },
			generatedAt: 120_000,
			windowStart: 0,
			windowEnd: 120_000,
			totals: { ...counts, requestsPerMinute: 5 / 60 },
			byClient: [clientRow('<script>client</script>')],
			nonListingClients: [],
			nonListingClientRequests: 0,
			clientOverflowRequests: 0,
			bySkill: [
				skillRow('hf-cli', { requiresCapabilities: ['write'] }),
				skillRow('jobs', { ...zero, profiles: ['ptc'], distinctClients: 0, lastActivatedAt: null }),
			],
			unmatchedSkillRequests: 0,
			byMethod: [{ ...counts, method: 'skills/get' }],
			timeline: [{ ...counts, minute: 60_000 }],
			bucketMs: 60_000,
			series: [bucket(0, { uncovered: true }), bucket(60_000, { ...counts, skillDocumentReads: 2 }), bucket(120_000)],
			retention: {
				maxAgeMs: 86_400_000,
				maxBuckets: 1441,
				maxClients: 500,
				maxSlicesPerMinute: 1024,
				retainedEvents: 5,
				retainedBuckets: 1,
				retainedSlices: 3,
				trackedClients: 1,
				capacityEvictions: 2,
				expiredEvents: 3,
				availableSince: 30_000,
				truncated: true,
			},
		},
	};
}

function render(metrics: SkillsMetricsResponse): string {
	return renderToStaticMarkup(React.createElement(SkillsMetricsSnapshot, { metrics }));
}

beforeEach(() => {
	swr.mockReset();
	swr.mockReturnValue({ data: undefined, error: undefined, mutate: vi.fn() });
});
afterEach(() => vi.unstubAllGlobals());

describe('Skills metrics API', () => {
	it('sends exactly the server query keys and preserves substring input safely', () => {
		const url = skillsMetricsUrl({
			window: '24h',
			client: 'Agent & V1/β',
			method: 'skills/resource-read',
			outcome: 'failure',
		});
		expect(Object.fromEntries(new URL(url, 'http://localhost').searchParams)).toEqual({
			window: '24h',
			client: 'Agent & V1/β',
			method: 'skills/resource-read',
			outcome: 'failure',
		});
		expect(skillsMetricsUrl(DEFAULT_SKILLS_FILTERS)).toBe(
			'/api/skills-metrics?window=1h&client=&method=all&outcome=all'
		);
		expect(skillsMetricsUrl({ ...DEFAULT_SKILLS_FILTERS, profile: 'ptc' })).toBe(
			'/api/skills-metrics?window=1h&client=&method=all&outcome=all&profile=ptc'
		);
	});
	it('bounds client input to the server limit', () => {
		const url = skillsMetricsUrl({ ...DEFAULT_SKILLS_FILTERS, client: 'x'.repeat(129) });
		expect(new URL(url, 'http://localhost').searchParams.get('client')).toHaveLength(128);
	});
	it('detects non-default filters', () => {
		expect(hasActiveSkillsFilters(DEFAULT_SKILLS_FILTERS)).toBe(false);
		expect(hasActiveSkillsFilters({ ...DEFAULT_SKILLS_FILTERS, profile: undefined })).toBe(false);
		expect(hasActiveSkillsFilters({ ...DEFAULT_SKILLS_FILTERS, profile: 'legacy' })).toBe(true);
		expect(hasActiveSkillsFilters({ ...DEFAULT_SKILLS_FILTERS, client: 'x' })).toBe(true);
	});
	it('fetches the typed response and rejects HTTP failures', async () => {
		const data = fixture();
		const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => data });
		vi.stubGlobal('fetch', fetch);
		await expect(skillsMetricsFetcher('/api/skills-metrics')).resolves.toEqual(data);
		expect(fetch).toHaveBeenCalledWith('/api/skills-metrics');
		fetch.mockResolvedValue({ ok: false, status: 400 });
		await expect(skillsMetricsFetcher('/api/skills-metrics')).rejects.toThrow('400');
		fetch.mockRejectedValue(new Error('offline'));
		await expect(skillsMetricsFetcher('/api/skills-metrics')).rejects.toThrow('offline');
	});
});

describe('Skills dashboard', () => {
	it('mounts the poller only inside the active Radix tab', () => {
		const renderTab = (active: string) =>
			renderToStaticMarkup(
				React.createElement(
					Tabs,
					{ value: active },
					React.createElement(TabsContent, { value: 'skills' }, React.createElement(SkillsMetricsCard))
				)
			);
		expect(renderTab('metrics')).not.toContain('Loading Skills metrics');
		expect(swr).not.toHaveBeenCalled();
		expect(renderTab('skills')).toContain('Loading Skills metrics');
		expect(swr).toHaveBeenCalledTimes(1);
	});

	it('renders loading, filters and five-second SWR configuration without previous-filter data', () => {
		const html = renderToStaticMarkup(React.createElement(SkillsMetricsCard));
		expect(html).toContain('Loading Skills metrics');
		for (const text of [
			'>15m<',
			'>1h<',
			'>24h<',
			'>All<',
			'>legacy<',
			'>ptc<',
			'maxLength="128"',
			'Client name or version',
			'value="skills/directory-read"',
			'value="failure"',
			'self-reported',
			'not historical analytics',
			'does not prove a skill was used, executed, or fully installed',
		]) {
			expect(html).toContain(text);
		}
		expect(html).not.toContain('Clear filters');
		expect(swr).toHaveBeenCalledWith(
			skillsMetricsUrl(DEFAULT_SKILLS_FILTERS),
			skillsMetricsFetcher,
			expect.objectContaining({ refreshInterval: 5000, keepPreviousData: false })
		);
	});

	it('shows errors and retry, including stale-response warnings', () => {
		swr.mockReturnValue({ error: new Error('offline'), mutate: vi.fn() });
		let html = renderToStaticMarkup(React.createElement(SkillsMetricsCard));
		expect(html).toContain('role="alert"');
		expect(html).toContain('Retry');
		expect(html).not.toContain('Loading Skills metrics');
		swr.mockReturnValue({ data: fixture(), error: new Error('offline'), mutate: vi.fn() });
		html = renderToStaticMarkup(React.createElement(SkillsMetricsCard));
		expect(html).toContain('last successful response; it may be stale');
		expect(html).toContain('Catalog health');
		expect(html).toContain('Skill activations');
	});

	it('shows headline tiles, health, retention and escaped client metadata', () => {
		const html = render(fixture());
		for (const text of [
			'Skill activations',
			'SKILL.md reads 2 · skills/get 1 · supporting files 1',
			'Discovery (skills/list)',
			'0.08 req/min avg (not instantaneous)',
			'Catalog coverage',
			'1/2',
			'Catalog ready · 4 skills · 12 resources',
			'Clients &amp; outcomes',
			'skills/list clients',
			'successes 3',
			'failures 2',
			'ready',
			'Snapshot skills',
			'Snapshot resources',
			'Last loaded',
			'Last attempt',
			'Next refresh / retry eligible',
			'Consecutive refresh failures',
			'demand-driven',
			'Truncated coverage',
			'capacity evictions: 2',
			'expired events: 3',
			'Methods',
			'Clients',
			'edge buckets may be partial',
		]) {
			expect(html).toContain(text);
		}
		expect(html).toContain('&lt;script&gt;client&lt;/script&gt;');
		expect(html).not.toContain('<script>');
	});

	it('renders the dual-track series with uncovered buckets, independent scales and UTC ticks', () => {
		const metrics = fixture();
		if (!metrics.live) throw new Error('Missing fixture');
		metrics.live.series[2] = bucket(120_000, { listRequests: 300 });
		let html = render(metrics);
		expect(html).toContain('Activity over time');
		expect(html).toContain('Activations &amp; file reads');
		expect(html).toContain('Discovery — skills/list');
		expect(html).toContain('1m buckets, UTC');
		expect((html.match(/class="fill-muted"/g) ?? []).length).toBe(2); // uncovered bucket shaded on both tracks
		expect(html).toContain('no data before 00:01');
		expect(html).toContain('Activations &amp; file reads · max 6'); // 2 SKILL.md + 1 get + 1 supporting + 2 failures
		expect(html).toContain('Discovery — skills/list · max 300'); // discovery scale is independent
		expect(html).toContain('00:01–00:02 UTC');
		expect(html).toContain('>now<');
		expect(html).toContain('Last 1h: 3 activations');
		expect(html).toContain('Hover for 1m bucket detail');
		metrics.live.retention.truncated = false;
		metrics.live.bucketMs = 15 * 60_000;
		html = render(metrics);
		expect(html).toContain('15m buckets, UTC');
		expect(html).not.toContain('Truncated coverage');
	});

	it('lists per-skill activations with unactivated catalog skills and capability badges', () => {
		const metrics = fixture();
		let html = render(metrics);
		expect(html).toContain('Filter skills...');
		expect(html).toContain('hf-cli');
		expect(html).toContain('write');
		expect(html).toContain('1 not activated');
		expect(html).toContain('1/2 skills activated in this window');
		// Zero-activity skills are hidden from the table until "Show in table" is chosen.
		const skillTable = html.split('data-search="Filter skills..."')[1]?.split('</table>')[0] ?? '';
		expect((skillTable.match(/data-row="true"/g) ?? []).length).toBe(1);
		expect(skillTable).toContain('>hf-cli<');
		expect(skillTable).not.toContain('>jobs<');
		if (!metrics.live) throw new Error('Missing fixture');
		metrics.live.unmatchedSkillRequests = 4;
		html = render(metrics);
		expect(html).toContain('4 requests not attributable to a catalog skill');
		metrics.live.bySkill = [];
		html = render(metrics);
		expect(html).toContain('loads on first demand');
		expect(html).toContain('Catalog coverage');
	});

	it('bounds the client table to 100 rows ordered by activations without mutating the response', () => {
		const metrics = fixture();
		if (!metrics.live) throw new Error('Missing fixture');
		metrics.live.byClient = Array.from({ length: 105 }, (_, i) =>
			clientRow(`client-${String(i)}`, { activations: i % 2 ? i : 0, requests: 1000 - i })
		);
		const html = render(metrics);
		expect(html).toContain('Filter clients...');
		expect(html).toContain('Skills clients (105)');
		expect(html).toContain('Non-listing readers (0)');
		const clientTable = html.split('data-search="Filter clients..."')[1] ?? '';
		expect((clientTable.match(/data-row="true"/g) ?? []).length).toBe(100);
		// Activating clients sort first; inactive pollers follow by requests, and the quietest are cut.
		const names = [...clientTable.matchAll(/>client-(\d+)</g)].map((match) => Number(match[1]));
		expect(names).toHaveLength(100);
		expect(names.slice(0, 3)).toEqual([103, 101, 99]);
		expect(names[52]).toBe(0);
		expect(names).not.toContain(104);
		expect(names).not.toContain(96);
		expect(names).toContain(94);
		expect(metrics.live.byClient[0]?.name).toBe('client-0');
	});

	it('describes clients as skills/list callers and reports excluded requests only when present', () => {
		const metrics = fixture();
		if (!metrics.live) throw new Error('Missing fixture');
		let html = render(metrics);
		expect(html).toContain('Clients that have called skills/list');
		expect(html).not.toContain('never listed');
		metrics.live.nonListingClientRequests = 7;
		metrics.live.nonListingClients = [clientRow('V360', { requests: 7 })];
		html = render(metrics);
		expect(html).toContain('7 matching requests from clients that never listed are excluded.');
		expect(html).toContain('Non-listing readers (1)');
		expect(html).toContain('7 non-listing');
	});

	it.each(['not-loaded', 'loading', 'stale', 'degraded', 'unavailable'] as const)(
		'renders %s health without inferring enablement',
		(state) => {
			const metrics = fixture();
			metrics.snapshot = {
				...metrics.snapshot,
				state,
				loadedAt: null,
				refreshFailures: 2,
				servingPreviousSnapshot: true,
				warning: state === 'degraded' ? 'Serving previous snapshot after refresh failure.' : null,
			};
			const html = render(metrics);
			expect(html).toContain(state);
			expect(html).toContain(`Catalog ${state}`);
			expect(html).toContain('Never / unavailable');
			expect(html).toContain('bucket files alone do not establish that Skills are enabled');
			if (state === 'degraded') expect(html).toContain('Serving previous snapshot after refresh failure.');
		}
	);

	it('renders per-worker catalog state in cluster mode', () => {
		const metrics = fixture();
		metrics.workerSnapshots = [{ workerId: 3, pid: 42, stale: true, snapshot: metrics.snapshot }];
		const html = render(metrics);
		expect(html).toContain('Per-worker catalog state');
		expect(html).toContain('w3');
		expect(html).toContain('stale heartbeat');
		expect(html).toContain('Cluster-aggregated catalog health');
	});

	it('excludes retired skills from active catalog coverage and hides failed-only unactivated rows by default', () => {
		const metrics = fixture();
		if (!metrics.live) throw new Error('Missing fixture');
		metrics.snapshot.skillCount = 1;
		metrics.live.bySkill = [
			skillRow('current-idle', { ...zero, requests: 2, failures: 2, activations: 0, inCatalog: true }),
			skillRow('retired-used', { ...counts, activations: 4, inCatalog: false }),
		];
		const html = render(metrics);
		// Active catalog coverage is 0/1 (current-idle), not 1/2, and reports 1 retired skill.
		expect(html).toContain('0/1');
		expect(html).toContain('1 retired');
		expect(html).toContain('retired-used');
		expect(html).toContain('retired');
		// current-idle has requests=2 (failures) and activations=0, so it is hidden by default and counted as "1 not activated".
		expect(html).toContain('1 not activated');
		expect(html).not.toContain('current-idle');

		// Profile filter narrowing 2 snapshot skills down to 1 PTC skill shows 1/1 without a false cap warning,
		// and narrowing down to 0 matching skills on a loaded catalog shows 0/0 rather than unfiltered snapshot.skillCount.
		metrics.snapshot.skillCount = 2;
		metrics.live.filters.profile = 'ptc';
		metrics.live.bySkill = [skillRow('ptc-only', { ...counts, activations: 1, inCatalog: true, profiles: ['ptc'] })];
		const ptcHtml = render(metrics);
		expect(ptcHtml).toContain('1/1');
		expect(ptcHtml).not.toContain('tracking up to');
		metrics.live.bySkill = [];
		expect(render(metrics)).toContain('0/0');
	});

	it('handles unsupported stdio without reporting zero usage', () => {
		const metrics = {
			...fixture(),
			transport: 'stdio' as const,
			supported: false,
			unsupportedReason: 'HTTP only.',
			live: null,
		};
		const html = render(metrics);
		expect(html).toContain('unsupported on stdio');
		expect(html).toContain('HTTP only.');
		expect(html).toContain('do not mean zero activity');
		expect(html).toContain('Catalog health');
		expect(html).not.toContain('Skill activations');
		expect(html).not.toContain('req/min');
	});

	it('distinguishes empty filtered results from missing live data', () => {
		const metrics = fixture();
		if (!metrics.live) throw new Error('Missing fixture');
		metrics.live.totals = { ...zero, requestsPerMinute: 0 };
		metrics.live.byClient = [];
		metrics.live.timeline = [];
		metrics.live.series = [bucket(0), bucket(60_000)];
		metrics.live.retention.truncated = false;
		let html = render(metrics);
		expect(html).toContain('No events match these filters in the available live window.');
		expect(html).not.toContain('Truncated coverage');
		metrics.live = null;
		html = render(metrics);
		expect(html).toContain('Live Skills metrics are unavailable');
		expect(html).not.toContain('No events match');
	});
});
