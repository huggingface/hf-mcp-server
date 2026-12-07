import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ColumnDef } from '@tanstack/react-table';
import type { PtcBouquetMetrics, PtcMetricsResponse, PtcToolMetrics } from '../../src/shared/ptc-metrics.js';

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
import { PtcMetricsCard } from '../../src/web/components/PtcMetricsCard.js';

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
});
