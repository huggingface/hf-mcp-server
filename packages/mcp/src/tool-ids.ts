/**
 * Canonical tool IDs exported from their respective tool configurations
 * This ensures single source of truth for all tool identifiers
 */

import {
	REPO_SEARCH_TOOL_CONFIG,
	CREATE_REPO_TOOL_CONFIG,
	HUB_REPO_DETAILS_TOOL_CONFIG,
	HF_FS_TOOL_CONFIG,
	HF_FS_WRITE_TOOL_ID,
	HF_JOBS_TOOL_CONFIG,
	HF_SANDBOX_EXEC_TOOL_CONFIG,
	HF_SANDBOX_TOOL_CONFIG,
	HF_SANDBOX_FS_TOOL_CONFIG,
	DYNAMIC_SPACE_TOOL_CONFIG,
} from './index.js';
import type { CapabilityRequirement } from './whoami/capabilities.js';

// Extract tool IDs from their configs (single source of truth)
export const HF_WHOAMI_TOOL_ID = 'hf_whoami' as const;
/** @deprecated `hub_repo_search` is deprecated in favor of `hf_fs` and `hub_repo_details`. */
export const REPO_SEARCH_TOOL_ID = REPO_SEARCH_TOOL_CONFIG.name;
export const CREATE_REPO_TOOL_ID = CREATE_REPO_TOOL_CONFIG.name;
export const HUB_REPO_DETAILS_TOOL_ID = HUB_REPO_DETAILS_TOOL_CONFIG.name;
export const HF_FS_TOOL_ID = HF_FS_TOOL_CONFIG.name;
export const HF_JOBS_TOOL_ID = HF_JOBS_TOOL_CONFIG.name;
export const HF_SANDBOX_TOOL_ID = HF_SANDBOX_TOOL_CONFIG.name;
export const HF_SANDBOX_EXEC_TOOL_ID = HF_SANDBOX_EXEC_TOOL_CONFIG.name;
export const HF_SANDBOX_FS_TOOL_ID = HF_SANDBOX_FS_TOOL_CONFIG.name;
export const DYNAMIC_SPACE_TOOL_ID = DYNAMIC_SPACE_TOOL_CONFIG.name;

// Legacy built-in IDs used by default/all bouquets, scope-based selection, and the UI.
// Opt-in PTC discovery IDs deliberately remain separate; do not expand this union.
// `hub_repo_search` is deprecated and excluded from defaults.
// `hf_sandbox*` has graduated from Experimental and is gated by the jobs/sandboxes scope.
export const ALL_BUILTIN_TOOL_IDS = [
	CREATE_REPO_TOOL_ID,
	HUB_REPO_DETAILS_TOOL_ID,
	HF_FS_TOOL_ID,
	HF_FS_WRITE_TOOL_ID,
	HF_JOBS_TOOL_ID,
	HF_SANDBOX_TOOL_ID,
	HF_SANDBOX_EXEC_TOOL_ID,
	HF_SANDBOX_FS_TOOL_ID,
	DYNAMIC_SPACE_TOOL_ID,
] as const;
// Grouped tool IDs for bouquet configurations
export const TOOL_ID_GROUPS = {
	search: [HF_FS_TOOL_ID, HUB_REPO_DETAILS_TOOL_ID] as const,
	spaces: [CREATE_REPO_TOOL_ID, HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID, DYNAMIC_SPACE_TOOL_ID] as const,
	detail: [HUB_REPO_DETAILS_TOOL_ID] as const,
	docs: [HF_FS_TOOL_ID] as const,
	hf_api: [CREATE_REPO_TOOL_ID, HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID] as const,
	dynamic_space: [DYNAMIC_SPACE_TOOL_ID] as const,
	all: [...ALL_BUILTIN_TOOL_IDS] as const,
	sandbox: [HF_SANDBOX_TOOL_ID, HF_SANDBOX_EXEC_TOOL_ID, HF_SANDBOX_FS_TOOL_ID] as const,
} as const;

// TypeScript type for built-in tool IDs
export type BuiltinToolId = (typeof ALL_BUILTIN_TOOL_IDS)[number];

/**
 * Capability requirement for each built-in legacy tool ID.
 * `satisfies Record<BuiltinToolId, CapabilityRequirement>` makes any new
 * built-in ID a compile error until its capability requirement is declared.
 */
export const BUILTIN_TOOL_REQUIREMENTS = {
	[HUB_REPO_DETAILS_TOOL_ID]: 'anonymous',
	[HF_FS_TOOL_ID]: 'anonymous',
	[DYNAMIC_SPACE_TOOL_ID]: 'authenticated',
	[CREATE_REPO_TOOL_ID]: 'canCreateRepos',
	[HF_FS_WRITE_TOOL_ID]: 'canWriteFiles',
	[HF_JOBS_TOOL_ID]: 'canManageJobsAndSandboxes',
	[HF_SANDBOX_TOOL_ID]: 'canManageJobsAndSandboxes',
	[HF_SANDBOX_EXEC_TOOL_ID]: 'canManageJobsAndSandboxes',
	[HF_SANDBOX_FS_TOOL_ID]: 'canManageJobsAndSandboxes',
} as const satisfies Record<BuiltinToolId, CapabilityRequirement>;

// Type guard function
export function isValidBuiltinToolId(toolId: string): toolId is BuiltinToolId {
	return (ALL_BUILTIN_TOOL_IDS as readonly string[]).includes(toolId);
}
