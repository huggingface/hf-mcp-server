import type { Request } from 'express';
import { parseGradioOption } from './gradio-utils.js';

/**
 * Extracts supported query parameters from the request and sets corresponding headers
 * This centralizes the logic for converting URL query parameters to internal headers
 * used by the tool selection strategy.
 */
export function extractQueryParamsToHeaders(req: Request, headers: Record<string, string>): void {
	const bouquet = req.query.bouquet as string | undefined;
	const mix = Array.isArray(req.query.mix) ? req.query.mix.join(',') : (req.query.mix as string | undefined);
	// Only forward normalized modes. An explicit opt-out wins over a legacy Space selection.
	const gradio = parseGradioOption(req.query.gradio, 'query');
	const gradioHeader = parseGradioOption(headers['x-mcp-gradio'], 'header');
	const streamable = req.query.streamable as string | undefined;
	const anonymous = req.query.anon !== undefined;
	const forceauth = req.query.forceauth as string | undefined;
	const login = req.query.login;
	const auth = req.query.auth;
	const noImageContent = Array.isArray(req.query.no_image_content)
		? req.query.no_image_content[0]
		: req.query.no_image_content;

	if (bouquet) {
		headers['x-mcp-bouquet'] = bouquet;
	}
	if (mix) {
		headers['x-mcp-mix'] = mix;
	}
	if (gradio || gradioHeader) {
		headers['x-mcp-gradio'] = gradio === 'none' || gradioHeader === 'none' ? 'none' : 'skip-saved';
	} else if (headers['x-mcp-gradio'] !== undefined) {
		delete headers['x-mcp-gradio'];
	}
	if (streamable) {
		headers['x-mcp-streamable'] = streamable;
	}
	// ?anon forces anonymous handling even when the client sends a token (e.g.
	// clients that attach credentials by default). Dropping credentials can only
	// reduce access, so this runs before auth validation and wins over forceauth.
	if (anonymous) {
		delete headers.authorization;
	}

	if (typeof noImageContent === 'string') {
		const normalized = noImageContent.trim().toLowerCase();
		if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === '') {
			headers['x-mcp-no-image-content'] = 'true';
		}
	}

	// Check if forceauth, login, or auth appears in the URL (with or without values)
	if (!anonymous && (forceauth || login !== undefined || auth !== undefined)) {
		headers['x-mcp-force-auth'] = 'true';
	}
}
