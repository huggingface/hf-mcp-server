import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request, Response } from 'express';
import { BOUQUETS } from '../shared/bouquet-presets.js';
import { PTC_BOUQUETS } from '../shared/ptc-metrics.js';
import { SERVER_VERSION } from './server-build-info.js';

export const SERVER_CARD_PATH = '/mcp/server-card';
export const SERVER_CARD_MEDIA_TYPE = 'application/mcp-server-card+json';
const SERVER_CARD_SCHEMA_URL = 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json';
export const MCP_SERVER_NAME = 'co.huggingface/mcp';
export const MCP_SERVER_TITLE = 'Hugging Face';
export const MCP_SERVER_WEBSITE_URL = 'https://huggingface.co/mcp';
const DEFAULT_MCP_REMOTE_URL = MCP_SERVER_WEBSITE_URL;

export interface ServerCardIcon {
	src: string;
	mimeType?: string;
	sizes?: string[];
	theme?: 'light' | 'dark';
}

export const MCP_SERVER_ICONS: readonly ServerCardIcon[] = [
	{
		src: 'https://huggingface.co/favicon.ico',
	},
];

interface ServerCardRemote {
	type: 'streamable-http';
	url: string;
}

export interface ServerCard {
	$schema: string;
	name: string;
	version: string;
	description: string;
	title?: string;
	websiteUrl?: string;
	icons?: ServerCardIcon[];
	remotes?: ServerCardRemote[];
}

interface ServerCardOptions {
	bouquet?: string;
}

function isAllowedServerCardBouquet(value: string): boolean {
	return Object.hasOwn(BOUQUETS, value) || (PTC_BOUQUETS as readonly string[]).includes(value);
}

function descriptionForBouquet(bouquet?: string): string {
	if (bouquet === 'ptc') {
		return 'Official MCP server for the Hugging Face Hub (Programmatic Tool Calling bouquet).';
	}
	if (bouquet) {
		return `Official MCP server for the Hugging Face Hub (${bouquet} bouquet).`;
	}
	return 'Official MCP server for the Hugging Face Hub.';
}

export function buildServerCard(
	remoteUrl = DEFAULT_MCP_REMOTE_URL,
	options: ServerCardOptions = {}
): ServerCard {
	return {
		$schema: SERVER_CARD_SCHEMA_URL,
		name: MCP_SERVER_NAME,
		version: SERVER_VERSION,
		description: descriptionForBouquet(options.bouquet),
		title: MCP_SERVER_TITLE,
		websiteUrl: MCP_SERVER_WEBSITE_URL,
		icons: MCP_SERVER_ICONS.map((icon) => ({ ...icon })),
		remotes: [
			{
				type: 'streamable-http',
				url: remoteUrl,
			},
		],
	};
}

interface ServerCardRepresentation {
	body: string;
	etag: string;
}

function createServerCardRepresentation(
	remoteUrl: string,
	options: ServerCardOptions = {}
): ServerCardRepresentation {
	const body = JSON.stringify(buildServerCard(remoteUrl, options));
	return {
		body,
		etag: `"${createHash('sha256').update(body).digest('base64url')}"`,
	};
}

function normalizeEntityTag(tag: string): string {
	return tag.trim().replace(/^W\//u, '');
}

function matchesServerCardEtag(ifNoneMatch: string | string[] | undefined, etag: string): boolean {
	if (ifNoneMatch === undefined) return false;

	const candidates = Array.isArray(ifNoneMatch) ? ifNoneMatch : [ifNoneMatch];
	const normalizedEtag = normalizeEntityTag(etag);
	return candidates.some((candidateList) =>
		candidateList
			.split(',')
			.some((candidate) => candidate.trim() === '*' || normalizeEntityTag(candidate) === normalizedEtag)
	);
}

export function isServerCardRequestUrl(originalUrl: string): boolean {
	const queryStart = originalUrl.indexOf('?');
	const pathname = queryStart === -1 ? originalUrl : originalUrl.slice(0, queryStart);
	return pathname === SERVER_CARD_PATH;
}

function normalizeHostname(hostname: string): string {
	return hostname.trim().toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '').replace(/\.$/u, '');
}

function isLoopbackHostname(hostname: string): boolean {
	const normalized = normalizeHostname(hostname);
	return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

function isConfiguredSelfHostedHostname(hostname: string): boolean {
	const normalized = normalizeHostname(hostname);
	if (
		isIP(normalized) !== 0 ||
		normalized === 'huggingface.co' ||
		normalized === 'hf.co' ||
		normalized.endsWith('.hf.space')
	) {
		return false;
	}

	return (process.env.MCP_ALLOWED_HOSTS ?? '')
		.split(',')
		.map(normalizeHostname)
		.some((allowed) => {
			if (allowed.startsWith('*.')) {
				const suffix = allowed.slice(2);
				return normalized.endsWith(`.${suffix}`) && normalized !== suffix;
			}
			return allowed === normalized;
		});
}

function extractAllowedCardQuery(req: Request): { login: boolean; bouquet?: string } {
	const query = req.query as Record<string, unknown> | undefined;
	if (!query) {
		return { login: false };
	}

	let login = false;
	if (Object.hasOwn(query, 'login')) {
		const rawLogin = query.login;
		const first = Array.isArray(rawLogin) ? rawLogin[0] : rawLogin;
		const normalized = typeof first === 'string' ? first.trim().toLowerCase() : '';
		login = normalized !== 'false' && normalized !== '0';
	}

	let bouquet: string | undefined;
	if (Object.hasOwn(query, 'bouquet')) {
		const rawBouquet = query.bouquet;
		const first = Array.isArray(rawBouquet) ? rawBouquet[0] : rawBouquet;
		if (typeof first === 'string') {
			const normalized = first.trim().toLowerCase();
			if (isAllowedServerCardBouquet(normalized)) {
				bouquet = normalized;
			}
		}
	}

	return { login, bouquet };
}

function appendRemoteQuery(baseUrl: string, query: { login: boolean; bouquet?: string }): string {
	const parts: string[] = [];
	if (query.login) {
		parts.push('login');
	}
	if (query.bouquet) {
		parts.push(`bouquet=${encodeURIComponent(query.bouquet)}`);
	}
	return parts.length > 0 ? `${baseUrl}?${parts.join('&')}` : baseUrl;
}

function remoteUrlForRequest(req: Request): string {
	if (!isLoopbackHostname(req.hostname) && !isConfiguredSelfHostedHostname(req.hostname)) {
		return DEFAULT_MCP_REMOTE_URL;
	}

	const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim();
	const host = forwardedHost || req.get('host');
	return host ? `${req.protocol}://${host}/mcp` : DEFAULT_MCP_REMOTE_URL;
}

export function handleServerCardRequest(req: Request, res: Response): void {
	const cardQuery = extractAllowedCardQuery(req);
	const remoteUrl = appendRemoteQuery(remoteUrlForRequest(req), cardQuery);
	const representation = createServerCardRepresentation(remoteUrl, { bouquet: cardQuery.bouquet });
	res.setHeader('Content-Type', SERVER_CARD_MEDIA_TYPE);
	res.setHeader('Cache-Control', 'public, max-age=3600');
	res.setHeader('ETag', representation.etag);
	res.vary('X-Forwarded-Host');
	res.vary('X-Forwarded-Proto');

	if (matchesServerCardEtag(req.headers['if-none-match'], representation.etag)) {
		res.status(304).end();
		return;
	}

	res.status(200).send(representation.body);
}
