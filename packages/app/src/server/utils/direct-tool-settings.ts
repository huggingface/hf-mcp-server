import { isPtcProfile } from '../ptc/profile.js';
import { ALL_BUILTIN_TOOL_IDS, HF_WHOAMI_TOOL_ID, PTC_TOOL_NAMES } from '@llmindset/hf-mcp';
import { GRADIO_IMAGE_FILTER_FLAG } from '../../shared/behavior-flags.js';
import type { AppSettings } from '../../shared/settings.js';
import { getProxyToolsConfig, type ProxyToolDefinition } from './proxy-tools-config.js';
import { isGradioTool } from './gradio-utils.js';

const FIXED_DIRECT_TOOL_NAMES = new Set<string>([HF_WHOAMI_TOOL_ID]);
const LOCAL_DIRECT_TOOL_NAMES = new Set<string>(ALL_BUILTIN_TOOL_IDS);

interface ToolCallRequest {
	method?: unknown;
	params?: {
		name?: unknown;
		arguments?: unknown;
	};
}

function toolCallName(request: unknown): string | undefined {
	const body = request as ToolCallRequest | null;
	const name = body?.method === 'tools/call' ? body.params?.name : undefined;
	return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function isToolCallRequest(request: unknown): boolean {
	return (request as ToolCallRequest | null)?.method === 'tools/call';
}

function hasExplicitGradioHeader(headers?: Record<string, string>): boolean {
	const gradio = headers?.['x-mcp-gradio']?.trim();
	return Boolean(gradio && gradio.toLowerCase() !== 'none');
}

function hasNoGradioImagesPreset(headers?: Record<string, string>): boolean {
	if (!headers) return false;
	const bouquet = headers['x-mcp-bouquet']?.trim().toLowerCase();
	if (bouquet === 'no_gradio_images') return true;
	const mix = headers['x-mcp-mix'];
	if (typeof mix === 'string') {
		return mix
			.split(',')
			.map((s) => s.trim().toLowerCase())
			.includes('no_gradio_images');
	}
	return false;
}

function settingsFor(ids: string[], headers?: Record<string, string>): AppSettings {
	const builtInTools = hasNoGradioImagesPreset(headers) ? [...ids, GRADIO_IMAGE_FILTER_FLAG] : ids;
	return {
		builtInTools,
		spaceTools: [],
	};
}

export function isConfiguredProxyToolName(
	toolName: string,
	proxyTools: readonly ProxyToolDefinition[] = getProxyToolsConfig()
): boolean {
	return proxyTools.some((tool) => tool.toolName === toolName);
}

export function withoutDiscoverySelectionHeaders(headers: Record<string, string>): Record<string, string> {
	// Unlike legacy bouquets, this is an execution boundary, not just discovery.
	if (isPtcProfile(headers)) return { ...headers };
	const directHeaders = { ...headers };
	delete directHeaders['x-mcp-bouquet'];
	delete directHeaders['x-mcp-mix'];
	return directHeaders;
}

/**
 * Returns request-local settings for direct calls whose execution contract is
 * known without consulting remote discovery settings.
 *
 * `ToolSelectionStrategy` still intersects these settings with the caller's
 * resolved auth capabilities so under-scoped tokens cannot invoke privileged
 * tools. Generated Gradio aliases (`gr*`/`grp*`) return `undefined` so the
 * proxy layer can resolve saved or explicit `?gradio=` Spaces.
 */
export function getDirectToolCallSettings(
	request: unknown,
	headers?: Record<string, string>,
	proxyTools: readonly ProxyToolDefinition[] = getProxyToolsConfig()
): AppSettings | undefined {
	if (isPtcProfile(headers)) {
		return isToolCallRequest(request) ? settingsFor([...PTC_TOOL_NAMES]) : undefined;
	}
	const name = toolCallName(request);
	if (!name) {
		return isToolCallRequest(request) ? settingsFor([], headers) : undefined;
	}

	if (FIXED_DIRECT_TOOL_NAMES.has(name)) {
		return settingsFor([], headers);
	}

	if (LOCAL_DIRECT_TOOL_NAMES.has(name)) {
		return settingsFor([name], headers);
	}

	if (isConfiguredProxyToolName(name, proxyTools)) {
		return settingsFor([name], headers);
	}

	// Generated Gradio aliases can only be resolved when explicit ?gradio= spaces are present.
	if (isGradioTool(name) && hasExplicitGradioHeader(headers)) {
		return undefined;
	}

	// A definitely unknown call should fail locally without extra discovery.
	return settingsFor([], headers);
}
