import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColumnDef } from '@tanstack/react-table';
import { PTC_SERIES_BUCKET_MS, PTC_SERIES_BUCKETS } from '../../src/shared/ptc-metrics.js';
import type {
	PtcBouquetMetrics,
	PtcMetricsResponse,
	PtcTimeBucket,
	PtcToolMetrics,
} from '../../src/shared/ptc-metrics.js';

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
			facetFilter,
		}: {
			columns: ColumnDef<unknown>[];
			data: unknown[];
			facetFilter?: { label: string };
		}) => {
			const table = useReactTable({ columns, data, getCoreRowModel: getCoreRowModel() });
			return React.createElement(
				'table',
				{ 'data-facet': facetFilter?.label },
				React.createElement(
					'tbody',
					null,
					table.getRowModel().rows.map((row) =>
						React.createElement(
							'tr',
							{ key: row.id },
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
import { PtcMetricsCard, PtcSeriesChart } from '../../src/web/components/PtcMetricsCard.js';

const now = new Date().toISOString();

function bouquet(overrides: Partial<PtcBouquetMetrics> = {}): PtcBouquetMetrics {
	return {
		requests: 0,
		toolCalls: 0,
		toolErrors: 0,
		errorCodes: {},
		access: { anonymous: 0, authenticated: 0, write: 0 },
		lastSeen: null,
		...overrides,
	};
}

function tool(overrides: Partial<PtcToolMetrics>): PtcToolMetrics {
	return {
		name: 'tool',
		family: 'hub',
		calls: 0,
		errors: 0,
		errorCodes: {},
		avgDurationMs: 0,
		maxDurationMs: 0,
		lastCalled: null,
		byBouquet: {},
		...overrides,
	};
}

/** 288 empty 5m buckets ending now, with `populated` keyed by buckets-ago (0 = current bucket). */
function series(populated: Record<number, PtcTimeBucket['byBouquet']> = {}): PtcTimeBucket[] {
	const latest = Math.floor(Date.now() / PTC_SERIES_BUCKET_MS);
	return Array.from({ length: PTC_SERIES_BUCKETS }, (_, i) => {
		const ago = PTC_SERIES_BUCKETS - 1 - i;
		const byBouquet = populated[ago];
		const bucket: PtcTimeBucket = {
			startMs: (latest - ago) * PTC_SERIES_BUCKET_MS,
			calls: 0,
			server: 0,
			caller: 0,
			tool: 0,
		};
		if (!byBouquet) return bucket;
		for (const counts of Object.values(byBouquet)) {
			bucket.calls += counts.calls;
			bucket.server += counts.server;
			bucket.caller += counts.caller;
			bucket.tool += counts.tool;
		}
		return { ...bucket, byBouquet };
	});
}

const defaultSeries = () =>
	series({
		0: { ptc: { calls: 10, server: 1, caller: 2, tool: 0 }, bench: { calls: 4, server: 0, caller: 0, tool: 1 } },
		20: { openaiptc: { calls: 30, server: 3, caller: 0, tool: 0 } },
		200: { bench: { calls: 100, server: 0, caller: 7, tool: 0 } },
	});

function fixture(): PtcMetricsResponse {
	const errorCodes = { UPSTREAM_HTTP: 30, INTERNAL: 2, NOT_FOUND: 50, TOOL_ERROR: 5 };
	return {
		startedAt: now,
		requests: 83035,
		toolCalls: 1000,
		toolErrors: 87,
		access: { anonymous: 35, authenticated: 16000, write: 67000 },
		bouquets: {
			ptc: bouquet({
				requests: 83035,
				toolCalls: 1000,
				toolErrors: 87,
				errorCodes,
				access: { anonymous: 35, authenticated: 16000, write: 67000 },
				lastSeen: now,
			}),
			openaiptc: bouquet(),
			codemode: bouquet(),
			bench: bouquet(),
		},
		tools: [
			tool({
				name: 'repo_read',
				family: 'repo',
				calls: 1000,
				errors: 87,
				errorCodes,
				avgDurationMs: 340.4,
				maxDurationMs: 12000,
				lastCalled: now,
				byBouquet: { ptc: { calls: 1000, errors: 87, errorCodes } },
			}),
			tool({ name: 'never_called_tool', family: 'space' }),
		],
		clients: [
			{
				name: 'claude-code',
				version: '2.0.0',
				bouquet: 'ptc',
				requests: 83035,
				toolCalls: 1000,
				toolErrors: 87,
				errorCodes,
				anonymousRequests: 35,
				firstSeen: now,
				lastSeen: now,
			},
		],
		errorCodes,
		series: defaultSeries(),
	};
}

const render = () => renderToStaticMarkup(React.createElement(PtcMetricsCard));

beforeEach(() => {
	swr.mockReset();
	swr.mockReturnValue({ data: fixture(), error: undefined });
});

describe('PtcMetricsCard', () => {
	it('headlines server errors with caller/space detail and highlights INTERNAL', () => {
		const html = render();
		expect(html).toContain('Server errors');
		// server = UPSTREAM_HTTP 30 + INTERNAL 2
		expect(html).toMatch(/>32<\/div>/);
		expect(html).toContain('3.2% of calls');
		expect(html).toContain('caller 50 · space 5');
		expect(html).toContain('INTERNAL 2');
		expect(html).toContain('anon 0.0% · read 19.3% · write 80.7%');
	});

	it('renders bouquet tiers, totals and an em dash for bouquets without calls', () => {
		const html = render();
		expect(html).toContain('Token tier (anon/read/write)');
		expect(html).toContain('anon 35 (0.0%) · read 16,000 (19.3%) · write 67,000 (80.7%)');
		expect(html).toContain('83,035');
		expect(html).toContain('Total');
		expect(html).toContain('8.7%');
		// codemode/openaiptc have no calls: Err % shows an em dash.
		expect(html).toContain('text-right text-muted-foreground">—</div>');
		expect(html).not.toContain('>Read<');
	});

	it('groups error codes by origin in fixed order with a solid INTERNAL badge', () => {
		const html = render();
		const server = html.indexOf('Server <span');
		const caller = html.indexOf('Caller <span');
		const space = html.indexOf('Space tool <span');
		expect(server).toBeGreaterThan(-1);
		expect(caller).toBeGreaterThan(server);
		expect(space).toBeGreaterThan(caller);
		// UPSTREAM_HTTP (30) sorts before INTERNAL (2) within the server group.
		expect(html.indexOf('UPSTREAM_HTTP · 30')).toBeLessThan(html.indexOf('INTERNAL · 2'));
		expect(html).toMatch(/bg-destructive[^>]*>INTERNAL · 2/);
	});

	it('keeps uncalled tools out of the table behind a dropdown and shows clients', () => {
		const html = render();
		expect(html).toContain('1 not called');
		expect(html).toContain('repo_read');
		expect(html).toContain('title="Not called: never_called_tool"');
		const toolTable = html.slice(html.indexOf('data-facet="All families"'));
		expect(toolTable).toContain('repo_read');
		expect(toolTable).not.toContain('never_called_tool');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain('claude-code');
		expect(html).toContain('All families');
		expect(html).toContain('All bouquets');
	});

	it('renders the 24h volume & error rate chart by default in 15m buckets', () => {
		const html = render();
		expect(html).toContain('Volume &amp; error rate');
		expect(html).toContain('data-buckets="96"');
		expect(html).toContain('Last 24h: 144 calls · 4 server errs (2.8%) · 9 caller · 1 space');
		expect(html).toContain('aria-label="Calls per bucket"');
		expect(html).toContain('aria-label="Error rate per bucket"');
		expect(html).toContain('started just now');
		expect(html).toContain('>now</span>');
	});

	it('switches between 1h, 6h and 24h windows', () => {
		const chart = (defaultRange: '1h' | '6h' | '24h') =>
			renderToStaticMarkup(
				React.createElement(PtcSeriesChart, {
					series: defaultSeries(),
					startedAt: new Date(0).toISOString(),
					tab: 'all',
					onTabChange: () => {},
					defaultRange,
				})
			);
		const hour = chart('1h');
		expect(hour).toContain('data-buckets="12"');
		expect(hour).toContain('Last 1h: 14 calls · 1 server errs (7.1%) · 2 caller · 1 space');
		expect(hour).not.toContain('started');
		const sixHours = chart('6h');
		expect(sixHours).toContain('data-buckets="72"');
		expect(sixHours).toContain('Last 6h: 44 calls · 4 server errs (9.1%) · 2 caller · 1 space');
		expect(chart('24h')).toContain('data-buckets="96"');
	});

	it('scopes the chart to the active bouquet', () => {
		const html = renderToStaticMarkup(
			React.createElement(PtcSeriesChart, {
				series: defaultSeries(),
				startedAt: now,
				tab: 'bench',
				onTabChange: () => {},
			})
		);
		expect(html).toContain('Last 24h (bench): 104 calls · 0 server errs (0.0%) · 7 caller · 1 space');
	});
});
