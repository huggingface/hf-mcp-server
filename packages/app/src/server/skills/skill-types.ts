import type { CapabilityRequirement } from '@llmindset/hf-mcp';

/** YAML frontmatter of a `SKILL.md`, represented as JSON by SEP-2640. */
export interface SkillFrontmatter {
	name: string;
	description: string;
	[key: string]: unknown;
}

/** One file in a static skill's content-bound resource manifest. */
export interface SkillManifestResource {
	uri: string;
	digest: string;
	/** Byte length of the verified content. */
	size: number;
}

/** Protocol-facing shape returned by `skills/list` and `skills/get`. */
export interface SkillProtocolEntry {
	uri: string;
	frontmatter: SkillFrontmatter;
	resources: SkillManifestResource[];
}

/** Server profile a curated skill is published for. */
export type SkillProfile = 'legacy' | 'ptc';

/**
 * Optional curated-snapshot metadata deciding which callers may see a skill.
 * Internal only: never serialized onto `skills/list` or `skills/get`.
 */
export interface SkillMcpFilter {
	profiles: readonly SkillProfile[];
	requiresCapabilities: readonly CapabilityRequirement[];
	requiresTools: readonly string[];
}

/** Internal entry data retained with the protocol-facing fields. */
export interface SkillEntry extends SkillProtocolEntry {
	/** Decoded `<skill-path>` from the URI, e.g. `acme/billing/refunds`. */
	skillPath: string;
	/** Visibility filter from a curated snapshot; absent in unfiltered snapshots. */
	mcp?: SkillMcpFilter;
}

/** A verified file retained entirely in an immutable in-memory snapshot. */
export interface ReadableSkillFile {
	uri: string;
	bytes: Buffer;
	mimeType: string;
	isText: boolean;
	name: string;
	description?: string;
	digest: string;
}

/** A direct child of a directory resource, returned by `resources/directory/read`. */
export interface SkillDirChild {
	uri: string;
	name: string;
	mimeType: string;
}

/** One fully validated, immutable point-in-time view of the published skills. */
export interface SkillCatalog {
	manifestPath: string;
	loadedAt: number;
	entries: SkillEntry[];
	entriesByUri: Map<string, SkillEntry>;
	resourcesByUri: Map<string, ReadableSkillFile>;
	/** Directory URI (no trailing slash) → its direct children. */
	directories: Map<string, SkillDirChild[]>;
	/**
	 * True when at least one entry carries `mcp` filter metadata. Such catalogs are
	 * served per caller (filtered), so their results are never publicly cacheable.
	 */
	hasMcpFilters?: boolean;
}
