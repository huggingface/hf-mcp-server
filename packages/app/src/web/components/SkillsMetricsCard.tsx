import { useCallback, useMemo, useState } from 'react';
import type { KeyboardEvent, MouseEvent } from 'react';
import useSWR from 'swr';
import type { ColumnDef } from '@tanstack/react-table';
import { BookOpen, ChevronDown, Compass, Layers, TriangleAlert, Users, X } from 'lucide-react';
import {
	SKILL_METRIC_METHODS,
	type SkillMetricsProfile,
	type SkillMetricsProfileFilter,
	type SkillsClientMetrics,
	type SkillsLiveMetricsSnapshot,
	type SkillsMetricsFilters,
	type SkillsMetricsResponse,
	type SkillsSkillMetrics,
	type SkillsTimeBucket,
} from '../../shared/skills-metrics.js';
import { formatCompactNumber } from '../lib/dashboard-utils';
import {
	DEFAULT_SKILLS_FILTERS,
	hasActiveSkillsFilters,
	skillsMetricsFetcher,
	skillsMetricsUrl,
} from '../lib/skills-metrics';
import { cn } from '../lib/utils';
import { DataTable } from './data-table';
import { createSortableHeader } from './data-table-utils';
import { MetricTile, SectionHeader } from './DashboardPrimitives';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Card, CardContent } from './ui/card';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from './ui/dropdown-menu';
import { Input } from './ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { Tabs, TabsList, TabsTrigger } from './ui/tabs';

const CLIENT_ROW_LIMIT = 100;
const PROFILE_TABS: readonly SkillMetricsProfileFilter[] = ['all', 'legacy', 'ptc'];

const num = (value: number) => value.toLocaleString('en');
const pct = (part: number, total: number) => (total ? `${((part / total) * 100).toFixed(1)}%` : '—');
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

/** `YYYY-MM-DD HH:MM:SS UTC`. */
function when(value: number | null): string {
	return value === null ? 'Never / unavailable' : `${new Date(value).toISOString().slice(0, 19).replace('T', ' ')} UTC`;
}

/** HH:MM in UTC. */
function clock(value: number): string {
	return new Date(value).toISOString().slice(11, 16);
}

/** Relative to the server's snapshot time so the UI never mixes clocks. */
function ago(timestamp: number | null, now: number): string {
	if (timestamp === null) return '—';
	const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
	if (seconds < 60) return 'just now';
	if (seconds < 3600) return `${Math.floor(seconds / 60).toString()}m ago`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600).toString()}h ago`;
	return `${Math.floor(seconds / 86400).toString()}d ago`;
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

function AuthBar({
	anonymous,
	authenticated,
	className,
}: {
	anonymous: number;
	authenticated: number;
	className?: string;
}) {
	const total = anonymous + authenticated;
	return (
		<RatioBar
			className={className}
			parts={[
				{ value: anonymous, className: 'bg-slate-400' },
				{ value: authenticated, className: 'bg-blue-500' },
			]}
			title={`anon ${num(anonymous)} (${pct(anonymous, total)}) · token ${num(authenticated)} (${pct(authenticated, total)})`}
		/>
	);
}

function ProfileBadges({ profiles }: { profiles: SkillMetricsProfile[] }) {
	return (
		<>
			{profiles.map((profile) => (
				<Badge
					key={profile}
					variant="outline"
					className={cn(
						'font-mono text-[10px]',
						profile === 'ptc'
							? 'border-violet-200 bg-violet-50 text-violet-800 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-200'
							: 'border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-200'
					)}
				>
					{profile}
				</Badge>
			))}
		</>
	);
}

function Num({ value, muted }: { value: number; muted?: boolean }) {
	return <div className={cn('text-right tabular-nums', muted && !value && 'text-muted-foreground')}>{num(value)}</div>;
}

function numberColumn<T>(id: string, title: string, value: (row: T) => number): ColumnDef<T> {
	return {
		id,
		accessorFn: value,
		header: createSortableHeader(title, 'right'),
		cell: ({ row }) => <Num value={value(row.original)} muted />,
	};
}

function agoColumn<T>(id: string, title: string, value: (row: T) => number | null, now: number): ColumnDef<T> {
	return {
		id,
		accessorFn: (row) => value(row) ?? -1,
		header: createSortableHeader(title, 'right'),
		cell: ({ row }) => {
			const timestamp = value(row.original);
			return (
				<div className="text-right text-muted-foreground" title={timestamp === null ? undefined : when(timestamp)}>
					{ago(timestamp, now)}
				</div>
			);
		},
	};
}

/** Bar for activity counts, sized relative to the largest row (like PTC tool calls). */
function ShareCell({ value, max }: { value: number; max: number }) {
	return (
		<div className="relative ml-auto w-28 text-right tabular-nums">
			<div
				className="absolute inset-y-0 left-0 rounded-sm bg-emerald-500/15"
				style={{ width: `${(max ? (value / max) * 100 : 0).toString()}%` }}
			/>
			<span className={cn('relative px-1', !value && 'text-muted-foreground')}>{num(value)}</span>
		</div>
	);
}

function ProfileTabs({
	value,
	onChange,
}: {
	value: SkillMetricsProfileFilter;
	onChange?: (profile: SkillMetricsProfileFilter) => void;
}) {
	return (
		<Tabs value={value} onValueChange={(next) => onChange?.(PROFILE_TABS.find((tab) => tab === next) ?? 'all')}>
			<TabsList>
				{PROFILE_TABS.map((tab) => (
					<TabsTrigger key={tab} value={tab} className="px-3" disabled={!onChange}>
						{tab === 'all' ? 'All' : tab}
					</TabsTrigger>
				))}
			</TabsList>
		</Tabs>
	);
}

// ---------------------------------------------------------------------------------------------
// Activity over time

const ACTIVATION_SEGMENTS = [
	{
		key: 'skillDocumentReads',
		label: 'SKILL.md',
		fill: 'fill-emerald-500',
		text: 'text-emerald-600 dark:text-emerald-400',
	},
	{ key: 'getSuccesses', label: 'skills/get', fill: 'fill-violet-500', text: 'text-violet-600 dark:text-violet-400' },
	{ key: 'supportingFileReads', label: 'files', fill: 'fill-sky-500', text: 'text-sky-600 dark:text-sky-400' },
	{ key: 'failures', label: 'failures', fill: 'fill-red-600', text: 'text-red-600 dark:text-red-400' },
] as const;
const ACTIVITY_H = 76;
const LIST_H = 40;

function activationHeight(bucket: SkillsTimeBucket): number {
	return sum(ACTIVATION_SEGMENTS.map((segment) => bucket[segment.key]));
}

function resolution(bucketMs: number): string {
	return bucketMs >= 60 * 60_000 ? `${(bucketMs / 3_600_000).toString()}h` : `${(bucketMs / 60_000).toString()}m`;
}

function bucketLabel(bucket: SkillsTimeBucket): string {
	return `${clock(bucket.bucketStart)}–${clock(bucket.bucketEnd)} UTC`;
}

/** Stacked activation segments bottom-up (SKILL.md, skills/get, files, failures). */
function activationSegments(bucket: SkillsTimeBucket, scale: number) {
	let base = ACTIVITY_H;
	return ACTIVATION_SEGMENTS.map((segment) => {
		const h = bucket[segment.key] * scale;
		return { ...segment, h, y: (base -= h) };
	});
}

function Count({ label, value, className }: { label: string; value: number; className: string }) {
	return (
		<span className={value ? className : 'text-muted-foreground'}>
			{label} {num(value)}
		</span>
	);
}

/** Activations and discovery on independent scales, drawn like the PTC volume chart. */
function ActivityChart({ live }: { live: SkillsLiveMetricsSnapshot }) {
	const [hover, setHover] = useState<number | null>(null);
	const series = live.series;
	const n = Math.max(1, series.length);
	const maxActivation = Math.max(0, ...series.map(activationHeight));
	const maxList = Math.max(0, ...series.map((bucket) => bucket.listRequests));
	const activationScale = (ACTIVITY_H - 2) / Math.max(1, maxActivation);
	const listScale = (LIST_H - 2) / Math.max(1, maxList);
	const hovered = hover === null ? undefined : series[hover];
	const first = series[0];
	const ticks = first
		? [0, 0.25, 0.5, 0.75, 1].map((f) => first.bucketStart + f * (live.windowEnd - first.bucketStart))
		: [];
	// Uncovered buckets were not observed (process startup or retention); shade them rather than draw zero traffic.
	const leadingUncovered = series.findIndex((bucket) => !bucket.uncovered);
	const coveredFrom = leadingUncovered > 0 ? series[leadingUncovered] : undefined;
	const uncoveredRuns: [number, number][] = [];
	for (const [i, bucket] of series.entries()) {
		if (!bucket.uncovered) continue;
		const run = uncoveredRuns[uncoveredRuns.length - 1];
		if (run && run[1] === i) run[1] = i + 1;
		else uncoveredRuns.push([i, i + 1]);
	}
	const boundaries = uncoveredRuns.flat().filter((x) => x > 0 && x < n);

	const onMove = (event: MouseEvent<HTMLDivElement>) => {
		const rect = event.currentTarget.getBoundingClientRect();
		setHover(Math.min(n - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * n))));
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
		if (!step) return;
		event.preventDefault();
		setHover((current) => Math.min(n - 1, Math.max(0, current === null ? n - 1 : current + step)));
	};
	const overlays = (height: number) => (
		<>
			{uncoveredRuns.map(([start, end]) => (
				<rect key={start} x={start} y={0} width={end - start} height={height} className="fill-muted" />
			))}
			{boundaries.map((i) => (
				<line
					key={i}
					x1={i}
					x2={i}
					y1={0}
					y2={height}
					strokeDasharray="3 3"
					vectorEffect="non-scaling-stroke"
					className="stroke-muted-foreground/50"
				/>
			))}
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
		<>
			<div className="space-y-1">
				<div
					className="cursor-crosshair space-y-1 rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
					data-buckets={series.length}
					tabIndex={0}
					aria-label="Skills activity per bucket; use arrow keys for bucket detail"
					onMouseMove={onMove}
					onMouseLeave={() => setHover(null)}
					onKeyDown={onKeyDown}
					onBlur={() => setHover(null)}
				>
					<div className="pointer-events-none flex justify-between text-[10px] text-muted-foreground tabular-nums">
						<span>Activations &amp; file reads · max {num(maxActivation)}</span>
						<span className="flex gap-2">
							{ACTIVATION_SEGMENTS.map((segment) => (
								<span key={segment.key} className={segment.text}>
									■ {segment.label}
								</span>
							))}
						</span>
					</div>
					<div className="relative border-b">
						<svg {...svgProps(ACTIVITY_H, 'Activations and file reads per bucket')}>
							{overlays(ACTIVITY_H)}
							{series.map((bucket, i) => (
								<g key={bucket.bucketStart}>
									<title>{`${bucketLabel(bucket)}: ${num(bucket.activations)} activations, ${num(bucket.listRequests)} skills/list`}</title>
									{activationSegments(bucket, activationScale).map((segment) =>
										segment.h > 0 ? (
											<rect
												key={segment.key}
												x={i + 0.1}
												y={segment.y}
												width={0.8}
												height={segment.h}
												className={segment.fill}
											/>
										) : null
									)}
								</g>
							))}
						</svg>
						{coveredFrom && (
							<span
								className={cn(
									'pointer-events-none absolute -translate-y-1/2 px-1 text-[10px] whitespace-nowrap text-muted-foreground',
									leadingUncovered / n > 0.15 && '-translate-x-full'
								)}
								style={{ left: `${((leadingUncovered / n) * 100).toString()}%`, top: ACTIVITY_H / 2 }}
							>
								no data before {clock(coveredFrom.bucketStart)}
							</span>
						)}
					</div>
					<div className="pointer-events-none flex justify-between text-[10px] text-muted-foreground tabular-nums">
						<span>Discovery — skills/list · max {num(maxList)}</span>
						<span className="text-slate-500">■ skills/list (own scale)</span>
					</div>
					<div className="relative border-b">
						<svg {...svgProps(LIST_H, 'skills/list requests per bucket')}>
							{overlays(LIST_H)}
							{series.map((bucket, i) =>
								bucket.listRequests ? (
									<rect
										key={bucket.bucketStart}
										x={i + 0.1}
										y={LIST_H - bucket.listRequests * listScale}
										width={0.8}
										height={bucket.listRequests * listScale}
										className="fill-slate-400"
									/>
								) : null
							)}
						</svg>
					</div>
				</div>
				<div className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
					{ticks.map((ms, i) => (
						<span key={i}>{i === ticks.length - 1 ? 'now' : clock(ms)}</span>
					))}
				</div>
			</div>
			<div className="flex min-h-5 flex-wrap gap-x-3 text-xs tabular-nums" aria-live="polite">
				{hovered ? (
					<>
						<span className="font-medium">{bucketLabel(hovered)}</span>
						{hovered.uncovered ? (
							<span className="text-muted-foreground">Not covered (before process start or retention)</span>
						) : (
							<>
								{ACTIVATION_SEGMENTS.map((segment) => (
									<Count
										key={segment.key}
										label={segment.label}
										value={hovered[segment.key]}
										className={segment.text}
									/>
								))}
								<Count
									label="skills/list"
									value={hovered.listRequests}
									className="text-slate-600 dark:text-slate-300"
								/>
							</>
						)}
					</>
				) : (
					<span className="text-muted-foreground">Hover for {resolution(live.bucketMs)} bucket detail</span>
				)}
			</div>
		</>
	);
}

// ---------------------------------------------------------------------------------------------
// Skill activations

interface SkillRow extends SkillsSkillMetrics {
	maxActivations: number;
}

function skillColumns(now: number): ColumnDef<SkillRow>[] {
	return [
		{
			id: 'skill',
			accessorFn: (row) => `${row.name} ${row.skillPath}`,
			header: createSortableHeader('Skill'),
			cell: ({ row }) => {
				const skill = row.original;
				return (
					<div className="min-w-0 max-w-80 space-y-1 whitespace-normal" title={skill.description || undefined}>
						<div className="flex flex-wrap items-center gap-1.5">
							<span className="font-mono text-xs font-medium">{skill.name}</span>
							<ProfileBadges profiles={skill.profiles} />
							{skill.inCatalog === false && (
								<Badge variant="outline" className="text-[10px] text-muted-foreground">
									retired
								</Badge>
							)}
							{skill.requiresCapabilities.map((capability) => (
								<Badge
									key={capability}
									variant="outline"
									className="border-amber-200 bg-amber-50 text-[10px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
								>
									{capability}
								</Badge>
							))}
						</div>
						{skill.skillPath !== skill.name && (
							<div className="font-mono text-[11px] text-muted-foreground">{skill.skillPath}</div>
						)}
					</div>
				);
			},
		},
		{
			id: 'activations',
			accessorKey: 'activations',
			header: createSortableHeader('Activations', 'right'),
			cell: ({ row }) => <ShareCell value={row.original.activations} max={row.original.maxActivations} />,
		},
		numberColumn<SkillRow>('skill.md reads', 'SKILL.md reads', (row) => row.skillDocumentReads),
		numberColumn<SkillRow>('skills/get', 'skills/get', (row) => row.getRequests),
		numberColumn<SkillRow>('ref reads', 'Ref reads', (row) => row.supportingFileReads),
		numberColumn<SkillRow>('clients', 'Clients', (row) => row.distinctClients),
		numberColumn<SkillRow>('failures', 'Failures', (row) => row.failures),
		agoColumn<SkillRow>('last activated', 'Last activated', (row) => row.lastActivatedAt, now),
	];
}

function SkillActivationsCard({
	live,
	onProfileChange,
}: {
	live: SkillsLiveMetricsSnapshot;
	onProfileChange?: (profile: SkillMetricsProfileFilter) => void;
}) {
	const [showUnactivated, setShowUnactivated] = useState(false);
	const columns = useMemo(() => skillColumns(live.generatedAt), [live.generatedAt]);
	const unactivated = live.bySkill.filter((skill) => skill.activations === 0);
	const visible = live.bySkill.filter((skill) => showUnactivated || skill.activations > 0);
	const maxActivations = Math.max(0, ...visible.map((skill) => skill.activations));
	const rows = visible.map((skill) => ({ ...skill, maxActivations }));
	return (
		<Card>
			<CardContent className="space-y-3">
				<SectionHeader
					title="Skill activations"
					description="Per catalog skill: activations are successful SKILL.md reads plus successful skills/get. Only skills in the server catalog are attributed; other paths are never stored."
					aside={
						<div className="flex flex-wrap items-center gap-2">
							<ProfileTabs value={live.filters.profile ?? 'all'} onChange={onProfileChange} />
							{unactivated.length > 0 && (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button variant="outline" size="sm">
											{unactivated.length} not activated <ChevronDown className="size-4" />
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="max-h-96 w-80 overflow-auto">
										<DropdownMenuCheckboxItem
											checked={showUnactivated}
											onCheckedChange={(checked) => setShowUnactivated(checked === true)}
										>
											Show in table
										</DropdownMenuCheckboxItem>
										<div className="my-1 h-px bg-border" />
										{unactivated.map((skill) => (
											<div key={skill.skillPath} className="flex items-center justify-between gap-3 px-2 py-1 text-xs">
												<span className="truncate font-mono">{skill.name}</span>
												<span className="flex shrink-0 gap-1">
													<ProfileBadges profiles={skill.profiles} />
												</span>
											</div>
										))}
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</div>
					}
				/>
				{live.bySkill.length === 0 ? (
					<p className="text-sm text-muted-foreground">
						No catalog skills are registered with live metrics yet. The Skills catalog loads on first demand, so
						per-skill rows appear once it has loaded.
					</p>
				) : (
					<>
						<p className="text-xs text-muted-foreground tabular-nums">
							{num(live.bySkill.length - unactivated.length)}/{num(live.bySkill.length)} skills activated in this window
							{live.unmatchedSkillRequests > 0
								? ` · ${num(live.unmatchedSkillRequests)} requests not attributable to a catalog skill`
								: ''}
						</p>
						<DataTable
							columns={columns}
							data={rows}
							searchColumn="skill"
							searchPlaceholder="Filter skills..."
							defaultSorting={[{ id: 'activations', desc: true }]}
							pageSize={50}
						/>
					</>
				)}
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------------------------
// Clients

function clientColumns(now: number, onClientFilter?: (client: string) => void): ColumnDef<SkillsClientMetrics>[] {
	return [
		{
			id: 'client',
			accessorFn: (row) => (row.version ? `${row.name}@${row.version}` : row.name),
			header: createSortableHeader('Client'),
			cell: ({ row }) => {
				const { name, version } = row.original;
				const label = (
					<>
						{name || 'Unknown client'}
						{version && <span className="text-muted-foreground">@{version}</span>}
					</>
				);
				return onClientFilter && name ? (
					<button
						type="button"
						className="max-w-72 truncate text-left font-mono text-xs hover:underline"
						title="Filter the dashboard to this client"
						onClick={() => onClientFilter(name)}
					>
						{label}
					</button>
				) : (
					<span className="max-w-72 truncate font-mono text-xs">{label}</span>
				);
			},
		},
		{
			id: 'profile',
			accessorFn: (row) => row.profiles.join(','),
			header: createSortableHeader('Profile'),
			cell: ({ row }) => (
				<div className="flex gap-1">
					<ProfileBadges profiles={row.original.profiles} />
				</div>
			),
		},
		numberColumn<SkillsClientMetrics>('activations', 'Activations', (row) => row.activations),
		numberColumn<SkillsClientMetrics>('skill.md', 'SKILL.md', (row) => row.skillDocumentReads),
		numberColumn<SkillsClientMetrics>('skills/get', 'skills/get', (row) => row.getRequests),
		numberColumn<SkillsClientMetrics>('ref reads', 'Ref reads', (row) => row.supportingFileReads),
		numberColumn<SkillsClientMetrics>('skills/list', 'skills/list', (row) => row.listRequests),
		{
			id: 'auth',
			accessorFn: (row) => (row.requests ? row.anonymousRequests / row.requests : 0),
			header: createSortableHeader('Auth (anon/token)'),
			cell: ({ row }) => (
				<AuthBar
					className="w-28"
					anonymous={row.original.anonymousRequests}
					authenticated={row.original.authenticatedRequests}
				/>
			),
		},
		numberColumn<SkillsClientMetrics>('failures', 'Failures', (row) => row.failures),
		agoColumn<SkillsClientMetrics>('last seen', 'Last seen', (row) => row.lastSeen, now),
	];
}

function topClients(clients: SkillsClientMetrics[]): SkillsClientMetrics[] {
	return [...clients]
		.sort((a, b) => b.activations - a.activations || b.requests - a.requests)
		.slice(0, CLIENT_ROW_LIMIT);
}

function ClientsCard({
	live,
	onClientFilter,
}: {
	live: SkillsLiveMetricsSnapshot;
	onClientFilter?: (client: string) => void;
}) {
	const [view, setView] = useState<'listing' | 'non-listing'>('listing');
	const columns = useMemo(() => clientColumns(live.generatedAt, onClientFilter), [live.generatedAt, onClientFilter]);
	const source = view === 'listing' ? live.byClient : live.nonListingClients;
	const rows = topClients(source);
	return (
		<Card>
			<CardContent className="space-y-3">
				<SectionHeader
					title="Clients"
					description={`${
						view === 'listing'
							? `Clients that have called skills/list (in the retained ledger), top ${CLIENT_ROW_LIMIT} by activations then requests.${
									live.nonListingClientRequests > 0
										? ` ${live.nonListingClientRequests} matching requests from clients that never listed are excluded.`
										: ''
								}`
							: `Clients with matching requests that never called skills/list (e.g. resource scanners), top ${CLIENT_ROW_LIMIT}.${
									live.nonListingClientRequests > 0 ? ` ${live.nonListingClientRequests} matching requests total.` : ''
								}`
					}${
						live.clientOverflowRequests > 0
							? ` ${live.clientOverflowRequests} requests exceeded the client registry bound and are unattributed.`
							: ''
					} Names and versions are self-reported, not verified identities.`}
					aside={
						<Tabs value={view} onValueChange={(value) => setView(value === 'non-listing' ? 'non-listing' : 'listing')}>
							<TabsList>
								<TabsTrigger value="listing" className="px-3">
									Skills clients ({live.byClient.length})
								</TabsTrigger>
								<TabsTrigger value="non-listing" className="px-3">
									Non-listing readers ({live.nonListingClients.length})
								</TabsTrigger>
							</TabsList>
						</Tabs>
					}
				/>
				{rows.length ? (
					<DataTable
						key={view}
						columns={columns}
						data={rows}
						searchColumn="client"
						searchPlaceholder="Filter clients..."
						defaultSorting={[{ id: 'activations', desc: true }]}
					/>
				) : (
					<p className="text-sm text-muted-foreground">No matching clients.</p>
				)}
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------------------------
// Methods + catalog health

function MethodsCard({ live }: { live: SkillsLiveMetricsSnapshot }) {
	return (
		<Card>
			<CardContent className="space-y-3">
				<SectionHeader title="Methods" description="Counts for the selected filters." />
				<Table>
					<TableHeader>
						<TableRow>
							<TableHead>Method</TableHead>
							<TableHead className="text-right">Requests</TableHead>
							<TableHead className="text-right">Successes</TableHead>
							<TableHead className="text-right">Failures</TableHead>
							<TableHead className="text-right">Activations</TableHead>
							<TableHead className="text-right">Last seen</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{live.byMethod.map((row) => (
							<TableRow key={row.method}>
								<TableCell className="font-mono text-xs">{row.method}</TableCell>
								<TableCell>
									<Num value={row.requests} muted />
								</TableCell>
								<TableCell>
									<Num value={row.successes} muted />
								</TableCell>
								<TableCell className={cn(row.failures > 0 && 'text-red-600 dark:text-red-400')}>
									<Num value={row.failures} muted />
								</TableCell>
								<TableCell>
									<Num value={row.activations} muted />
								</TableCell>
								<TableCell className="text-right text-muted-foreground" title={when(row.lastSeen)}>
									{ago(row.lastSeen, live.generatedAt)}
								</TableCell>
							</TableRow>
						))}
					</TableBody>
				</Table>
			</CardContent>
		</Card>
	);
}

function CatalogHealthCard({ metrics }: { metrics: SkillsMetricsResponse }) {
	const { snapshot } = metrics;
	return (
		<Card>
			<CardContent className="space-y-3">
				<SectionHeader
					title="Catalog health"
					description={
						metrics.workerSnapshots && metrics.workerSnapshots.length > 0
							? 'Cluster-aggregated catalog health across workers; bucket files alone do not establish that Skills are enabled.'
							: 'Process-local catalog snapshot; bucket files alone do not establish that Skills are enabled.'
					}
				/>
				<dl className="grid grid-cols-2 gap-x-6 gap-y-3 lg:grid-cols-4">
					{[
						['State', snapshot.state],
						['Snapshot skills', num(snapshot.skillCount)],
						['Snapshot resources', num(snapshot.resourceCount)],
						['Consecutive refresh failures', num(snapshot.refreshFailures)],
						['Last loaded', when(snapshot.loadedAt)],
						['Last attempt', when(snapshot.lastAttemptAt)],
						['Last failure', when(snapshot.lastFailureAt)],
						['Next refresh / retry eligible', when(snapshot.nextRefreshAt)],
						['Remaining freshness', `${Math.ceil(snapshot.remainingTtlMs / 1000).toString()} s`],
						['Refreshing', snapshot.refreshing ? 'Yes' : 'No'],
						['Serving previous snapshot', snapshot.servingPreviousSnapshot ? 'Yes' : 'No'],
					].map(([label, value]) => (
						<div key={label} className="min-w-0">
							<dt className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">{label}</dt>
							<dd className="mt-1 text-sm font-medium break-words tabular-nums">{value}</dd>
						</div>
					))}
				</dl>
				{snapshot.warning ? (
					<p
						role="note"
						className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
					>
						{snapshot.warning}
					</p>
				) : null}
				{metrics.workerSnapshots && metrics.workerSnapshots.length > 0 ? (
					<div className="space-y-2 border-t pt-3">
						<p className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
							Per-worker catalog state
						</p>
						<Table className="min-w-[760px]">
							<TableHeader>
								<TableRow>
									<TableHead>Worker</TableHead>
									<TableHead className="text-right">PID</TableHead>
									<TableHead>State</TableHead>
									<TableHead className="text-right">Skills</TableHead>
									<TableHead className="text-right">Resources</TableHead>
									<TableHead className="text-right">Refresh failures</TableHead>
									<TableHead>Last loaded</TableHead>
									<TableHead>Status / warning</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{metrics.workerSnapshots.map((worker) => (
									<TableRow key={worker.workerId}>
										<TableCell className="font-mono text-xs">w{worker.workerId}</TableCell>
										<TableCell className="text-right font-mono text-xs tabular-nums">{worker.pid}</TableCell>
										<TableCell>{worker.snapshot.state}</TableCell>
										<TableCell>
											<Num value={worker.snapshot.skillCount} />
										</TableCell>
										<TableCell>
											<Num value={worker.snapshot.resourceCount} />
										</TableCell>
										<TableCell>
											<Num value={worker.snapshot.refreshFailures} muted />
										</TableCell>
										<TableCell className="text-muted-foreground tabular-nums">
											{when(worker.snapshot.loadedAt)}
										</TableCell>
										<TableCell className={cn(worker.stale && 'text-amber-600 dark:text-amber-400')}>
											{worker.stale ? 'stale heartbeat' : (worker.snapshot.warning ?? '—')}
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					</div>
				) : null}
				<p className="text-xs text-muted-foreground">
					Refreshes and retries are demand-driven, not scheduled background tasks. Catalog health is not affected by the
					activity filters.
				</p>
			</CardContent>
		</Card>
	);
}

// ---------------------------------------------------------------------------------------------
// Live sections

function LiveSections({
	metrics,
	live,
	onClientFilter,
	onProfileChange,
}: {
	metrics: SkillsMetricsResponse;
	live: SkillsLiveMetricsSnapshot;
	onClientFilter?: (client: string) => void;
	onProfileChange?: (profile: SkillMetricsProfileFilter) => void;
}) {
	const { snapshot } = metrics;
	const { totals, retention } = live;
	const profile = live.filters.profile ?? 'all';
	const currentCatalogSkills = live.bySkill.filter((skill) => skill.inCatalog !== false);
	const activatedCurrentSkills = currentCatalogSkills.filter((skill) => skill.activations > 0).length;
	const retiredSkillCount = live.bySkill.length - currentCatalogSkills.length;
	const catalogLoaded = snapshot.loadedAt !== null || currentCatalogSkills.length > 0;
	const SKILLS_TRACKED_CAP = 256;
	const catalogCapped = snapshot.skillCount > SKILLS_TRACKED_CAP;
	const catalogTone =
		snapshot.state === 'degraded' || snapshot.state === 'unavailable'
			? 'red'
			: snapshot.state === 'stale' || snapshot.warning
				? 'amber'
				: 'blue';
	return (
		<>
			<div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
				<MetricTile
					label="Skill activations"
					value={formatCompactNumber(totals.activations)}
					detail={`SKILL.md reads ${num(totals.skillDocumentReads)} · skills/get ${num(totals.getSuccesses)} · supporting files ${num(totals.supportingFileReads)}`}
					icon={<BookOpen className="size-4" />}
					tone="green"
				/>
				<MetricTile
					label="Discovery (skills/list)"
					value={formatCompactNumber(totals.listRequests)}
					detail={
						<div className="space-y-1.5">
							{totals.requests > 0 && (
								<>
									<AuthBar
										className="mt-1 w-44 max-w-full"
										anonymous={totals.anonymousRequests}
										authenticated={totals.authenticatedRequests}
									/>
									<div>
										anon {pct(totals.anonymousRequests, totals.requests)} · token{' '}
										{pct(totals.authenticatedRequests, totals.requests)}
									</div>
								</>
							)}
							<div>{totals.requestsPerMinute.toFixed(2)} req/min avg (not instantaneous)</div>
						</div>
					}
					icon={<Compass className="size-4" />}
					tone="violet"
				/>
				<MetricTile
					label="Catalog coverage"
					value={catalogLoaded ? `${activatedCurrentSkills}/${currentCatalogSkills.length}` : '—'}
					detail={`Catalog ${snapshot.state} · ${num(snapshot.skillCount)} skills · ${num(snapshot.resourceCount)} resources${
						catalogCapped ? ` (tracking up to ${num(SKILLS_TRACKED_CAP)})` : ''
					}${retiredSkillCount > 0 ? ` · ${num(retiredSkillCount)} retired` : ''}`}
					icon={<Layers className="size-4" />}
					tone={catalogTone}
				/>
				<MetricTile
					label="Clients & outcomes"
					value={formatCompactNumber(live.byClient.length)}
					detail={
						<>
							<div>
								skills/list clients
								{live.nonListingClientRequests > 0
									? ` · ${num(live.nonListingClientRequests)} non-listing requests`
									: ''}
							</div>
							<div className="tabular-nums">
								successes {num(totals.successes)} ·{' '}
								<span className={cn(totals.failures > 0 && 'font-semibold text-destructive')}>
									failures {num(totals.failures)}
								</span>
							</div>
						</>
					}
					icon={totals.failures > 0 ? <TriangleAlert className="size-4" /> : <Users className="size-4" />}
					tone={totals.failures > 0 ? 'red' : 'neutral'}
				/>
			</div>

			<Card>
				<CardContent className="space-y-3">
					<SectionHeader
						title="Activity over time"
						description={`Last ${live.filters.window}${profile === 'all' ? '' : ` (${profile})`}: ${num(totals.activations)} activations · ${num(totals.listRequests)} skills/list · ${num(totals.failures)} failures · ${num(totals.requests)} requests. Activations and discovery use independent scales.`}
						aside={
							retention.truncated ? (
								<Badge
									variant="outline"
									className="border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
									title={`Coverage available since ${when(retention.availableSince)}`}
								>
									Truncated coverage
								</Badge>
							) : null
						}
					/>
					{totals.requests === 0 && (
						<p role="status" className="text-sm text-muted-foreground">
							No events match these filters in the available live window.
						</p>
					)}
					<ActivityChart live={live} />
					<div className="space-y-1 border-t pt-3 text-xs text-muted-foreground tabular-nums">
						<p>
							{resolution(live.bucketMs)} buckets, UTC; events are coalesced per minute and edge buckets may be partial.
							{retention.truncated
								? ` Truncated coverage: the window starts before data available since ${when(retention.availableSince)}; shaded buckets were not observed (process startup or retention), not zero traffic.`
								: ''}
						</p>
						<p>
							Retained (before filters): {num(retention.retainedEvents)} events in {num(retention.retainedBuckets)}/
							{num(retention.maxBuckets)} minute buckets; {num(retention.trackedClients)}/{num(retention.maxClients)}{' '}
							clients tracked; maximum age {retention.maxAgeMs / 3_600_000}h. Process-lifetime capacity evictions:{' '}
							{retention.capacityEvictions} (attribution folded, counts kept); expired events: {retention.expiredEvents}
							.
						</p>
					</div>
				</CardContent>
			</Card>

			<SkillActivationsCard live={live} onProfileChange={onProfileChange} />
			<ClientsCard live={live} onClientFilter={onClientFilter} />
			<MethodsCard live={live} />
		</>
	);
}

export function SkillsMetricsSnapshot({
	metrics,
	onClientFilter,
	onProfileChange,
}: {
	metrics: SkillsMetricsResponse;
	onClientFilter?: (client: string) => void;
	onProfileChange?: (profile: SkillMetricsProfileFilter) => void;
}) {
	const { live } = metrics;
	return (
		<>
			{!metrics.supported ? (
				<Card>
					<CardContent>
						<p role="status" className="text-sm text-muted-foreground">
							Live Skills metrics are unsupported on {metrics.transport}. {metrics.unsupportedReason} Unavailable
							metrics do not mean zero activity.
						</p>
					</CardContent>
				</Card>
			) : !live ? (
				<p role="status" className="text-sm text-muted-foreground">
					Live Skills metrics are unavailable.
				</p>
			) : (
				<LiveSections metrics={metrics} live={live} onClientFilter={onClientFilter} onProfileChange={onProfileChange} />
			)}
			<CatalogHealthCard metrics={metrics} />
		</>
	);
}

const WINDOWS: readonly SkillsMetricsFilters['window'][] = ['15m', '1h', '24h'];

/** Styled like the DataTable facet filter so the toolbar matches the tables below. */
function FilterSelect<T extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: T;
	options: readonly (readonly [T, string])[];
	onChange: (value: T) => void;
}) {
	return (
		<select
			aria-label={label}
			className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 sm:w-auto sm:min-w-40"
			value={value}
			onChange={(event) => {
				const match = options.find(([option]) => option === event.target.value);
				if (match) onChange(match[0]);
			}}
		>
			{options.map(([option, text]) => (
				<option key={option} value={option}>
					{text}
				</option>
			))}
		</select>
	);
}

/** Mounted only in the active Skills tab; no background polling from other tabs. */
export function SkillsMetricsCard() {
	const [filters, setFilters] = useState<SkillsMetricsFilters>(DEFAULT_SKILLS_FILTERS);
	const { data, error, mutate } = useSWR<SkillsMetricsResponse>(skillsMetricsUrl(filters), skillsMetricsFetcher, {
		refreshInterval: 5000,
		keepPreviousData: false,
		revalidateOnFocus: true,
		revalidateOnReconnect: true,
	});
	const update = useCallback(
		(patch: Partial<SkillsMetricsFilters>) => setFilters((current) => ({ ...current, ...patch })),
		[]
	);
	const filterClient = useCallback((client: string) => update({ client: client.slice(0, 128) }), [update]);
	const filterProfile = useCallback((profile: SkillMetricsProfileFilter) => update({ profile }), [update]);
	return (
		<div className="space-y-4">
			<div className="flex flex-col gap-2 lg:flex-row lg:items-center">
				<Input
					className="w-full lg:max-w-sm"
					maxLength={128}
					aria-label="Client name or version"
					placeholder="Filter by client name or version..."
					value={filters.client}
					onChange={(event) => update({ client: event.target.value })}
				/>
				<FilterSelect
					label="Method"
					value={filters.method}
					options={[['all', 'All methods'], ...SKILL_METRIC_METHODS.map((method) => [method, method] as const)]}
					onChange={(method) => update({ method })}
				/>
				<FilterSelect
					label="Outcome"
					value={filters.outcome}
					options={[
						['all', 'All outcomes'],
						['success', 'Success'],
						['failure', 'Failure'],
					]}
					onChange={(outcome) => update({ outcome })}
				/>
				{hasActiveSkillsFilters(filters) && (
					<Button variant="secondary" size="sm" className="h-9" onClick={() => setFilters(DEFAULT_SKILLS_FILTERS)}>
						Clear filters <X className="size-3" />
					</Button>
				)}
				<div className="flex flex-wrap items-center gap-2 lg:ml-auto">
					<ProfileTabs value={filters.profile ?? 'all'} onChange={filterProfile} />
					<Tabs
						value={filters.window}
						onValueChange={(value) => update({ window: WINDOWS.find((window) => window === value) ?? '1h' })}
					>
						<TabsList aria-label="Window">
							{WINDOWS.map((window) => (
								<TabsTrigger key={window} value={window} className="px-2.5">
									{window}
								</TabsTrigger>
							))}
						</TabsList>
					</Tabs>
				</div>
			</div>
			{error && (
				<div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
					Failed to load Skills metrics.{' '}
					{data ? 'Showing the last successful response; it may be stale.' : 'No metrics available.'}
					<Button variant="outline" size="sm" onClick={() => void mutate()}>
						Retry
					</Button>
				</div>
			)}
			{!data && !error && (
				<p role="status" className="text-sm text-muted-foreground">
					Loading Skills metrics…
				</p>
			)}
			{data && <SkillsMetricsSnapshot metrics={data} onClientFilter={filterClient} onProfileChange={filterProfile} />}
			<p className="text-xs text-muted-foreground">
				Bounded, process-local live activity since restart—not historical analytics; polls every 5 seconds while this
				tab is open. Client name and version are self-reported, not identities. File retrieval does not prove a skill
				was used, executed, or fully installed.
			</p>
		</div>
	);
}
