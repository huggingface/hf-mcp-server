import {
	ALL_BUILTIN_TOOL_IDS,
	BUILTIN_TOOL_REQUIREMENTS,
	type BuiltinToolId,
	type CapabilityRequirement,
} from '@llmindset/hf-mcp';

// Define the settings types
interface SpaceTool {
	_id: string;
	name: string;
	subdomain: string;
	emoji: string;
}

/**
 * Recognized experimental feature flags returned by `GET /api/settings/mcp`.
 * Currently empty: `hf_sandbox*` has graduated to standard scope-gated tools.
 */
export const EXPERIMENTAL_TOOL_IDS: readonly string[] = [];

export interface AppSettings {
	/** Discovery selection: built-in tool IDs or startup-configured proxy source/tool IDs, not security policies. */
	builtInTools: string[];
	/** Optional experimental feature flags returned by `GET /api/settings/mcp`. */
	experimental?: string[];
	spaceTools?: SpaceTool[];
}

export const ANONYMOUS_BUILTIN_TOOL_IDS: readonly BuiltinToolId[] = (
	Object.entries(BUILTIN_TOOL_REQUIREMENTS) as [BuiltinToolId, CapabilityRequirement][]
)
	.filter(([, requirement]) => requirement === 'anonymous')
	.map(([toolId]) => toolId);

export const BOUQUET_FALLBACK: AppSettings = {
	builtInTools: [...ANONYMOUS_BUILTIN_TOOL_IDS],
	experimental: [],
	spaceTools: [],
};

// Default space tools (kept for authenticated static mode until Space management removal)
const DEFAULT_SPACE_TOOLS: SpaceTool[] = [
	{
		_id: '6931936f57adaf3524388f9c',
		name: 'mcp-tools/Z-Image-Turbo',
		subdomain: 'mcp-tools-z-image-turbo',
		emoji: '🖼️',
	},
];

/**
 * Immutable settings used when no per-user configuration API is configured.
 */
export const DEFAULT_SETTINGS: AppSettings = {
	builtInTools: [...ALL_BUILTIN_TOOL_IDS],
	experimental: [],
	spaceTools: [...DEFAULT_SPACE_TOOLS],
};
