import { useCallback, useMemo, useState } from 'react';
import type { MouseEvent } from 'react';
import useSWR from 'swr';
import type { ColumnDef } from '@tanstack/react-table';
import { Boxes, ChevronDown, ChevronRight, Code2, TriangleAlert, Users, X } from 'lucide-react';
import { bucketCounts, PTC_SERIES_BUCKET_MS, PTC_SERIES_BUCKETS, ptcErrorBucket } from '../../shared/ptc-metrics.js';
import type {
	PtcBouquet,
	PtcBouquetMetrics,
	PtcErrorBucket,
	PtcMetricsResponse,
	PtcTimeBucket,
	PtcTimeBucketCounts,
	PtcToolMetrics,
} from '../../shared/ptc-metrics.js';
import { formatCompactNumber } from '../lib/dashboard-utils';
import { cn } from '../lib/utils';
import { DataTable } from './data-table';
import { createSortableHeader } from './data-table-utils';
import { MetricTile, SectionHeader } from './DashboardPrimitives';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent } from './ui/card';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from './ui/dropdown-menu';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { Tabs, TabsList, TabsTrigger } from './ui/tabs';

const fetcher = async (url: string): Promise<PtcMetricsResponse> => {
	const res = await fetch(url);
	if (!res.ok) throw new Error(`Failed to fetch: ${res.status.toString()}`);
	return (await res.json()) as PtcMetricsResponse;
};

function ago(timestamp: string | null): string {
	if (!timestamp) return '—';
	const seconds = Math.max(0, Math.floor((Date.now() - new Date(timestamp).getTime()) / 1000));
	if (seconds < 60) return 'just now';
	if (seconds < 3600) return `${Math.floor(seconds / 60).toString()}m ago`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600).toString()}h ago`;
	return `${Math.floor(seconds / 86400).toString()}d ago`;
}

const num = (value: number) => value.toLocaleString();
const pct = (part: number, total: number) => (total ? `${((part / total) * 100).toFixed(1)}%` : '—');
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

const BOUQUET_ORDER: readonly PtcBouquet[] = ['ptc', 'openaiptc', 'codemode', 'bench'];
const TOOL_TABS = ['all', ...BOUQUET_ORDER] as const;
type ToolTab = (typeof TOOL_TABS)[number];

const BUCKETS: readonly {
	id: PtcErrorBucket;
	label: string;
	stripLabel: string;
	text: string;
	badge: string;
}[] = [
	{
		id: 'server',
		label: 'Server',
		stripLabel: 'Server',
		text: 'text-red-600 dark:text-red-400',
		badge: 'border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-200',
	},
	{
		id: 'caller',
		label: 'Caller',
		stripLabel: 'Caller',
		text: 'text-amber-600 dark:text-amber-400',
		badge: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200',
	},
	{
		id: 'tool',
		label: 'Space',
		stripLabel: 'Space tool',
		text: 'text-violet-600 dark:text-violet-400',
		badge:
			'border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-200',
	},
];

const TIERS = [
	{ key: 'anonymous', label: 'anon', className: 'bg-slate-400' },
	{ key: 'authenticated', label: 'read', className: 'bg-blue-500' },
	{ key: 'write', label: 'write', className: 'bg-violet-500' },
] as const;

type Access = PtcBouquetMetrics['access'];

/** Error codes in one bucket, sorted by count desc. */
function codesIn(codes: Record<string, number>, bucket: PtcErrorBucket): [string, number][] {
	return Object.entries(codes)
		.filter(([code, count]) => count > 0 && ptcErrorBucket(code) === bucket)
		.sort((a, b) => b[1] - a[1]);
}

function RatioBar({
	parts,
	title,
	className,
}: {
	parts: { value: number; className: string }[];
	title?: string;
	className?: string;
}) {
	const total = sum(parts.map((part) => part.value));
	return (
		<div className={cn('flex h-1.5 w-full min-w-20 overflow-hidden rounded-full bg-muted', className)} title={title}>
			{parts.map((part, i) =>
				total && part.value ? (
					<div key={i} className={part.className} style={{ width: `${((part.value / total) * 100).toString()}%` }} />
				) : null
			)}
		</div>
	);
}

function tierSummary(access: Access, withCounts = false): string {
	const total = sum(TIERS.map((tier) => access[tier.key]));
	return TIERS.map(
		(tier) =>
			`${tier.label} ${withCounts ? `${num(access[tier.key])} (${pct(access[tier.key], total)})` : pct(access[tier.key], total)}`
	).join(' · ');
}

function TierBar({ access, className }: { access: Access; className?: string }) {
	return (
		<RatioBar
			parts={TIERS.map((tier) => ({ value: access[tier.key], className: tier.className }))}
			title={tierSummary(access, true)}
			className={className}
		/>
	);
}

function Num({ value }: { value: number }) {
	return <div className="text-right tabular-nums">{num(value)}</div>;
}

function BucketCount({ codes, bucket }: { codes: Record<string, number>; bucket: PtcErrorBucket }) {
	const entries = codesIn(codes, bucket);
	const count = sum(entries.map(([, n]) => n));
	const style = BUCKETS.find((b) => b.id === bucket);
	return (
		<div
			className={cn('text-right tabular-nums', count ? style?.text : 'text-muted-foreground')}
			title={entries.map(([code, n]) => `${code} ${num(n)}`).join('\n') || undefined}
		>
			{num(count)}
		</div>
	);
}

/** Total error rate, coloured by the server-bucket rate (the actionable part). */
function ErrRateCell({ calls, errors, server }: { calls: number; errors: number; server: number }) {
	if (!calls) return <div className="text-right text-muted-foreground">—</div>;
	const serverRate = server / calls;
	const tone =
		serverRate >= 0.05
			? 'font-medium text-destructive'
			: serverRate >= 0.01
				? 'text-amber-600 dark:text-amber-400'
				: 'text-muted-foreground';
	return (
		<div
			className={cn('text-right tabular-nums', tone)}
			title={`All errors ${pct(errors, calls)} · server ${pct(server, calls)}`}
		>
			{pct(errors, calls)}
		</div>
	);
}

function CodeBadge({
	code,
	count,
	active = false,
	onClick,
}: {
	code: string;
	count: number;
	active?: boolean;
	onClick: () => void;
}) {
	const solid = code === 'INTERNAL' && count > 0;
	const style = BUCKETS.find((b) => b.id === ptcErrorBucket(code));
	return (
		<Badge
			asChild
			variant={solid ? 'destructive' : 'outline'}
			className={cn(
				'cursor-pointer font-mono tabular-nums hover:opacity-80',
				!solid && style?.badge,
				active && 'ring-2 ring-ring'
			)}
		>
			<button type="button" onClick={onClick} aria-pressed={active} title={`Show tools that returned ${code}`}>
				{code} · {num(count)}
			</button>
		</Badge>
	);
}

/** Per-tool error codes grouped by bucket, shown when a tool row is expanded. */
function ErrorCodesBreakdown({ codes, onSelect }: { codes: Record<string, number>; onSelect: (code: string) => void }) {
	return (
		<div className="mt-2 max-w-xl space-y-1.5 whitespace-normal pl-5">
			{BUCKETS.map((bucket) => {
				const entries = codesIn(codes, bucket.id);
				if (!entries.length) return null;
				return (
					<div key={bucket.id} className="flex flex-wrap items-center gap-1.5">
						<span className={cn('w-14 text-xs font-semibold', bucket.text)}>{bucket.label}</span>
						{entries.map(([code, count]) => (
							<CodeBadge key={code} code={code} count={count} onClick={() => onSelect(code)} />
						))}
					</div>
				);
			})}
		</div>
	);
}

function ErrorStrip({
	codes,
	calls,
	active,
	onSelect,
}: {
	codes: Record<string, number>;
	calls: number;
	active: string | null;
	onSelect: (code: string) => void;
}) {
	const groups = BUCKETS.map((bucket) => ({ ...bucket, entries: codesIn(codes, bucket.id) })).filter(
		(group) => group.entries.length
	);
	if (!groups.length) return null;
	return (
		<div className="space-y-2 border-t pt-3">
			<p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
				Errors by origin · click a code to filter tools
			</p>
			{groups.map((group) => {
				const total = sum(group.entries.map(([, n]) => n));
				return (
					<div key={group.id} className="flex flex-col gap-1.5 sm:flex-row sm:items-start">
						<div className={cn('shrink-0 text-xs font-semibold uppercase sm:w-44', group.text)}>
							{group.stripLabel} <span className="tabular-nums">{num(total)}</span>{' '}
							<span className="font-normal text-muted-foreground">({pct(total, calls)})</span>
						</div>
						<div className="flex flex-wrap gap-1.5">
							{group.entries.map(([code, count]) => (
								<CodeBadge
									key={code}
									code={code}
									count={count}
									active={active === code}
									onClick={() => onSelect(code)}
								/>
							))}
						</div>
					</div>
				);
			})}
		</div>
	);
}

function BouquetRow({ label, bouquet, className }: { label: string; bouquet: PtcBouquetMetrics; className?: string }) {
	return (
		<TableRow className={className}>
			<TableCell className="font-mono text-xs">{label}</TableCell>
			<TableCell>
				<Num value={bouquet.requests} />
			</TableCell>
			<TableCell className="w-48">
				<TierBar access={bouquet.access} />
			</TableCell>
			<TableCell>
				<Num value={bouquet.toolCalls} />
			</TableCell>
			{BUCKETS.map((bucket) => (
				<TableCell key={bucket.id}>
					<BucketCount codes={bouquet.errorCodes} bucket={bucket.id} />
				</TableCell>
			))}
			<TableCell>
				<ErrRateCell
					calls={bouquet.toolCalls}
					errors={bouquet.toolErrors}
					server={bucketCounts(bouquet.errorCodes).server}
				/>
			</TableCell>
			<TableCell className="text-right text-muted-foreground">{ago(bouquet.lastSeen)}</TableCell>
		</TableRow>
	);
}

/** Common error shape shared by the client and tool tables. */
interface ErrorStats {
	calls: number;
	errors: number;
	codes: Record<string, number>;
	buckets: Record<PtcErrorBucket, number>;
}

interface ClientRow extends ErrorStats {
	name: string;
	version: string;
	bouquet: PtcBouquet;
	requests: number;
	anonymousRequests: number;
	firstSeen: string;
	lastSeen: string;
}

interface ToolRow extends ErrorStats {
	name: string;
	family: string;
	avgDurationMs: number;
	maxDurationMs: number;
	lastCalled: string | null;
	hasSamples: boolean;
	globalLatency: boolean;
	expanded: boolean;
	maxCalls: number;
}

function errorColumns<T extends ErrorStats>(): ColumnDef<T>[] {
	return [
		...BUCKETS.map((bucket): ColumnDef<T> => ({
			id: bucket.label.toLowerCase(),
			accessorFn: (row) => row.buckets[bucket.id],
			header: createSortableHeader(bucket.label, 'right'),
			cell: ({ row }) => <BucketCount codes={row.original.codes} bucket={bucket.id} />,
		})),
		{
			id: 'err %',
			accessorFn: (row) => (row.calls ? row.errors / row.calls : -1),
			header: createSortableHeader('Err %', 'right'),
			cell: ({ row }) => (
				<ErrRateCell calls={row.original.calls} errors={row.original.errors} server={row.original.buckets.server} />
			),
		},
	];
}

function numberColumn<T>(id: string, title: string, value: (row: T) => number): ColumnDef<T> {
	return {
		id,
		accessorFn: value,
		header: createSortableHeader(title, 'right'),
		cell: ({ row }) => <Num value={value(row.original)} />,
	};
}

function agoColumn<T>(id: string, title: string, value: (row: T) => string | null, muted?: string): ColumnDef<T> {
	return {
		id,
		accessorFn: (row) => value(row) ?? '',
		header: createSortableHeader(title, 'right'),
		cell: ({ row }) => (
			<div className="text-right text-muted-foreground" title={muted}>
				{ago(value(row.original))}
			</div>
		),
	};
}

function toolRow(tool: PtcToolMetrics, tab: ToolTab, expanded: ReadonlySet<string>): ToolRow {
	const scoped = tab === 'all' ? tool : (tool.byBouquet[tab] ?? { calls: 0, errors: 0, errorCodes: {} });
	return {
		name: tool.name,
		family: tool.family,
		calls: scoped.calls,
		errors: scoped.errors,
		codes: scoped.errorCodes,
		buckets: bucketCounts(scoped.errorCodes),
		avgDurationMs: tool.avgDurationMs,
		maxDurationMs: tool.maxDurationMs,
		lastCalled: tool.lastCalled,
		hasSamples: tool.calls > 0,
		globalLatency: tab !== 'all',
		expanded: expanded.has(tool.name),
		maxCalls: 0,
	};
}

/** Latency is only tracked across all bouquets, so per-bouquet tabs show it muted with an explanation. */
function MsCell({ value, hasSamples, global }: { value: number; hasSamples: boolean; global: boolean }) {
	if (!hasSamples) return <div className="text-right text-muted-foreground">—</div>;
	return (
		<div
			className={cn('text-right tabular-nums', global && 'text-muted-foreground italic')}
			title={global ? 'All bouquets: latency is not tracked per bouquet' : undefined}
		>
			{num(Math.round(value))}
		</div>
	);
}

const CLIENT_COLUMNS: ColumnDef<ClientRow>[] = [
	{
		id: 'client',
		accessorFn: (row) => (row.version ? `${row.name}@${row.version}` : row.name),
		header: createSortableHeader('Client'),
		cell: ({ row }) => (
			<span className="font-mono text-xs">
				{row.original.name}
				{row.original.version && <span className="text-muted-foreground">@{row.original.version}</span>}
			</span>
		),
	},
	{
		id: 'bouquet',
		accessorKey: 'bouquet',
		filterFn: 'equalsString',
		header: createSortableHeader('Bouquet'),
		cell: ({ row }) => <span className="font-mono text-xs">{row.original.bouquet}</span>,
	},
	numberColumn('requests', 'Requests', (row) => row.requests),
	{
		id: 'auth',
		accessorFn: (row) => (row.requests ? row.anonymousRequests / row.requests : 0),
		header: createSortableHeader('Auth (anon/token)'),
		cell: ({ row }) => {
			const { requests, anonymousRequests } = row.original;
			return (
				<RatioBar
					className="w-28"
					parts={[
						{ value: anonymousRequests, className: 'bg-slate-400' },
						{ value: requests - anonymousRequests, className: 'bg-blue-500' },
					]}
					title={`anon ${num(anonymousRequests)} (${pct(anonymousRequests, requests)}) · token ${num(requests - anonymousRequests)} (${pct(requests - anonymousRequests, requests)})`}
				/>
			);
		},
	},
	numberColumn('tool calls', 'Tool calls', (row) => row.calls),
	...errorColumns<ClientRow>(),
	agoColumn('last seen', 'Last seen', (row) => row.lastSeen),
	agoColumn('first seen', 'First seen', (row) => row.firstSeen),
	numberColumn('anonymous', 'Anonymous', (row) => row.anonymousRequests),
];

function BouquetTabs({ value, onChange }: { value: ToolTab; onChange: (tab: ToolTab) => void }) {
	return (
		<Tabs value={value} onValueChange={(next) => onChange(TOOL_TABS.find((t) => t === next) ?? 'all')}>
			<TabsList>
				{TOOL_TABS.map((t) => (
					<TabsTrigger key={t} value={t} className="px-3">
						{t === 'all' ? 'All' : t}
					</TabsTrigger>
				))}
			</TabsList>
		</Tabs>
	);
}

/** `1h`/`6h` show raw 5m buckets; `24h` rolls up groups of 3 into 15m buckets. */
const SERIES_RANGES = {
	'1h': { buckets: 12, group: 1 },
	'6h': { buckets: 72, group: 1 },
	'24h': { buckets: PTC_SERIES_BUCKETS, group: 3 },
} as const;
type SeriesRange = keyof typeof SERIES_RANGES;
const SERIES_RANGE_IDS: readonly SeriesRange[] = ['1h', '6h', '24h'];
const COUNT_KEYS = ['calls', 'server', 'caller', 'tool'] as const;
const VOLUME_H = 76;
const RATE_H = 60;

interface SeriesPoint extends PtcTimeBucketCounts {
	startMs: number;
	endMs: number;
}

/** The last `range` of the 5m series, scoped to a bouquet and rolled up into chart buckets. */
function seriesPoints(series: readonly PtcTimeBucket[], tab: ToolTab, range: SeriesRange): SeriesPoint[] {
	const { buckets, group } = SERIES_RANGES[range];
	const points: SeriesPoint[] = [];
	let point: SeriesPoint | undefined;
	for (const [i, bucket] of series.slice(-buckets).entries()) {
		if (!point || i % group === 0) {
			point = { startMs: bucket.startMs, endMs: 0, calls: 0, server: 0, caller: 0, tool: 0 };
			points.push(point);
		}
		point.endMs = bucket.startMs + PTC_SERIES_BUCKET_MS;
		const counts = tab === 'all' ? bucket : bucket.byBouquet?.[tab];
		if (counts) for (const key of COUNT_KEYS) point[key] += counts[key];
	}
	return points;
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** Polyline runs over consecutive buckets with calls (gaps break the line); a lone bucket becomes a short dash. */
function rateRuns(rates: (number | null)[], y: (rate: number) => number): [number, number][][] {
	const runs: [number, number][][] = [];
	let run: [number, number][] | null = null;
	for (const [i, rate] of rates.entries()) {
		if (rate === null) {
			run = null;
			continue;
		}
		if (!run) runs.push((run = []));
		run.push([i + 0.5, y(rate)]);
	}
	return runs.map((r) =>
		r.length > 1
			? r
			: r.flatMap(([x, ry]): [number, number][] => [
					[x - 0.4, ry],
					[x + 0.4, ry],
				])
	);
}

const svgPoints = (run: [number, number][]) => run.map(([x, y]) => `${x.toString()},${y.toString()}`).join(' ');

/** Stacked bar segments bottom-up (ok, caller, space, server); server errors always keep a visible sliver. */
function barSegments(p: SeriesPoint, scale: number) {
	const serverH = p.server ? Math.max(2, p.server * scale) : 0;
	const okH = Math.max(0, (p.calls - p.server - p.caller - p.tool) * scale - (serverH - p.server * scale));
	const segments = [
		{ h: okH, className: 'fill-blue-500/50' },
		{ h: p.caller * scale, className: 'fill-amber-500' },
		{ h: p.tool * scale, className: 'fill-violet-500' },
		{ h: serverH, className: 'fill-red-600' },
	];
	let base = VOLUME_H;
	return segments.map((segment) => ({ ...segment, y: (base -= segment.h) }));
}

function CountPct({
	label,
	value,
	calls,
	className,
}: {
	label: string;
	value: number;
	calls: number;
	className: string;
}) {
	return (
		<span className={value ? className : 'text-muted-foreground'}>
			{label} {num(value)} · {pct(value, calls)}
		</span>
	);
}

/** Rolling call volume and error rate from the 5m series, scoped by the shared bouquet tab. */
export function PtcSeriesChart({
	series,
	startedAt,
	tab,
	onTabChange,
	defaultRange = '24h',
}: {
	series: readonly PtcTimeBucket[];
	startedAt: string;
	tab: ToolTab;
	onTabChange: (tab: ToolTab) => void;
	defaultRange?: SeriesRange;
}) {
	const [range, setRange] = useState<SeriesRange>(defaultRange);
	const [hover, setHover] = useState<number | null>(null);

	const points = seriesPoints(series, tab, range);
	const n = Math.max(1, points.length);
	const total = { calls: 0, server: 0, caller: 0, tool: 0 };
	for (const p of points) for (const key of COUNT_KEYS) total[key] += p[key];

	const scale = (VOLUME_H - 2) / Math.max(1, ...points.map((p) => p.calls));
	const serverRates = points.map((p) => (p.calls ? (p.server / p.calls) * 100 : null));
	const totalRates = points.map((p) => (p.calls ? ((p.server + p.caller + p.tool) / p.calls) * 100 : null));
	const rateMax = Math.min(100, Math.max(5, Math.ceil(Math.max(0, ...totalRates.map((r) => r ?? 0)) / 5) * 5));
	const rateY = (rate: number) => RATE_H - 1 - (rate / rateMax) * (RATE_H - 3);
	const serverRuns = rateRuns(serverRates, rateY);

	// Buckets that ended before this process started have no data rather than zero traffic.
	const startedMs = new Date(startedAt).getTime();
	const preStart = points.filter((p) => p.endMs < startedMs).length;
	const hovered = hover === null ? undefined : points[hover];
	const first = points[0];
	const last = points[points.length - 1];
	const ticks =
		first && last ? [0, 0.25, 0.5, 0.75, 1].map((f) => first.startMs + f * (last.endMs - first.startMs)) : [];

	const onMove = (event: MouseEvent<HTMLDivElement>) => {
		const rect = event.currentTarget.getBoundingClientRect();
		setHover(Math.min(n - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * n))));
	};
	const overlays = (height: number) => (
		<>
			{preStart > 0 && (
				<>
					<rect x={0} y={0} width={preStart} height={height} className="fill-muted" />
					<line
						x1={preStart}
						x2={preStart}
						y1={0}
						y2={height}
						strokeDasharray="3 3"
						vectorEffect="non-scaling-stroke"
						className="stroke-muted-foreground/50"
					/>
				</>
			)}
			{hovered && <rect x={hover ?? 0} y={0} width={1} height={height} className="fill-foreground/10" />}
		</>
	);
	const svgProps = (height: number, label: string) => ({
		viewBox: `0 0 ${n.toString()} ${height.toString()}`,
		preserveAspectRatio: 'none',
		role: 'img',
		'aria-label': label,
		className: 'block w-full',
		style: { height },
	});

	return (
		<Card>
			<CardContent className="space-y-3">
				<SectionHeader
					title="Volume & error rate"
					description={`Last ${range}${tab === 'all' ? '' : ` (${tab})`}: ${num(total.calls)} calls · ${num(total.server)} server errs (${pct(total.server, total.calls)}) · ${num(total.caller)} caller · ${num(total.tool)} space`}
					aside={
						<div className="flex flex-wrap items-center gap-2">
							<Tabs
								value={range}
								onValueChange={(value) => setRange(SERIES_RANGE_IDS.find((r) => r === value) ?? '24h')}
							>
								<TabsList>
									{SERIES_RANGE_IDS.map((r) => (
										<TabsTrigger key={r} value={r} className="px-2.5">
											{r}
										</TabsTrigger>
									))}
								</TabsList>
							</Tabs>
							<BouquetTabs value={tab} onChange={onTabChange} />
						</div>
					}
				/>
				<div className="space-y-1">
					<div
						className="cursor-crosshair space-y-1"
						data-buckets={points.length}
						onMouseMove={onMove}
						onMouseLeave={() => setHover(null)}
					>
						<div className="pointer-events-none flex justify-between text-[10px] text-muted-foreground tabular-nums">
							<span>Calls · max {num(Math.max(0, ...points.map((p) => p.calls)))}</span>
							<span className="flex gap-2">
								<span className="text-blue-500">■ ok</span>
								<span className="text-amber-500">■ caller</span>
								<span className="text-violet-500">■ space</span>
								<span className="text-red-600">■ server</span>
							</span>
						</div>
						<div className="relative border-b">
							<svg {...svgProps(VOLUME_H, 'Calls per bucket')}>
								{overlays(VOLUME_H)}
								{points.map((p, i) =>
									barSegments(p, scale).map((segment) =>
										segment.h > 0 ? (
											<rect
												key={`${i.toString()}-${segment.className}`}
												x={i + 0.1}
												y={segment.y}
												width={0.8}
												height={segment.h}
												className={segment.className}
											/>
										) : null
									)
								)}
							</svg>
							{preStart > 0 && (
								<span
									className={cn(
										'pointer-events-none absolute -translate-y-1/2 px-1 text-[10px] whitespace-nowrap text-muted-foreground',
										preStart / n > 0.15 && '-translate-x-full'
									)}
									style={{ left: `${((preStart / n) * 100).toString()}%`, top: VOLUME_H / 2 }}
									title={new Date(startedAt).toLocaleString()}
								>
									started {ago(startedAt)}
								</span>
							)}
						</div>
						<div className="pointer-events-none flex justify-between text-[10px] text-muted-foreground tabular-nums">
							<span>Error rate · 0–{rateMax}%</span>
							<span className="flex gap-2">
								<span className="text-red-600 dark:text-red-400">━ server</span>
								<span>┅ total</span>
							</span>
						</div>
						<div className="relative border-b">
							<svg {...svgProps(RATE_H, 'Error rate per bucket')}>
								{overlays(RATE_H)}
								{[1, 5].map((rate) => (
									<line
										key={rate}
										x1={0}
										x2={n}
										y1={rateY(rate)}
										y2={rateY(rate)}
										strokeDasharray="2 4"
										vectorEffect="non-scaling-stroke"
										className={rate === 5 ? 'stroke-red-400/50' : 'stroke-amber-400/50'}
									/>
								))}
								{serverRuns.map((run) => (
									<polygon
										key={`area-${svgPoints(run)}`}
										points={`${svgPoints(run)} ${(run[run.length - 1]?.[0] ?? 0).toString()},${RATE_H.toString()} ${(run[0]?.[0] ?? 0).toString()},${RATE_H.toString()}`}
										className="fill-red-500/15"
									/>
								))}
								{rateRuns(totalRates, rateY).map((run) => (
									<polyline
										key={`total-${svgPoints(run)}`}
										points={svgPoints(run)}
										fill="none"
										strokeWidth={1.5}
										strokeDasharray="4 3"
										vectorEffect="non-scaling-stroke"
										className="stroke-slate-400"
									/>
								))}
								{serverRuns.map((run) => (
									<polyline
										key={`server-${svgPoints(run)}`}
										points={svgPoints(run)}
										fill="none"
										strokeWidth={2}
										strokeLinejoin="round"
										vectorEffect="non-scaling-stroke"
										className="stroke-red-600"
									/>
								))}
							</svg>
							{/* Skip the 1% label when it would collide with 5% on a tall scale. */}
							{(rateY(1) - rateY(5) >= 10 ? [1, 5] : [5]).map((rate) => (
								<span
									key={rate}
									className="pointer-events-none absolute left-1 -translate-y-1/2 text-[10px] leading-none text-muted-foreground"
									style={{ top: rateY(rate) }}
								>
									{rate}%
								</span>
							))}
						</div>
					</div>
					<div className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
						{ticks.map((ms, i) => (
							<span key={i}>{i === ticks.length - 1 ? 'now' : hhmm(ms)}</span>
						))}
					</div>
				</div>
				<div className="flex min-h-5 flex-wrap gap-x-3 text-xs tabular-nums">
					{hovered ? (
						<>
							<span className="font-medium">
								{hhmm(hovered.startMs)}–{hhmm(hovered.endMs)}
							</span>
							<span>Calls {num(hovered.calls)}</span>
							<CountPct
								label="Server"
								value={hovered.server}
								calls={hovered.calls}
								className="text-red-600 dark:text-red-400"
							/>
							<CountPct
								label="Caller"
								value={hovered.caller}
								calls={hovered.calls}
								className="text-amber-600 dark:text-amber-400"
							/>
							<CountPct
								label="Space"
								value={hovered.tool}
								calls={hovered.calls}
								className="text-violet-600 dark:text-violet-400"
							/>
						</>
					) : (
						<span className="text-muted-foreground">Hover for {SERIES_RANGES[range].group * 5}m bucket detail</span>
					)}
				</div>
			</CardContent>
		</Card>
	);
}

/** PTC bouquet (?bouquet=ptc, ?bouquet=openaiptc, ?bouquet=codemode, ?bouquet=bench) usage since server start. */
export function PtcMetricsCard() {
	const { data, error } = useSWR<PtcMetricsResponse>('/api/ptc-metrics', fetcher, { refreshInterval: 5000 });
	const [tab, setTab] = useState<ToolTab>('all');
	const [codeFilter, setCodeFilter] = useState<string | null>(null);
	const [showUncalled, setShowUncalled] = useState(false);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

	const toggleCode = useCallback((code: string) => setCodeFilter((current) => (current === code ? null : code)), []);
	const toggleExpanded = useCallback(
		(name: string) =>
			setExpanded((current) => {
				const next = new Set(current);
				if (!next.delete(name)) next.add(name);
				return next;
			}),
		[]
	);

	const toolColumns = useMemo<ColumnDef<ToolRow>[]>(
		() => [
			{
				id: 'tool',
				accessorKey: 'name',
				header: createSortableHeader('Tool'),
				cell: ({ row }) => {
					const t = row.original;
					if (!t.errors) return <span className="pl-5 font-mono text-xs">{t.name}</span>;
					const Chevron = t.expanded ? ChevronDown : ChevronRight;
					return (
						<div>
							<button
								type="button"
								onClick={() => toggleExpanded(t.name)}
								aria-expanded={t.expanded}
								title="Show error codes"
								className="inline-flex items-center gap-1 font-mono text-xs hover:underline"
							>
								<Chevron className="size-4 text-muted-foreground" />
								{t.name}
							</button>
							{t.expanded && <ErrorCodesBreakdown codes={t.codes} onSelect={toggleCode} />}
						</div>
					);
				},
			},
			{
				id: 'family',
				accessorKey: 'family',
				filterFn: 'equalsString',
				header: createSortableHeader('Family'),
				cell: ({ row }) => <span className="text-xs text-muted-foreground">{row.original.family}</span>,
			},
			{
				id: 'calls',
				accessorKey: 'calls',
				header: createSortableHeader('Calls', 'right'),
				cell: ({ row }) => (
					<div className="relative ml-auto w-28 text-right tabular-nums">
						<div
							className="absolute inset-y-0 left-0 rounded-sm bg-blue-500/15"
							style={{
								width: `${(row.original.maxCalls ? (row.original.calls / row.original.maxCalls) * 100 : 0).toString()}%`,
							}}
						/>
						<span className="relative px-1">{num(row.original.calls)}</span>
					</div>
				),
			},
			...errorColumns<ToolRow>(),
			...(codeFilter ? [numberColumn<ToolRow>(codeFilter, codeFilter, (row) => row.codes[codeFilter] ?? 0)] : []),
			{
				id: 'avg ms',
				accessorKey: 'avgDurationMs',
				header: createSortableHeader('Avg ms', 'right'),
				cell: ({ row }) => (
					<MsCell
						value={row.original.avgDurationMs}
						hasSamples={row.original.hasSamples}
						global={row.original.globalLatency}
					/>
				),
			},
			{
				id: 'max ms',
				accessorKey: 'maxDurationMs',
				header: createSortableHeader('Max ms', 'right'),
				cell: ({ row }) => (
					<MsCell
						value={row.original.maxDurationMs}
						hasSamples={row.original.hasSamples}
						global={row.original.globalLatency}
					/>
				),
			},
			{
				id: 'last called',
				accessorFn: (row) => row.lastCalled ?? '',
				header: createSortableHeader('Last called', 'right'),
				cell: ({ row }) => (
					<div
						className={cn('text-right text-muted-foreground', row.original.globalLatency && 'italic')}
						title={row.original.globalLatency ? 'All bouquets: last call is not tracked per bouquet' : undefined}
					>
						{ago(row.original.lastCalled)}
					</div>
				),
			},
		],
		[codeFilter, toggleCode, toggleExpanded]
	);

	if (error) return <p className="text-sm text-destructive">Failed to load PTC metrics: {String(error)}</p>;
	if (!data) return <p className="text-sm text-muted-foreground">Loading PTC metrics…</p>;

	const totals = bucketCounts(data.errorCodes);
	const internalErrors = data.errorCodes.INTERNAL ?? 0;
	const unusedTools = data.tools.filter((t) => t.calls === 0);
	const totalBouquet: PtcBouquetMetrics = {
		requests: data.requests,
		toolCalls: data.toolCalls,
		toolErrors: data.toolErrors,
		errorCodes: data.errorCodes,
		access: data.access,
		lastSeen: null,
	};

	const clientRows: ClientRow[] = data.clients.map((c) => ({
		name: c.name,
		version: c.version,
		bouquet: c.bouquet,
		requests: c.requests,
		anonymousRequests: c.anonymousRequests,
		firstSeen: c.firstSeen,
		lastSeen: c.lastSeen,
		calls: c.toolCalls,
		errors: c.toolErrors,
		codes: c.errorCodes,
		buckets: bucketCounts(c.errorCodes),
	}));

	// Tool usage: everything below follows the active bouquet tab.
	const allToolRows = data.tools.map((t) => toolRow(t, tab, expanded));
	const uncalled = allToolRows.filter((t) => t.calls === 0);
	const tabCalls = tab === 'all' ? data.toolCalls : data.bouquets[tab].toolCalls;
	const tabCodes = tab === 'all' ? data.errorCodes : data.bouquets[tab].errorCodes;
	const filteredToolRows = allToolRows.filter(
		(t) => (showUncalled || t.calls > 0) && (!codeFilter || (t.codes[codeFilter] ?? 0) > 0)
	);
	const maxCalls = Math.max(0, ...filteredToolRows.map((t) => t.calls));
	const toolRows = filteredToolRows.map((t) => ({ ...t, maxCalls }));
	const families = [...new Set(data.tools.map((t) => t.family))].sort();
	const distinctClients = new Set(data.clients.map((c) => c.name)).size;

	return (
		<div className="space-y-4">
			<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
				<MetricTile
					label="PTC requests"
					value={formatCompactNumber(data.requests)}
					detail={
						<div className="space-y-1.5">
							<TierBar access={data.access} className="mt-1 w-44 max-w-full" />
							<div>{tierSummary(data.access)}</div>
						</div>
					}
					icon={<Boxes className="size-4" />}
					tone="violet"
				/>
				<MetricTile
					label="Tool calls"
					value={formatCompactNumber(data.toolCalls)}
					detail={
						<span title={unusedTools.length ? `Not called: ${unusedTools.map((t) => t.name).join(', ')}` : undefined}>
							{data.tools.length - unusedTools.length}/{data.tools.length} tools used
						</span>
					}
					icon={<Code2 className="size-4" />}
					tone="blue"
				/>
				<MetricTile
					label="Server errors"
					value={num(totals.server)}
					detail={
						<>
							<div>{data.toolCalls ? `${pct(totals.server, data.toolCalls)} of calls` : 'No calls yet'}</div>
							<div className="tabular-nums">
								caller {num(totals.caller)} · space {num(totals.tool)}
								{internalErrors > 0 && (
									<>
										{' · '}
										<span className="font-semibold text-destructive">INTERNAL {num(internalErrors)}</span>
									</>
								)}
							</div>
						</>
					}
					icon={<TriangleAlert className="size-4" />}
					tone={totals.server ? 'red' : 'neutral'}
				/>
				<MetricTile
					label="Tracked clients"
					value={formatCompactNumber(distinctClients)}
					detail={
						<span title={new Date(data.startedAt).toLocaleString()}>
							{num(data.clients.length)} client/bouquet pairs · since {ago(data.startedAt)}
						</span>
					}
					icon={<Users className="size-4" />}
					tone="green"
				/>
			</div>

			{Array.isArray(data.series) && data.series.length > 0 && (
				<PtcSeriesChart series={data.series} startedAt={data.startedAt} tab={tab} onTabChange={setTab} />
			)}

			<Card>
				<CardContent className="space-y-3">
					<SectionHeader
						title="Bouquet breakdown"
						description="Usage split by served PTC bouquet alias (?bouquet=ptc, ?bouquet=openaiptc, ?bouquet=codemode, ?bouquet=bench)."
					/>
					<Table className="min-w-[760px]">
						<TableHeader>
							<TableRow>
								<TableHead>Bouquet</TableHead>
								<TableHead className="text-right">Requests</TableHead>
								<TableHead title="Access tier that selected the tool list: anonymous / read token / write token">
									Token tier (anon/read/write)
								</TableHead>
								<TableHead className="text-right">Tool calls</TableHead>
								{BUCKETS.map((bucket) => (
									<TableHead key={bucket.id} className="text-right">
										{bucket.label}
									</TableHead>
								))}
								<TableHead className="text-right" title="All errors; colour follows the server error rate">
									Err %
								</TableHead>
								<TableHead className="text-right">Last seen</TableHead>
							</TableRow>
						</TableHeader>
						<TableBody>
							{BOUQUET_ORDER.map((bouquet) => (
								<BouquetRow key={bouquet} label={bouquet} bouquet={data.bouquets[bouquet]} />
							))}
						</TableBody>
						<tfoot className="border-t bg-muted/30 font-medium">
							<BouquetRow label="Total" bouquet={totalBouquet} />
						</tfoot>
					</Table>
				</CardContent>
			</Card>

			<Card>
				<CardContent className="space-y-3">
					<SectionHeader
						title="Clients using the PTC bouquet"
						description="MCP clients (name@version from initialize) that sent requests with ?bouquet=ptc, ?bouquet=openaiptc, ?bouquet=codemode, or ?bouquet=bench."
					/>
					{clientRows.length ? (
						<DataTable
							columns={CLIENT_COLUMNS}
							data={clientRows}
							searchColumn="client"
							searchPlaceholder="Filter clients..."
							facetFilter={{
								column: 'bouquet',
								label: 'All bouquets',
								options: BOUQUET_ORDER.map((b) => ({ label: b, value: b })),
							}}
							defaultColumnVisibility={{ 'first seen': false, anonymous: false }}
							defaultSorting={[{ id: 'requests', desc: true }]}
						/>
					) : (
						<p className="text-sm text-muted-foreground">No PTC clients yet.</p>
					)}
				</CardContent>
			</Card>

			<Card>
				<CardContent className="space-y-3">
					<SectionHeader
						title="Tool usage"
						description="Calls per PTC tool. Expand a tool to see its sanitized PtcError codes."
						aside={
							<div className="flex flex-wrap items-center gap-2">
								<BouquetTabs value={tab} onChange={setTab} />
								{uncalled.length > 0 && (
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<Button variant="outline" size="sm">
												{uncalled.length} not called <ChevronDown className="size-4" />
											</Button>
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end" className="w-72">
											<DropdownMenuCheckboxItem
												checked={showUncalled}
												onCheckedChange={(checked) => setShowUncalled(checked === true)}
											>
												Show in table
											</DropdownMenuCheckboxItem>
											<div className="my-1 h-px bg-border" />
											{uncalled.map((t) => (
												<div key={t.name} className="flex justify-between gap-3 px-2 py-1 text-xs">
													<span className="font-mono">{t.name}</span>
													<span className="text-muted-foreground">{t.family}</span>
												</div>
											))}
										</DropdownMenuContent>
									</DropdownMenu>
								)}
							</div>
						}
					/>
					{codeFilter && (
						<div className="flex items-center gap-2 text-xs text-muted-foreground">
							Showing tools that returned
							<Button
								variant="secondary"
								size="sm"
								className="h-7 font-mono"
								title="Clear error code filter"
								onClick={() => setCodeFilter(null)}
							>
								{codeFilter} <X className="size-3" />
							</Button>
						</div>
					)}
					<DataTable
						columns={toolColumns}
						data={toolRows}
						searchColumn="tool"
						searchPlaceholder="Filter tools..."
						facetFilter={{
							column: 'family',
							label: 'All families',
							options: families.map((f) => ({ label: f, value: f })),
						}}
						defaultColumnVisibility={{ 'last called': false }}
						defaultSorting={[{ id: 'calls', desc: true }]}
						pageSize={50}
					/>
					<ErrorStrip codes={tabCodes} calls={tabCalls} active={codeFilter} onSelect={toggleCode} />
				</CardContent>
			</Card>
		</div>
	);
}
