import { z } from 'zod';
import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerResult } from '@modelcontextprotocol/server';
import {
	JOB_STATUS_CHANGED,
	JOB_STATUS_CHANGED_DESCRIPTOR,
	createJobPoller,
	type JobEventsOptions,
} from './job-events.js';
import { CHANGELOG_PUBLISHED, CHANGELOG_DESCRIPTOR, pollChangelog } from './changelog-events.js';

// Experimental MCP Events extension (SEP-3415), poll delivery only.
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const EVENTS_LIST_METHOD = 'events/list';
export const EVENTS_POLL_METHOD = 'events/poll';
export const EVENTS_STREAM_METHOD = 'events/stream';
export const EVENTS_SUBSCRIBE_METHOD = 'events/subscribe';
export const EVENTS_UNSUBSCRIBE_METHOD = 'events/unsubscribe';

/** The SEP-3415 methods that carry `params.name` and so an `Mcp-Name` header. */
const NAMED_EVENT_METHODS: readonly string[] = [
	EVENTS_POLL_METHOD,
	EVENTS_STREAM_METHOD,
	EVENTS_SUBSCRIBE_METHOD,
	EVENTS_UNSUBSCRIBE_METHOD,
];

/** Every SEP-3415 method this server answers. */
export const EVENT_METHODS: ReadonlySet<string> = new Set([EVENTS_LIST_METHOD, ...NAMED_EVENT_METHODS]);

export function isEventMethod(method: unknown): boolean {
	return typeof method === 'string' && EVENT_METHODS.has(method);
}

// SEP-3415 error code for an unknown or unavailable event.
const NOT_FOUND = -32023;

// SEP-3415 error code for a delivery mode an event type does not offer.
const UNSUPPORTED = -32026;

// SEP-3415 error code for a principal that may not make this request.
const FORBIDDEN = -32024;

// Core transport code for a routing header that disagrees with the body.
export const HEADER_MISMATCH = -32020;

const ISO_DATE_PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';
const BASE64_CANONICAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

const EventsListParamsSchema = z.looseObject({
	cursor: z.string().nullish(),
});

const EventsPollParamsSchema = z.looseObject({
	name: z.string(),
	arguments: z.record(z.string(), z.unknown()).optional(),
	cursor: z.string().nullish(),
	maxAgeMs: z.number().int().nonnegative().optional(),
	maxEvents: z.number().int().min(1).optional(),
});

export type EventsPollParams = z.infer<typeof EventsPollParamsSchema>;

const EventsNamedParamsSchema = z.looseObject({ name: z.string() });

export interface EventsPollResult extends Record<string, unknown> {
	resultType: 'complete';
	events: Array<{ eventId: string; name: string; timestamp: string; data: Record<string, unknown> }>;
	cursor: string;
	truncated: boolean;
	hasMore: boolean;
	nextPollMs: number;
}

export function eventNameForMetrics(name: unknown): string {
	return name === JOB_STATUS_CHANGED || name === CHANGELOG_PUBLISHED ? name : '[unknown]';
}

export interface ModernStandardHeaders {
	protocolVersion?: string | string[];
	mcpMethod?: string | string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strip RFC 9110 optional whitespace (SP / HTAB) around a header field value. */
function stripHttpOws(value: string): string {
	let start = 0;
	while (start < value.length && (value.charCodeAt(start) === 9 || value.charCodeAt(start) === 32)) {
		start += 1;
	}
	let end = value.length;
	while (end > start && (value.charCodeAt(end - 1) === 9 || value.charCodeAt(end - 1) === 32)) {
		end -= 1;
	}
	return start === 0 && end === value.length ? value : value.slice(start, end);
}

function decodeMcpNameHeader(value: string): string | undefined {
	if (!(value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX))) {
		return value;
	}
	const b64 = value.slice(BASE64_SENTINEL_PREFIX.length, value.length - BASE64_SENTINEL_SUFFIX.length);
	if (!BASE64_CANONICAL.test(b64)) return undefined;
	try {
		const binary = atob(b64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i += 1) {
			bytes[i] = binary.charCodeAt(i);
		}
		return UTF8_FATAL_DECODER.decode(bytes);
	} catch {
		return undefined;
	}
}

/**
 * True only when the modern JSON-RPC envelope and preceding standard headers will pass
 * the SDK's inbound validation rungs, so we do not mask earlier ladder errors.
 */
function passesPrecedingModernLadderRungs(body: unknown, standardHeaders: ModernStandardHeaders): boolean {
	if (!isPlainObject(body) || body.jsonrpc !== '2.0') return false;
	if (typeof body.id !== 'string' && typeof body.id !== 'number') return false;
	if (!isPlainObject(body.params) || !isPlainObject(body.params._meta)) return false;

	const meta = body.params._meta;
	const claimedVersion = meta['io.modelcontextprotocol/protocolVersion'];
	if (typeof claimedVersion !== 'string' || !supportsEventsProtocol(claimedVersion, 'modern')) return false;

	const clientInfo = meta['io.modelcontextprotocol/clientInfo'];
	if (
		clientInfo !== undefined &&
		(!isPlainObject(clientInfo) || typeof clientInfo.name !== 'string' || typeof clientInfo.version !== 'string')
	) {
		return false;
	}
	const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
	if (capabilities !== undefined && !isPlainObject(capabilities)) return false;
	const progressToken = meta.progressToken;
	if (progressToken !== undefined && typeof progressToken !== 'string' && typeof progressToken !== 'number') {
		return false;
	}

	if (
		typeof standardHeaders.protocolVersion !== 'string' ||
		stripHttpOws(standardHeaders.protocolVersion) !== claimedVersion
	) {
		return false;
	}
	if (typeof standardHeaders.mcpMethod !== 'string' || stripHttpOws(standardHeaders.mcpMethod) !== EVENTS_POLL_METHOD) {
		return false;
	}
	return true;
}

/**
 * SEP-3415 requires `Mcp-Name` to equal `params.name` on events/poll. The SDK checks
 * this header only for its own name-bearing methods, so the transport calls this.
 * Returns a reason when the request must be rejected with 400 HeaderMismatch.
 */
export function eventsNameHeaderMismatch(
	body: unknown,
	header: string | string[] | undefined,
	standardHeaders?: ModernStandardHeaders
): string | null {
	const request = body as { method?: unknown; params?: { name?: unknown } } | undefined;
	const name = request?.params?.name;
	// A missing or non-string name is the handler's InvalidParams, not a header problem.
	if (!NAMED_EVENT_METHODS.some((method) => method === request?.method) || typeof name !== 'string') return null;
	if (standardHeaders !== undefined && !passesPrecedingModernLadderRungs(body, standardHeaders)) return null;
	const required = `Mcp-Name header is required for ${String(request?.method)}`;
	if (typeof header !== 'string') return required;
	const normalized = stripHttpOws(header);
	if (!normalized && name !== '') return required;
	const decoded = decodeMcpNameHeader(normalized);
	if (decoded === undefined) return 'Mcp-Name header carries an invalid Base64 sentinel value';
	return decoded === name ? null : 'Mcp-Name header does not match params.name';
}

/** Events are opt-in while the extension is experimental. */
export function eventsEnabled(): boolean {
	return process.env.MCP_EVENTS_ENABLED === 'true';
}

/** SEP-3415 is defined for modern-era protocol revision 2026-07-28 and later. */
export function supportsEventsProtocol(
	protocolVersion: string | undefined,
	protocolEra: 'modern' | 'legacy' = 'modern'
): boolean {
	return (
		protocolEra === 'modern' &&
		protocolVersion !== undefined &&
		ISO_DATE_PROTOCOL_VERSION.test(protocolVersion) &&
		protocolVersion >= '2026-07-28'
	);
}

/**
 * @param principal the authenticated user, if any. Webhook operations (`events/subscribe`,
 * `events/unsubscribe`) without one get `Forbidden`, as SEP-3415 requires.
 */
export function registerEvents(server: McpServer, jobOptions?: JobEventsOptions, principal?: string): void {
	const pollJob = jobOptions && createJobPoller(jobOptions);
	const events = pollJob ? [JOB_STATUS_CHANGED_DESCRIPTOR, CHANGELOG_DESCRIPTOR] : [CHANGELOG_DESCRIPTOR];

	server.server.setRequestHandler(
		EVENTS_LIST_METHOD,
		{ params: EventsListParamsSchema },
		({ cursor }): ServerResult => {
			if (cursor != null) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor');
			}
			return { resultType: 'complete', events } as ServerResult;
		}
	);

	server.server.setRequestHandler(
		EVENTS_POLL_METHOD,
		{ params: EventsPollParamsSchema },
		async (params): Promise<ServerResult> => {
			if (params.name === CHANGELOG_PUBLISHED) return (await pollChangelog(params)) as ServerResult;
			if (params.name === JOB_STATUS_CHANGED && pollJob) return (await pollJob(params)) as ServerResult;
			throw new ProtocolError(NOT_FOUND as ProtocolErrorCode, 'NotFound', { kind: 'event' });
		}
	);

	// Every event type here offers poll only. Push and webhook requests get Unsupported, so a
	// client can tell a mode this server lacks from a server without the extension.
	const names = new Set(events.map((event) => event.name));
	const requirePrincipal = (): void => {
		if (!principal) {
			throw new ProtocolError(FORBIDDEN as ProtocolErrorCode, 'Forbidden', {
				reason: 'Webhook subscriptions require an authenticated principal',
			});
		}
	};
	for (const [method, mode] of [
		[EVENTS_STREAM_METHOD, 'push'],
		[EVENTS_SUBSCRIBE_METHOD, 'webhook'],
	] as const) {
		server.server.setRequestHandler(method, { params: EventsNamedParamsSchema }, ({ name }): ServerResult => {
			if (mode === 'webhook') requirePrincipal();
			if (!names.has(name)) {
				throw new ProtocolError(NOT_FOUND as ProtocolErrorCode, 'NotFound', { kind: 'event' });
			}
			throw new ProtocolError(UNSUPPORTED as ProtocolErrorCode, 'Unsupported', {
				feature: 'deliveryMode',
				value: mode,
			});
		});
	}
	server.server.setRequestHandler(EVENTS_UNSUBSCRIBE_METHOD, { params: z.looseObject({}) }, (): ServerResult => {
		requirePrincipal();
		throw new ProtocolError(NOT_FOUND as ProtocolErrorCode, 'NotFound', { kind: 'subscription' });
	});
}
