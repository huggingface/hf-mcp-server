import { isPtcProfile, validatePtcMix } from '../ptc/profile.js';
import { logger } from './logger.js';
import type { AppSettings } from '../../shared/settings.js';
import { EXPERIMENTAL_TOOL_IDS } from '../../shared/settings.js';
import {
	ALL_BUILTIN_TOOL_IDS,
	CREATE_REPO_TOOL_ID,
	DYNAMIC_SPACE_TOOL_ID,
	HF_FILES_FLAG,
	HF_FS_TOOL_ID,
	HF_FS_WRITE_TOOL_ID,
	HF_JOBS_TOOL_ID,
	HF_SANDBOX_EXEC_TOOL_ID,
	HF_SANDBOX_FS_TOOL_ID,
	HF_SANDBOX_TOOL_ID,
	HUB_REPO_DETAILS_TOOL_ID,
	PTC_TOOL_NAMES,
	REPO_SEARCH_TOOL_ID,
	TOOL_ID_GROUPS,
	resolveAuthCapabilities,
	type AuthCapabilities,
	type HfWhoamiResponse,
} from '@llmindset/hf-mcp';
import type { McpApiClient } from './mcp-api-client.js';
import { extractAuthBouquetAndMix } from '../utils/auth-utils.js';
import { BOUQUETS } from '../../shared/bouquet-presets.js';
import { getProxyToolsConfig } from './proxy-tools-config.js';
import { GRADIO_IMAGE_FILTER_FLAG, type ToolBehaviorFlags } from '../../shared/behavior-flags.js';

export { ANONYMOUS_BUILTIN_TOOL_IDS } from '../../shared/settings.js';

export enum ToolSelectionMode {
	BOUQUET_OVERRIDE = 'bouquet_override',
	MIX = 'mix',
	EXTERNAL_API = 'external_api',
	INTERNAL_API = 'internal_api',
	FALLBACK = 'fallback',
}

export interface ToolSelectionContext {
	headers: Record<string, string> | null;
	userSettings?: AppSettings;
	hfToken?: string;
	userDetails?: HfWhoamiResponse;
	capabilities?: AuthCapabilities;
}

const SANDBOX_TOOL_ID_SET = new Set<string>(TOOL_ID_GROUPS.sandbox);

function isBuiltInToolAllowedForCapabilities(toolId: string, capabilities: AuthCapabilities): boolean {
	switch (toolId) {
		case HF_FS_TOOL_ID:
		case HUB_REPO_DETAILS_TOOL_ID:
			return true;
		case 'hf_whoami':
			// Fixed tool registered outside enabledToolIds; never authorize via proxy alias/source ID.
			return false;
		case DYNAMIC_SPACE_TOOL_ID:
			return capabilities.isAuthenticated;
		case CREATE_REPO_TOOL_ID:
			return capabilities.canCreateRepos;
		case HF_FS_WRITE_TOOL_ID:
			return capabilities.canWriteFiles;
		case HF_JOBS_TOOL_ID:
			return capabilities.canManageJobsAndSandboxes;
		default:
			if (SANDBOX_TOOL_ID_SET.has(toolId)) {
				return capabilities.canManageJobsAndSandboxes;
			}
			// Experimental flags (if any exist in the future) require authentication.
			if (EXPERIMENTAL_TOOL_IDS.includes(toolId)) {
				return capabilities.isAuthenticated;
			}
			return false;
	}
}

interface ToolSelectionResult {
	mode: ToolSelectionMode;
	enabledToolIds: string[];
	behaviorFlags: ToolBehaviorFlags;
	capabilities: AuthCapabilities;
	reason: string;
	baseSettings?: AppSettings;
	mixedBouquet?: string[];
}

/**
 * Tool Selection Strategy - selects legacy tools based on authentication
 * capabilities (scopes / token permissions), optional experimental flags from
 * `/api/settings/mcp`, and URL bouquet/mix overrides.
 *
 * ## Precedence for Built-in Tools
 *
 * 1. PTC isolated profile (`bouquet=ptc|codemode|openaiptc`)
 * 2. BOUQUET_OVERRIDE (`?bouquet=<name>`) - narrows to preset, intersected with auth capabilities
 * 3. MIX (`?mix=<name>`) + base tools - intersected with auth capabilities
 * 4. Scope-driven default tools (+ any experimental flags / explicit userSettings) - intersected with auth capabilities
 */
export class ToolSelectionStrategy {
	private apiClient: McpApiClient;

	constructor(apiClient: McpApiClient) {
		this.apiClient = apiClient;
	}

	/**
	 * Always ensure sandbox exec and fs are enabled when sandbox management is enabled.
	 */
	private applySandboxEnablesExec(enabledToolIds: string[]): string[] {
		if (!enabledToolIds.includes(HF_SANDBOX_TOOL_ID)) {
			return enabledToolIds;
		}
		const missing = [HF_SANDBOX_EXEC_TOOL_ID, HF_SANDBOX_FS_TOOL_ID].filter(
			(toolId) => !enabledToolIds.includes(toolId)
		);
		if (missing.length === 0) {
			return enabledToolIds;
		}
		logger.debug(`Auto-enabling ${missing.join(', ')} because hf_sandbox is enabled`);
		return [...enabledToolIds, ...missing];
	}

	/**
	 * Applies built-in tool dependency rules.
	 */
	private applyToolDependencies(enabledToolIds: string[]): string[] {
		const requiredTools = enabledToolIds.includes(HF_FS_TOOL_ID) ? enabledToolIds : [...enabledToolIds, HF_FS_TOOL_ID];
		return this.applySandboxEnablesExec(requiredTools);
	}

	private getProxyToolNames(): string[] {
		return getProxyToolsConfig().map((tool) => tool.toolName);
	}

	private getProxyConfigIds(): string[] {
		return getProxyToolsConfig().flatMap((tool) => [tool.proxyId, tool.toolName]);
	}

	private appendProxyTools(enabledToolIds: string[]): string[] {
		const proxyToolNames = this.getProxyToolNames();
		if (proxyToolNames.length === 0) {
			return enabledToolIds;
		}
		return [...new Set([...enabledToolIds, ...proxyToolNames])];
	}

	private filterSupportedConfigIds(ids: string[]): string[] {
		const supportedIds = new Set<string>([
			...ALL_BUILTIN_TOOL_IDS,
			...TOOL_ID_GROUPS.sandbox,
			...EXPERIMENTAL_TOOL_IDS,
			REPO_SEARCH_TOOL_ID,
			HF_FILES_FLAG,
			GRADIO_IMAGE_FILTER_FLAG,
			...this.getProxyConfigIds(),
		]);
		return ids.filter((id) => supportedIds.has(id));
	}

	private resolveToolIds(ids: string[]): string[] {
		// Map legacy `hf_files` flag to the canonical `hf_fs_write` tool ID.
		const normalized = ids.map((id) => (id === HF_FILES_FLAG ? HF_FS_WRITE_TOOL_ID : id));
		const supportedIds = this.filterSupportedConfigIds([...new Set(normalized)]);
		const toolIds = supportedIds.filter((id) => id !== HF_FILES_FLAG && id !== GRADIO_IMAGE_FILTER_FLAG);
		return [...new Set(this.applyToolDependencies(toolIds))];
	}

	private getBehaviorFlags(
		configuredIds: readonly string[],
		enabledToolIds: readonly string[],
		capabilities: AuthCapabilities
	): ToolBehaviorFlags {
		return {
			stripGradioImages: capabilities.isAuthenticated && configuredIds.includes(GRADIO_IMAGE_FILTER_FLAG),
			enableHfFsWrite: enabledToolIds.includes(HF_FS_WRITE_TOOL_ID),
		};
	}

	private applyCapabilityVisibility(enabledToolIds: string[], capabilities: AuthCapabilities): string[] {
		const proxyConfigs = getProxyToolsConfig();
		const allProxyIds = new Set(proxyConfigs.flatMap((tool) => [tool.proxyId, tool.toolName]));
		const anonymousProxyIds = new Set(
			proxyConfigs.filter((tool) => tool.allowAnonymous === true).flatMap((tool) => [tool.proxyId, tool.toolName])
		);
		const builtInToolIds = new Set<string>([
			...ALL_BUILTIN_TOOL_IDS,
			...TOOL_ID_GROUPS.sandbox,
			...EXPERIMENTAL_TOOL_IDS,
			...PTC_TOOL_NAMES,
			HF_FS_WRITE_TOOL_ID,
			'hf_whoami',
		]);

		return enabledToolIds.filter((toolId) => {
			if (builtInToolIds.has(toolId)) {
				return isBuiltInToolAllowedForCapabilities(toolId, capabilities);
			}
			if (allProxyIds.has(toolId)) {
				return capabilities.isVerified || anonymousProxyIds.has(toolId);
			}
			return false;
		});
	}

	/**
	 * Selects tools based on authentication capabilities, optional experimental
	 * flags, and URL bouquet/mix overrides.
	 */
	async selectTools(context: ToolSelectionContext): Promise<ToolSelectionResult> {
		validatePtcMix(context.headers);
		const capabilities = context.capabilities ?? resolveAuthCapabilities(context.hfToken, context.userDetails);
		const { bouquet, mix } = extractAuthBouquetAndMix(context.headers);
		// Isolated profile: bypass legacy auth visibility, dependencies, settings
		// fetches and proxy/mix expansion. HTTP authentication still runs normally.
		if (isPtcProfile(context.headers)) {
			return {
				mode: ToolSelectionMode.BOUQUET_OVERRIDE,
				enabledToolIds: [...PTC_TOOL_NAMES],
				behaviorFlags: { stripGradioImages: false, enableHfFsWrite: false },
				capabilities,
				reason: `Isolated ${bouquet} profile (gradio ignored)`,
			};
		}
		const mixList = mix ?? [];

		const proxyToolNames = this.getProxyToolNames();
		const hasProxyBouquet = bouquet === 'proxy';
		const includesProxyMix = mixList.includes('proxy');

		// 1. Bouquet override (highest precedence), still gated by auth capabilities
		if (bouquet && BOUQUETS[bouquet]) {
			const configuredIds = BOUQUETS[bouquet].builtInTools;
			let enabledToolIds = this.resolveToolIds(configuredIds);
			const wantsProxyTools = hasProxyBouquet || includesProxyMix;
			if (wantsProxyTools && proxyToolNames.length > 0) {
				enabledToolIds = this.appendProxyTools(enabledToolIds);
			} else if (wantsProxyTools && proxyToolNames.length === 0) {
				logger.warn('Proxy tools requested but no proxy tools are configured');
			}
			enabledToolIds = this.applyCapabilityVisibility(enabledToolIds, capabilities);
			logger.debug({ bouquet, mix: includesProxyMix ? ['proxy'] : [], enabledToolIds }, 'Using bouquet override');
			return {
				mode: ToolSelectionMode.BOUQUET_OVERRIDE,
				enabledToolIds,
				behaviorFlags: this.getBehaviorFlags(configuredIds, enabledToolIds, capabilities),
				capabilities,
				reason: `Bouquet override: ${bouquet}${includesProxyMix ? ' + proxy mix' : ''}`,
			};
		}

		// 2. Get base settings (explicit request-local userSettings, or scope-driven defaults + experimental flags)
		const baseSettings = await this.getUserSettings(context);

		// 3. Apply mix if specified and we have base settings
		if (mixList.length > 0 && baseSettings) {
			const validMixes = mixList.filter((mixName) => {
				const isValid = Boolean(BOUQUETS[mixName]);
				if (!isValid) {
					logger.warn({ mixName }, 'Ignoring invalid mix bouquet name');
				}
				return isValid;
			});

			if (validMixes.length > 0) {
				const includesProxyMix = validMixes.includes('proxy');
				const mixedTools = validMixes.flatMap((mixName) => BOUQUETS[mixName]?.builtInTools ?? []);
				const combinedTools = [...new Set([...baseSettings.builtInTools, ...mixedTools])];
				let enabledToolIds = this.resolveToolIds(combinedTools);
				if (includesProxyMix && proxyToolNames.length > 0) {
					enabledToolIds = this.appendProxyTools(enabledToolIds);
				} else if (includesProxyMix && proxyToolNames.length === 0) {
					logger.warn('Proxy mix requested but no proxy tools are configured');
				}
				enabledToolIds = this.applyCapabilityVisibility(enabledToolIds, capabilities);

				logger.debug(
					{
						mix: validMixes,
						baseToolCount: baseSettings.builtInTools.length,
						mixToolCount: mixedTools.length,
						finalToolCount: enabledToolIds.length,
					},
					'Applying mix to base tool selection'
				);

				return {
					mode: ToolSelectionMode.MIX,
					enabledToolIds,
					behaviorFlags: this.getBehaviorFlags(combinedTools, enabledToolIds, capabilities),
					capabilities,
					reason: `User settings + mix(${validMixes.join(',')})`,
					baseSettings,
					mixedBouquet: validMixes,
				};
			}
		}

		// 4. Use base settings if available
		if (baseSettings) {
			const mode = this.apiClient.getTransportInfo()?.externalApiMode
				? ToolSelectionMode.EXTERNAL_API
				: ToolSelectionMode.INTERNAL_API;

			const enabledToolIds = this.resolveToolIds(baseSettings.builtInTools);
			const visibleToolIds = this.applyCapabilityVisibility(enabledToolIds, capabilities);

			logger.debug(
				{
					mode,
					enabledToolIds: visibleToolIds,
				},
				'Using scope-based tool selection'
			);

			return {
				mode,
				enabledToolIds: visibleToolIds,
				behaviorFlags: this.getBehaviorFlags(baseSettings.builtInTools, visibleToolIds, capabilities),
				capabilities,
				reason: mode === ToolSelectionMode.EXTERNAL_API ? `External API user settings` : `Internal API user settings`,
				baseSettings,
			};
		}

		// 5. Fallback (scope-driven defaults + startup proxy tools + any mix)
		const fallbackMixes = mixList.filter((mixName) => {
			const isValid = Boolean(BOUQUETS[mixName]);
			if (!isValid) {
				logger.warn({ mixName }, 'Ignoring invalid mix bouquet name');
			}
			return isValid;
		});
		const fallbackMixTools = fallbackMixes.flatMap((mixName) => BOUQUETS[mixName]?.builtInTools ?? []);
		const configuredIds = [...ALL_BUILTIN_TOOL_IDS, ...proxyToolNames, ...fallbackMixTools];
		let enabledToolIds = this.resolveToolIds(configuredIds);
		if (includesProxyMix && proxyToolNames.length > 0) {
			enabledToolIds = this.appendProxyTools(enabledToolIds);
		} else if (includesProxyMix && proxyToolNames.length === 0) {
			logger.warn('Proxy mix requested but no proxy tools are configured');
		}
		enabledToolIds = this.applyCapabilityVisibility(enabledToolIds, capabilities);
		return {
			mode: ToolSelectionMode.FALLBACK,
			enabledToolIds,
			behaviorFlags: this.getBehaviorFlags(configuredIds, enabledToolIds, capabilities),
			capabilities,
			reason: `Scope-based defaults${fallbackMixes.length > 0 ? ` + mix(${fallbackMixes.join(',')})` : ''}`,
			mixedBouquet: fallbackMixes.length > 0 ? fallbackMixes : undefined,
		};
	}

	/**
	 * Gets base settings from explicit request context or (when experimental
	 * features exist) from the external MCP settings API.
	 */
	private async getUserSettings(context: ToolSelectionContext): Promise<AppSettings | null> {
		// Use provided request-local settings (e.g. direct tool call shortcut or tests)
		if (context.userSettings) {
			logger.debug('Using provided user settings');
			const combined = [...context.userSettings.builtInTools, ...(context.userSettings.experimental ?? [])];
			return {
				...context.userSettings,
				builtInTools: this.filterSupportedConfigIds([...new Set(combined)]),
			};
		}

		// When no experimental feature flags are registered, avoid unnecessary
		// network calls to USER_CONFIG_API and resolve purely from auth scopes.
		if (EXPERIMENTAL_TOOL_IDS.length === 0) {
			return null;
		}

		// Skip API client fetch in test environment
		if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
			logger.debug('Skipping API client fetch in test environment');
			return null;
		}

		try {
			const settings = await this.apiClient.getSettings(context.hfToken);
			const combined = [...ALL_BUILTIN_TOOL_IDS, ...this.getProxyToolNames(), ...(settings.experimental ?? [])];
			return {
				...settings,
				builtInTools: this.filterSupportedConfigIds([...new Set(combined)]),
			};
		} catch (error) {
			logger.warn({ error }, 'Failed to fetch experimental settings from API client');
		}

		return null;
	}
}
