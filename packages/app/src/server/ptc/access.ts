import { ptcAccessTier, resolveAuthCapabilities, type AuthCapabilities, type PtcAccessTier } from '@llmindset/hf-mcp';
import type { HfWhoamiResponse } from '../utils/hf-whoami-client.js';

/**
 * Resolve fine-grained PTC capabilities from the supplied token and Hub whoami response.
 */
export function ptcCapabilities(hfToken: string | undefined, user: HfWhoamiResponse | undefined): AuthCapabilities {
	return resolveAuthCapabilities(hfToken, user);
}

/**
 * Collapse resolved capabilities into the coarse 3-bucket tier used for aggregate PTC metrics.
 */
export function ptcAccess(hfToken: string | undefined, user: HfWhoamiResponse | undefined): PtcAccessTier {
	return ptcAccessTier(resolveAuthCapabilities(hfToken, user));
}
