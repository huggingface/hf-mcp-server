import { useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import type { ColumnDef } from '@tanstack/react-table';
import { Boxes, ChevronDown, ChevronRight, Code2, TriangleAlert, Users, X } from 'lucide-react';
import { bucketCounts, ptcErrorBucket } from '../../shared/ptc-metrics.js';
import type {
	PtcBouquet,
	PtcBouquetMetrics,
	PtcErrorBucket,
	PtcMetricsResponse,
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
								<Tabs value={tab} onValueChange={(value) => setTab(TOOL_TABS.find((t) => t === value) ?? 'all')}>
									<TabsList>
										{TOOL_TABS.map((t) => (
											<TabsTrigger key={t} value={t} className="px-3">
												{t === 'all' ? 'All' : t}
											</TabsTrigger>
										))}
									</TabsList>
								</Tabs>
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
