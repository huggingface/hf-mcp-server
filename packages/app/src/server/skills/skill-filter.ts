import { hasCapability, type AuthCapabilities } from '@llmindset/hf-mcp';
import type { SkillCatalogEntrySummary } from '../../shared/skills-metrics.js';
import type {
	ReadableSkillFile,
	SkillCatalog,
	SkillDirChild,
	SkillEntry,
	SkillMcpFilter,
	SkillProfile,
} from './skill-types.js';

const SKILL_SCHEME = 'skill://';
const SKILL_MD_SUFFIX = '/SKILL.md';

/** Who is asking: the server profile, resolved auth capabilities and the tools registered for the request. */
export interface SkillFilterContext {
	profile: SkillProfile;
	capabilities: AuthCapabilities;
	enabledTools: ReadonlySet<string>;
}

/** Entries without curated metadata are legacy-only and need nothing beyond the legacy surface. */
const DEFAULT_FILTER: SkillMcpFilter = Object.freeze({
	profiles: Object.freeze(['legacy'] as const),
	requiresCapabilities: Object.freeze([]),
	requiresTools: Object.freeze([]),
});

export function matchesSkillMcpFilter(entry: SkillEntry, context: SkillFilterContext): boolean {
	const filter = entry.mcp ?? DEFAULT_FILTER;
	return (
		filter.profiles.includes(context.profile) &&
		filter.requiresCapabilities.every((requirement) => hasCapability(requirement, context.capabilities)) &&
		filter.requiresTools.every((tool) => context.enabledTools.has(tool))
	);
}

/** Encoded root directory URI of a skill (its `SKILL.md` URI without the file name). */
function skillRootUri(entry: SkillEntry): string {
	return entry.uri.slice(0, -SKILL_MD_SUFFIX.length);
}

function isWithinRoot(uri: string, rootUri: string): boolean {
	return uri === rootUri || uri.startsWith(`${rootUri}/`);
}

// Scoped views are memoized per immutable snapshot and retained subset, so per-request
// filtering does not rebuild resource maps and `skillsListTag` (memoized per catalog
// object) is computed once per subset. The number of distinct subsets is bounded by the
// profile/capability/tool combinations that occur, and entries die with the snapshot.
const scopedViews = new WeakMap<SkillCatalog, Map<string, SkillCatalog>>();

function buildScopedCatalog(catalog: SkillCatalog, entries: SkillEntry[]): SkillCatalog {
	const roots = entries.map(skillRootUri);
	const withinRetained = (uri: string): boolean => roots.some((root) => isWithinRoot(uri, root));
	const resourcesByUri = new Map<string, ReadableSkillFile>();
	for (const [uri, file] of catalog.resourcesByUri) {
		if (withinRetained(uri)) resourcesByUri.set(uri, file);
	}
	const directories = new Map<string, SkillDirChild[]>();
	for (const [uri, children] of catalog.directories) {
		if (withinRetained(uri)) directories.set(uri, children);
	}
	return {
		manifestPath: catalog.manifestPath,
		loadedAt: catalog.loadedAt,
		hasMcpFilters: true,
		entries,
		entriesByUri: new Map(entries.map((entry) => [entry.uri, entry])),
		resourcesByUri,
		directories,
	};
}

/**
 * The part of a snapshot visible to one caller, or null when nothing is visible.
 *
 * Unfiltered snapshots (no entry carries `mcp`) keep their historic behaviour: the
 * legacy profile receives the snapshot itself (same object, publicly cacheable) and
 * the PTC profile receives nothing.
 */
export function filterSkillCatalog(catalog: SkillCatalog, context: SkillFilterContext): SkillCatalog | null {
	if (!catalog.hasMcpFilters) {
		return context.profile === 'legacy' ? catalog : null;
	}

	const entries = catalog.entries.filter((entry) => matchesSkillMcpFilter(entry, context));
	if (entries.length === 0) return null;

	const key = entries.map((entry) => entry.uri).join('\n');
	let views = scopedViews.get(catalog);
	if (!views) scopedViews.set(catalog, (views = new Map()));
	let scoped = views.get(key);
	if (!scoped) {
		scoped = buildScopedCatalog(catalog, entries);
		views.set(key, scoped);
	}
	return scoped;
}

/** Decoded, safe path segments of a `skill://` URI, or null when malformed or unsafe. */
function decodedSkillPath(uri: string): string | null {
	if (!uri.startsWith(SKILL_SCHEME)) return null;
	let rest = uri.slice(SKILL_SCHEME.length);
	const end = rest.search(/[?#]/u);
	if (end !== -1) rest = rest.slice(0, end);
	if (rest.endsWith('/')) rest = rest.slice(0, -1);
	if (rest.length === 0) return null;

	const decoded: string[] = [];
	for (const segment of rest.split('/')) {
		let part: string;
		try {
			part = decodeURIComponent(segment);
		} catch {
			return null;
		}
		if (part.length === 0 || part === '.' || part === '..' || part.includes('/') || part.includes('\\')) {
			return null;
		}
		decoded.push(part);
	}
	return decoded.join('/');
}

/**
 * The skill that owns `uri` (its `SKILL.md`, a supporting file or a directory), for
 * metrics attribution. Synchronous and never throws; undefined when not in `catalog`.
 */
export function resolveCatalogSkillForUri(
	catalog: SkillCatalog | null | undefined,
	uri: string | undefined
): SkillEntry | undefined {
	if (!catalog || typeof uri !== 'string') return undefined;
	const direct = catalog.entriesByUri.get(uri);
	if (direct) return direct;

	const decoded = decodedSkillPath(uri);
	if (decoded === null) return undefined;
	let match: SkillEntry | undefined;
	for (const entry of catalog.entries) {
		// Prefer the deepest skill root if skills are nested.
		if (isWithinRoot(decoded, entry.skillPath) && (!match || entry.skillPath.length > match.skillPath.length)) {
			match = entry;
		}
	}
	return match;
}

const MAX_SUMMARY_SKILLS = 256;
const MAX_SUMMARY_REQUIREMENTS = 16;

/**
 * Projects a verified catalog snapshot into bounded summaries before IPC forwarding so
 * worker->primary messages stay small regardless of raw SKILL.md / frontmatter sizes.
 */
export function toSkillCatalogSummaries(catalog: SkillCatalog): SkillCatalogEntrySummary[] {
	return catalog.entries
		.filter((entry) => entry.skillPath.length > 0 && entry.skillPath.length <= 256)
		.slice(0, MAX_SUMMARY_SKILLS)
		.map((entry) => ({
			skillPath: entry.skillPath,
			name: entry.frontmatter.name.slice(0, 128),
			description: entry.frontmatter.description.slice(0, 512),
			uri: entry.uri.slice(0, 512),
			profiles: entry.mcp ? [...entry.mcp.profiles] : ['legacy'],
			requiresCapabilities: entry.mcp
				? entry.mcp.requiresCapabilities.slice(0, MAX_SUMMARY_REQUIREMENTS).map((item) => item.slice(0, 64))
				: [],
			requiresTools: entry.mcp
				? entry.mcp.requiresTools.slice(0, MAX_SUMMARY_REQUIREMENTS).map((item) => item.slice(0, 64))
				: [],
			resourceCount: entry.resources.length,
		}));
}
