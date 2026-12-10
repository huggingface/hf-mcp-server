import { useCallback, useMemo, useState, type ReactNode } from 'react';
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

function when(value: number | null): string {
	return value === null ? 'Never / unavailable' : new Date(value).toISOString();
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
				className="absolute inset-y-0 left-0 rounded-sm bg-emerald-500/70 opacity-30"
				style={{ width: `${(max ? (value / max) * 100 : 0).toString()}%` }}
			/>
			<span className={cn('relative px-1', !value && 'text-muted-foreground')}>{num(value)}</span>
		</div>
	);
}

// ---------------------------------------------------------------------------------------------
// Activity over time

const ACTIVATION_SEGMENTS = [
	{ key: 'skillDocumentReads', label: 'SKILL.md reads', className: 'bg-emerald-500' },
	{ key: 'getSuccesses', label: 'skills/get', className: 'bg-violet-500' },
	{ key: 'supportingFileReads', label: 'Supporting file reads', className: 'bg-sky-500' },
	{ key: 'failures', label: 'Failures', className: 'bg-red-500/85' },
] as const;

function activationHeight(bucket: SkillsTimeBucket): number {
	return sum(ACTIVATION_SEGMENTS.map((segment) => bucket[segment.key]));
}

function bucketLabel(bucket: SkillsTimeBucket): string {
	return `${clock(bucket.bucketStart)}–${clock(bucket.bucketEnd)} UTC`;
}

function ActivityChart({ live }: { live: SkillsLiveMetricsSnapshot }) {
	const [active, setActive] = useState<number | null>(null);
	const series = live.series;
	const maxActivation = Math.max(1, ...series.map(activationHeight));
	const maxList = Math.max(1, ...series.map((bucket) => bucket.listRequests));
	const selected = active === null ? undefined : series[active];
	const shown = selected ?? live.totals;
	const resolution = live.bucketMs >= 60 * 60_000 ? `${live.bucketMs / 3_600_000}h` : `${live.bucketMs / 60_000}m`;
	const ticks =
		series.length > 1
			? [0, 0.25, 0.5, 0.75, 1].map((fraction) => Math.round(fraction * (series.length - 1)))
			: series.length === 1
				? [0]
				: [];

	const column = (bucket: SkillsTimeBucket, index: number, children: ReactNode) => (
		<div
			key={bucket.bucketStart}
			className={cn(
				'relative flex min-w-0 flex-1 flex-col-reverse',
				bucket.uncovered && 'rounded-[2px] border border-dashed border-muted-foreground/30 bg-muted/40',
				active === index && 'bg-foreground/5'
			)}
			onMouseEnter={() => setActive(index)}
		>
			{children}
		</div>
	);

	return (
		<div className="space-y-2">
			<div
				className="flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-lg border bg-muted/30 px-3 py-2 text-xs"
				aria-live="polite"
			>
				<span className="font-medium">
					{selected ? bucketLabel(selected) : `Window total (${live.filters.window})`}
					{selected?.uncovered ? ' · not covered (before process start)' : ''}
				</span>
				{[
					['SKILL.md reads', shown.skillDocumentReads, 'bg-emerald-500'],
					['skills/get', shown.getSuccesses, 'bg-violet-500'],
					['supporting files', shown.supportingFileReads, 'bg-sky-500'],
					['skills/list', shown.listRequests, 'bg-slate-400'],
					['failures', shown.failures, 'bg-red-500/85'],
				].map(([label, value, swatch]) => (
					<span key={label} className="inline-flex items-center gap-1.5 tabular-nums">
						<span className={cn('inline-block size-2 rounded-sm', swatch)} />
						<span className="text-muted-foreground">{label}</span> {num(Number(value))}
					</span>
				))}
			</div>
			<div onMouseLeave={() => setActive(null)} onBlur={() => setActive(null)}>
				<div className="flex items-center justify-between text-[11px] text-muted-foreground">
					<span>Activations &amp; file reads</span>
					<span className="tabular-nums">max {num(maxActivation)} / bucket</span>
				</div>
				<div className="flex h-28 items-stretch gap-px border-b" role="group" aria-label="Activations and file reads">
					{series.map((bucket, index) =>
						column(
							bucket,
							index,
							<>
								{ACTIVATION_SEGMENTS.map((segment) =>
									bucket[segment.key] ? (
										<div
											key={segment.key}
											className={segment.className}
											style={{ height: `${((bucket[segment.key] / maxActivation) * 100).toString()}%` }}
										/>
									) : null
								)}
								<button
									type="button"
									className="absolute inset-0 focus-visible:outline-2 focus-visible:outline-ring"
									aria-label={`${bucketLabel(bucket)}: ${num(bucket.activations)} activations, ${num(bucket.listRequests)} skills/list`}
									onFocus={() => setActive(index)}
								/>
							</>
						)
					)}
				</div>
				<div className="mt-1.5 flex items-center justify-between text-[11px] text-muted-foreground">
					<span>Discovery — skills/list</span>
					<span className="tabular-nums">max {num(maxList)} / bucket</span>
				</div>
				<div className="flex h-10 items-stretch gap-px border-b" aria-hidden="true">
					{series.map((bucket, index) =>
						column(
							bucket,
							index,
							bucket.listRequests ? (
								<div
									className="bg-slate-400/70 dark:bg-slate-500/70"
									style={{ height: `${((bucket.listRequests / maxList) * 100).toString()}%` }}
								/>
							) : null
						)
					)}
				</div>
				<div className="relative mt-1 h-4 text-[11px] text-muted-foreground tabular-nums">
					{ticks.map((index, i) => {
						const bucket = series[index];
						if (!bucket) return null;
						const last = i === ticks.length - 1 && ticks.length > 1;
						return (
							<span
								key={`${String(i)}-${String(index)}`}
								className="absolute"
								style={{
									left: `${((index + 0.5) / series.length) * 100}%`,
									transform: i === 0 ? 'none' : last ? 'translateX(-100%)' : 'translateX(-50%)',
								}}
							>
								{last ? `${clock(live.windowEnd)} now` : clock(bucket.bucketStart)}
							</span>
						);
					})}
				</div>
			</div>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
				{ACTIVATION_SEGMENTS.map((segment) => (
					<span key={segment.key} className="inline-flex items-center gap-1.5">
						<span className={cn('inline-block size-2 rounded-sm', segment.className)} />
						{segment.label}
					</span>
				))}
				<span className="inline-flex items-center gap-1.5">
					<span className="inline-block size-2 rounded-sm bg-slate-400/70" />
					skills/list (own scale)
				</span>
				<span className="inline-flex items-center gap-1.5">
					<span className="inline-block size-2 rounded-sm border border-dashed border-muted-foreground/50 bg-muted/40" />
					Not covered (before process start)
				</span>
			</div>
			<p className="text-[11px] text-muted-foreground">
				{resolution} buckets, UTC; events are coalesced per minute and edge buckets may be partial. Hover or focus a
				bucket for exact counts.
			</p>
		</div>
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
	const profile = live.filters.profile ?? 'all';
	return (
		<Card>
			<CardContent className="space-y-3">
				<SectionHeader
					title="Skill activations"
					description="Per catalog skill: activations are successful SKILL.md reads plus successful skills/get. Only skills in the server catalog are attributed; other paths are never stored."
					aside={
						<div className="flex flex-wrap items-center gap-2">
							<Tabs
								value={profile}
								onValueChange={(value) => onProfileChange?.(PROFILE_TABS.find((tab) => tab === value) ?? 'all')}
							>
								<TabsList>
									{PROFILE_TABS.map((tab) => (
										<TabsTrigger key={tab} value={tab} className="px-3" disabled={!onProfileChange}>
											{tab === 'all' ? 'All' : tab}
										</TabsTrigger>
									))}
								</TabsList>
							</Tabs>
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
				<dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
					{[
						['State', snapshot.state],
						['Snapshot skills', snapshot.skillCount],
						['Snapshot resources', snapshot.resourceCount],
						['Last loaded (UTC)', when(snapshot.loadedAt)],
						['Last attempt (UTC)', when(snapshot.lastAttemptAt)],
						['Last failure (UTC)', when(snapshot.lastFailureAt)],
						['Next refresh / retry eligible (UTC)', when(snapshot.nextRefreshAt)],
						['Remaining freshness', `${Math.ceil(snapshot.remainingTtlMs / 1000)} s`],
						['Refreshing', snapshot.refreshing ? 'Yes' : 'No'],
						['Serving previous snapshot', snapshot.servingPreviousSnapshot ? 'Yes' : 'No'],
						['Consecutive refresh failures', snapshot.refreshFailures],
					].map(([label, value]) => (
						<div key={label}>
							<dt className="text-muted-foreground">{label}</dt>
							<dd className="break-words font-medium">{value}</dd>
						</div>
					))}
				</dl>
				<p className="text-xs text-muted-foreground">
					Refreshes and retries are demand-driven, not scheduled background tasks. Catalog health is not affected by the
					activity filters.
				</p>
				{snapshot.warning ? (
					<p role="note" className="rounded-lg border border-amber-400/50 bg-amber-500/10 p-3 text-sm">
						{snapshot.warning}
					</p>
				) : null}
				{metrics.workerSnapshots && metrics.workerSnapshots.length > 0 ? (
					<div className="space-y-2 pt-2">
						<h4 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
							Per-worker catalog state
						</h4>
						<div className="overflow-x-auto rounded-lg border">
							<table className="w-full text-left text-xs">
								<thead className="border-b bg-muted/40 text-muted-foreground">
									<tr>
										<th className="px-3 py-2 font-medium">Worker</th>
										<th className="px-3 py-2 font-medium">PID</th>
										<th className="px-3 py-2 font-medium">State</th>
										<th className="px-3 py-2 font-medium">Skills</th>
										<th className="px-3 py-2 font-medium">Resources</th>
										<th className="px-3 py-2 font-medium">Refresh failures</th>
										<th className="px-3 py-2 font-medium">Last loaded (UTC)</th>
										<th className="px-3 py-2 font-medium">Status / Warning</th>
									</tr>
								</thead>
								<tbody className="divide-y font-mono tabular-nums">
									{metrics.workerSnapshots.map((worker) => (
										<tr key={worker.workerId}>
											<td className="px-3 py-2 font-sans font-medium">w{worker.workerId}</td>
											<td className="px-3 py-2">{worker.pid}</td>
											<td className="px-3 py-2 font-sans">{worker.snapshot.state}</td>
											<td className="px-3 py-2">{worker.snapshot.skillCount}</td>
											<td className="px-3 py-2">{worker.snapshot.resourceCount}</td>
											<td className="px-3 py-2">{worker.snapshot.refreshFailures}</td>
											<td className="px-3 py-2">{when(worker.snapshot.loadedAt)}</td>
											<td className="px-3 py-2 font-sans">
												{worker.stale ? 'stale heartbeat' : (worker.snapshot.warning ?? '—')}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					</div>
				) : null}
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
								<AuthBar
									className="mt-1 w-44 max-w-full"
									anonymous={totals.anonymousRequests}
									authenticated={totals.authenticatedRequests}
								/>
							)}
							<div>
								{totals.requests > 0
									? `anon ${pct(totals.anonymousRequests, totals.requests)} · token ${pct(totals.authenticatedRequests, totals.requests)} · `
									: ''}
								{totals.requestsPerMinute.toFixed(2)} req/min avg (not instantaneous)
							</div>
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
					value={`${formatCompactNumber(live.byClient.length)} clients`}
					detail={`Successes ${num(totals.successes)} · Failures ${num(totals.failures)}${
						live.nonListingClientRequests > 0 ? ` · ${num(live.nonListingClientRequests)} non-listing` : ''
					}`}
					icon={totals.failures > 0 ? <TriangleAlert className="size-4" /> : <Users className="size-4" />}
					tone={totals.failures > 0 ? 'red' : 'neutral'}
				/>
			</div>

			<Card>
				<CardContent className="space-y-3">
					<SectionHeader
						title="Activity over time"
						description={`Window (UTC): ${when(live.windowStart)} – ${when(live.windowEnd)} · Updated ${when(live.generatedAt)}. Activations and discovery are plotted on independent scales.`}
						aside={
							retention.truncated ? (
								<Badge
									variant="outline"
									className="border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
								>
									Truncated coverage
								</Badge>
							) : (
								<Badge variant="outline">Full window</Badge>
							)
						}
					/>
					{retention.truncated && (
						<p role="status" className="rounded-lg border border-amber-400/50 bg-amber-500/10 p-3 text-sm">
							Truncated coverage: the requested window extends before complete coverage, available since{' '}
							{when(retention.availableSince)}. Dashed buckets were not observed (process startup or retention), not
							zero traffic.
						</p>
					)}
					{totals.requests === 0 && (
						<p role="status" className="text-sm text-muted-foreground">
							No events match these filters in the available live window.
						</p>
					)}
					<ActivityChart live={live} />
					<p className="text-xs text-muted-foreground tabular-nums">
						Retained (before filters): {num(retention.retainedEvents)} events in {num(retention.retainedBuckets)}/
						{num(retention.maxBuckets)} minute buckets; {num(retention.trackedClients)}/{num(retention.maxClients)}{' '}
						clients tracked; maximum age {retention.maxAgeMs / 3_600_000}h. Process-lifetime capacity evictions:{' '}
						{retention.capacityEvictions} (attribution folded, counts kept); expired events: {retention.expiredEvents}.
					</p>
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
						<p role="status">
							Live Skills metrics are unsupported on {metrics.transport}. {metrics.unsupportedReason} Unavailable
							metrics do not mean zero activity.
						</p>
					</CardContent>
				</Card>
			) : !live ? (
				<p role="status">Live Skills metrics are unavailable.</p>
			) : (
				<LiveSections metrics={metrics} live={live} onClientFilter={onClientFilter} onProfileChange={onProfileChange} />
			)}
			<CatalogHealthCard metrics={metrics} />
		</>
	);
}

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
		<label className="text-sm">
			{label}
			<select
				className="mt-1 h-9 w-full rounded-md border bg-background px-3 text-sm"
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
		</label>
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
		<div className="space-y-5">
			<SectionHeader
				title="Skills"
				description="Bounded, process-local live activity since restart—not historical analytics. Polls every 5 seconds while this tab is mounted."
			/>
			<p className="text-sm text-muted-foreground">
				Client name and version are self-reported, not identities. File retrieval does not prove a skill was used,
				executed, or fully installed.
			</p>
			<div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-6">
				<FilterSelect
					label="Window"
					value={filters.window}
					options={[
						['15m', '15 minutes'],
						['1h', '1 hour'],
						['24h', '24 hours'],
					]}
					onChange={(window) => update({ window })}
				/>
				<FilterSelect
					label="Profile"
					value={filters.profile ?? 'all'}
					options={[
						['all', 'All profiles'],
						['legacy', 'legacy'],
						['ptc', 'ptc'],
					]}
					onChange={(profile) => update({ profile })}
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
				<div className="flex items-end gap-2 lg:col-span-2">
					<label className="min-w-0 flex-1 text-sm">
						Client name or version
						<Input
							className="mt-1"
							maxLength={128}
							placeholder="Case-insensitive substring"
							value={filters.client}
							onChange={(event) => update({ client: event.target.value })}
						/>
					</label>
					{hasActiveSkillsFilters(filters) && (
						<Button variant="secondary" size="sm" className="h-9" onClick={() => setFilters(DEFAULT_SKILLS_FILTERS)}>
							Clear filters <X className="size-3" />
						</Button>
					)}
				</div>
			</div>
			{error && (
				<div role="alert" className="rounded-lg border border-destructive p-3 text-sm">
					Failed to load Skills metrics.{' '}
					{data ? 'Showing the last successful response; it may be stale.' : 'No metrics available.'}
					<Button variant="outline" size="sm" className="ml-3" onClick={() => void mutate()}>
						Retry
					</Button>
				</div>
			)}
			{!data && !error && <p role="status">Loading Skills metrics…</p>}
			{data && <SkillsMetricsSnapshot metrics={data} onClientFilter={filterClient} onProfileChange={filterProfile} />}
		</div>
	);
}
