import { isPtcProfile, validatePtcMix } from '../ptc/profile.js';
import { logger } from './logger.js';
import type { AppSettings } from '../../shared/settings.js';
import { EXPERIMENTAL_TOOL_IDS } from '../../shared/settings.js';
import {
	ALL_BUILTIN_TOOL_IDS,
	BUILTIN_TOOL_REQUIREMENTS,
	HF_FILES_FLAG,
	HF_FS_TOOL_ID,
	HF_FS_WRITE_TOOL_ID,
	HF_SANDBOX_EXEC_TOOL_ID,
	HF_SANDBOX_FS_TOOL_ID,
	HF_SANDBOX_TOOL_ID,
	HF_WHOAMI_TOOL_ID,
	PTC_TOOL_NAMES,
	hasCapability,
	resolveAuthCapabilities,
	type AuthCapabilities,
	type BuiltinToolId,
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
	/** Resolve scope/bouquet/mix/proxy selection locally without remote settings or caller fallback overrides. */
	skipRemoteSettings?: boolean;
	hfToken?: string;
	userDetails?: HfWhoamiResponse;
	capabilities?: AuthCapabilities;
}

const RESERVED_TOOL_NAMES = new Set<string>([HF_WHOAMI_TOOL_ID, ...PTC_TOOL_NAMES]);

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
 * 1. PTC isolated profile (`bouquet=ptc|codemode|openaiptc|bench`)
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

	private validMixes(mixList: readonly string[]): string[] {
		return mixList.filter((mixName) => {
			const isValid = Boolean(BOUQUETS[mixName]);
			if (!isValid) {
				logger.warn({ mixName }, 'Ignoring invalid mix bouquet name');
			}
			return isValid;
		});
	}

	private filterSupportedConfigIds(ids: string[]): string[] {
		const supportedIds = new Set<string>([
			...ALL_BUILTIN_TOOL_IDS,
			...EXPERIMENTAL_TOOL_IDS,
			GRADIO_IMAGE_FILTER_FLAG,
			...this.getProxyConfigIds(),
		]);
		return ids.filter((id) => supportedIds.has(id));
	}

	private resolveToolIds(ids: string[]): string[] {
		// Map legacy `hf_files` flag to the canonical `hf_fs_write` tool ID.
		const normalized = ids.map((id) => (id === HF_FILES_FLAG ? HF_FS_WRITE_TOOL_ID : id));
		const supportedIds = this.filterSupportedConfigIds([...new Set(normalized)]);
		const toolIds = supportedIds.filter((id) => id !== GRADIO_IMAGE_FILTER_FLAG);
		return [...new Set(this.applyToolDependencies(toolIds))];
	}

	private getBehaviorFlags(configuredIds: readonly string[], capabilities: AuthCapabilities): ToolBehaviorFlags {
		return {
			stripGradioImages: capabilities.isAuthenticated && configuredIds.includes(GRADIO_IMAGE_FILTER_FLAG),
		};
	}

	private applyCapabilityVisibility(enabledToolIds: string[], capabilities: AuthCapabilities): string[] {
		const proxyConfigs = getProxyToolsConfig();
		const allProxyIds = new Set(proxyConfigs.flatMap((tool) => [tool.proxyId, tool.toolName]));
		const anonymousProxyIds = new Set(
			proxyConfigs.filter((tool) => tool.allowAnonymous === true).flatMap((tool) => [tool.proxyId, tool.toolName])
		);

		return enabledToolIds.filter((toolId) => {
			if (toolId in BUILTIN_TOOL_REQUIREMENTS) {
				return hasCapability(BUILTIN_TOOL_REQUIREMENTS[toolId as BuiltinToolId], capabilities);
			}
			// hf_whoami and PTC tool names are reserved and must never be authorized via a proxy alias.
			if (RESERVED_TOOL_NAMES.has(toolId)) {
				return false;
			}
			// Experimental flags (if any exist in the future) require authentication.
			if (EXPERIMENTAL_TOOL_IDS.includes(toolId)) {
				return capabilities.isAuthenticated;
			}
			return allProxyIds.has(toolId) && (capabilities.isVerified || anonymousProxyIds.has(toolId));
		});
	}

	/**
	 * Selects tools based on request context, resolved auth capabilities, and configuration.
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
				behaviorFlags: { stripGradioImages: false },
				capabilities,
				reason: `Isolated ${bouquet} profile (gradio ignored)`,
			};
		}

		const mixList = mix ?? [];
		const proxyToolNames = this.getProxyToolNames();
		const preset = bouquet ? BOUQUETS[bouquet] : undefined;
		const baseSettings = preset ? null : await this.getUserSettings(context);
		const mixes = preset ? [] : this.validMixes(mixList);

		const baseIds = preset
			? preset.builtInTools
			: (baseSettings?.builtInTools ?? [...ALL_BUILTIN_TOOL_IDS, ...proxyToolNames]);
		const wantsProxy = bouquet === 'proxy' || (preset ? mixList.includes('proxy') : mixes.includes('proxy'));
		if (wantsProxy && proxyToolNames.length === 0) {
			logger.warn('Proxy tools requested but no proxy tools are configured');
		}

		const configuredIds = [...baseIds, ...mixes.flatMap((name) => BOUQUETS[name]?.builtInTools ?? [])];
		const resolvedIds = this.resolveToolIds(configuredIds);
		const withProxyIds = wantsProxy ? [...new Set([...resolvedIds, ...proxyToolNames])] : resolvedIds;
		const enabledToolIds = this.applyCapabilityVisibility(withProxyIds, capabilities);

		let mode: ToolSelectionMode;
		let reason: string;
		if (preset) {
			mode = ToolSelectionMode.BOUQUET_OVERRIDE;
			reason = `Bouquet override: ${bouquet}${mixList.includes('proxy') ? ' + proxy mix' : ''}`;
		} else if (mixes.length > 0) {
			mode = ToolSelectionMode.MIX;
			reason = `${baseSettings ? 'User settings' : 'Scope-based defaults'} + mix(${mixes.join(',')})`;
		} else if (baseSettings) {
			mode = this.apiClient.getTransportInfo()?.externalApiMode
				? ToolSelectionMode.EXTERNAL_API
				: ToolSelectionMode.INTERNAL_API;
			reason = mode === ToolSelectionMode.EXTERNAL_API ? 'External API user settings' : 'Internal API user settings';
		} else {
			mode = ToolSelectionMode.FALLBACK;
			reason = 'Scope-based defaults';
		}

		logger.debug({ mode, bouquet, mix: mixes, enabledToolIds }, reason);

		return {
			mode,
			enabledToolIds,
			behaviorFlags: this.getBehaviorFlags(configuredIds, capabilities),
			capabilities,
			reason,
			...(baseSettings ? { baseSettings } : {}),
			...(mixes.length > 0 ? { mixedBouquet: mixes } : {}),
		};
	}

	/**
	 * Gets base settings from explicit request context or (when experimental
	 * features exist) from the external MCP settings API.
	 */
	private async getUserSettings(context: ToolSelectionContext): Promise<AppSettings | null> {
		if (context.skipRemoteSettings) {
			return null;
		}
		// Use provided request-local settings (e.g. direct tool call shortcut or tests)
		if (context.userSettings) {
			logger.debug('Using provided user settings');
			const combined = [...context.userSettings.builtInTools, ...(context.userSettings.experimental ?? [])];
			return {
				...context.userSettings,
				builtInTools: [...new Set(combined)],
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
