import { authCapabilitiesFingerprint, type AuthCapabilities } from '@llmindset/hf-mcp';
import { isPtcProfile, validatePtcMix } from '../ptc/profile.js';
import { eventsLiveMetrics } from '../utils/events-live-metrics.js';
import { skillsLiveMetrics, isSkillDocumentUri } from '../utils/skills-live-metrics.js';
import {
	BaseTransport,
	type ServerRequestContext,
	type SessionMetadata,
	type ServerFactory,
} from './base-transport.js';
import {
	createMcpHandler,
	isJSONRPCNotification,
	isJSONRPCRequest,
	isJsonContentType,
	SUPPORTED_PROTOCOL_VERSIONS,
	isLegacyRequest,
	McpServer,
	type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { NodeStreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import { logger } from '../utils/logger.js';
import type { Request, Response, Express } from 'express';
import { JsonRpcErrors, extractJsonRpcId } from './json-rpc-errors.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractQueryParamsToHeaders } from '../utils/query-params.js';
import { isBrowser } from '../utils/browser-detection.js';
import { buildOAuthResourceHeader } from '../utils/oauth-resource.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { logSystemEvent } from '../utils/query-logger.js';
import type { MetricsCounter } from '../../shared/transport-metrics.js';
import { IpcTimeoutError, clusterWorkerId, isClusterWorker } from '../cluster/ipc.js';
import { forwardModernClientEnter, forwardModernClientExit, remoteClaimTempLogSlot } from '../cluster/metrics-hub.js';
import {
	LocalSessionStore,
	sanitizeClientCapabilities,
	SessionRegistry,
	type SessionListResult,
	type SessionRecord,
	type SessionStore,
} from '../sessions/session-registry.js';
import { disabledToolCallName, disabledToolMessage } from '../utils/disabled-tools.js';
import { isClientDenied } from '../../shared/client-denylist.js';
import { getSkillCatalog, peekSkillCatalog } from '../skills/skill-catalog-cache.js';
import { resolveCatalogSkillForUri } from '../skills/skill-filter.js';
import { listSkillResources, readSkillResource, readSkillDirectory } from '../skills/skill-resource-data.js';
import type { SkillProfile } from '../skills/skill-types.js';
import {
	RESOURCES_DIRECTORY_READ_METHOD,
	ResourcesDirectoryReadParamsSchema,
} from '../skills/skill-directory-schema.js';
import { SKILLS_GET_METHOD, SKILLS_LIST_METHOD } from '../skills/skill-method-schema.js';
import {
	EVENTS_EXTENSION,
	EVENTS_LIST_METHOD,
	EVENTS_POLL_METHOD,
	HEADER_MISMATCH,
	JOB_STATUS_CHANGED,
	eventsNameHeaderMismatch,
	jobEventsEnabled,
	supportsEventsProtocol,
} from '../events/job-events.js';
import { extractAuthBouquetAndMix } from '../utils/auth-utils.js';
import { getProxyToolsConfig } from '../utils/proxy-tools-config.js';
import { BOUQUET_FALLBACK } from '../../shared/settings.js';
import {
	TAG_MISMATCH_MESSAGE,
	checkKnownTagsAgainstMemo,
	definitionTagsMemoKey,
	definitionTagsPolicy,
	hasDiscoverTagClaim,
	hasKnownTags,
	type DefinitionTagsPolicy,
	type TagMismatchData,
} from '../definition-tags/index.js';
import type { AppSettings } from '../../shared/settings.js';
import { getErrorLogFields } from '../utils/observability.js';
import { isProgressToken } from '../utils/progress-token.js';
import type { ServerDiscoverOutcome, SubscriptionMethod } from '../../shared/transport-metrics.js';
import { handleServerCardRequest, SERVER_CARD_PATH } from '../server-card.js';
import { getDirectToolCallSettings, withoutDiscoverySelectionHeaders } from '../utils/direct-tool-settings.js';
import {
	logSkillEvent,
	type SkillEventLogger,
	type SkillEventName,
	type SkillEventLoggerOptions,
} from '../utils/skill-event-logger.js';
import { logMcpEvent, type McpEventLogger, type McpEventLoggerOptions } from '../utils/mcp-event-logger.js';
import type { EventMetricMethod, EventMetricOutcome } from '../../shared/events-metrics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resource methods that build the full server and thus expose the Skills surface.
const RESOURCE_METHODS = new Set([
	'resources/list',
	'resources/read',
	'resources/templates/list',
	RESOURCES_DIRECTORY_READ_METHOD,
]);
const SKILL_METHODS = new Set([SKILLS_LIST_METHOD, SKILLS_GET_METHOD]);
// Experimental SEP-3415 methods. The full server registers them only when events are enabled.
const EVENT_METHODS = new Set([EVENTS_LIST_METHOD, EVENTS_POLL_METHOD]);
const FULL_SERVER_METHODS = new Set([
	'tools/list',
	'tools/call',
	'initialize',
	...RESOURCE_METHODS,
	...SKILL_METHODS,
	...EVENT_METHODS,
]);
// Resource-subscription methods we never support (skills are static — nothing to
// notify `resources/updated` about). Rejected cheaply before any server is built.
const UNSUPPORTED_SUBSCRIBE_METHODS = new Set(['resources/subscribe', 'resources/unsubscribe']);
const UNSUPPORTED_PROMPT_METHODS = new Set(['prompts/list', 'prompts/get']);
export const MAX_METRICS_RESPONSE_CAPTURE_BYTES = 64 * 1024;

interface JsonRpcRequestBody {
	method?: string;
	id?: string | number | null;
	params?: {
		uri?: unknown;
		cursor?: unknown;
		clientInfo?: unknown;
		capabilities?: unknown;
		protocolVersion?: unknown;
		name?: string;
		arguments?: unknown;
		maxAgeMs?: unknown;
		notifications?: unknown;
		_meta?: Record<string, unknown>;
	};
}

export interface ClassifiedSkillRequest {
	methodName: SkillEventName;
	cursorSupplied: boolean;
	targetUri?: string;
}

interface SkillEventContext {
	clientSessionId?: string;
	requestId?: string;
	protocolEra: 'legacy' | 'modern';
	protocolVersion?: string;
	userHash?: string;
	isAuthenticated: boolean;
	profile?: SkillProfile;
	clientInfo?: { name: string; version: string };
}

export function classifySkillRequest(requestBody: unknown): ClassifiedSkillRequest | null {
	if (typeof requestBody !== 'object' || requestBody === null || Array.isArray(requestBody)) {
		return null;
	}
	const body = requestBody as JsonRpcRequestBody;
	const cursorSupplied = body.params?.cursor !== undefined;

	if (body.method === SKILLS_LIST_METHOD) {
		return { methodName: 'skills/list', cursorSupplied };
	}
	if (body.method === SKILLS_GET_METHOD) {
		return {
			methodName: 'skills/get',
			cursorSupplied: false,
			...(typeof body.params?.uri === 'string' ? { targetUri: body.params.uri } : {}),
		};
	}

	const uri = body.params?.uri;
	if (typeof uri !== 'string' || !uri.startsWith('skill://')) {
		return null;
	}
	if (body.method === 'resources/read') {
		return { methodName: 'skills/resource-read', cursorSupplied: false, targetUri: uri };
	}
	if (body.method === RESOURCES_DIRECTORY_READ_METHOD) {
		return { methodName: 'skills/directory-read', cursorSupplied, targetUri: uri };
	}
	return null;
}

export interface ClassifiedMcpEventRequest {
	methodName: EventMetricMethod;
	eventName?: string;
	cursorSupplied: boolean;
	maxAgeMsSupplied: boolean;
}

export function classifyMcpEventRequest(requestBody: unknown): ClassifiedMcpEventRequest | null {
	if (typeof requestBody !== 'object' || requestBody === null || Array.isArray(requestBody)) {
		return null;
	}
	if (isJSONRPCNotification(requestBody)) {
		return null;
	}
	const body = requestBody as JsonRpcRequestBody;
	const cursorSupplied = body.params?.cursor !== undefined && body.params?.cursor !== null;
	const maxAgeMsSupplied = body.params?.maxAgeMs !== undefined;

	if (body.method === EVENTS_LIST_METHOD) {
		return { methodName: 'events/list', cursorSupplied, maxAgeMsSupplied: false };
	}
	if (body.method === EVENTS_POLL_METHOD) {
		const rawName = body.params?.name;
		const eventName =
			typeof rawName === 'string' && rawName.length > 0
				? rawName === JOB_STATUS_CHANGED
					? JOB_STATUS_CHANGED
					: '[unknown]'
				: undefined;
		return {
			methodName: 'events/poll',
			...(eventName ? { eventName } : {}),
			cursorSupplied,
			maxAgeMsSupplied,
		};
	}
	return null;
}

export function classifyMcpEventOutcome(options: {
	methodName: EventMetricMethod;
	httpStatus: number;
	response?: CapturedResponseSummary;
	overrideOutcome?: EventMetricOutcome;
}): EventMetricOutcome {
	if (options.overrideOutcome) return options.overrideOutcome;
	const { methodName, httpStatus, response } = options;
	if (httpStatus < 400 && httpStatus !== 202 && response?.isError === false && response.eventsCount !== undefined) {
		if (methodName === 'events/list') return 'ok';
		if (response.eventsTruncated === true) return 'truncated';
		return response.eventsCount > 0 ? 'delivered' : 'empty';
	}
	switch (response?.jsonRpcErrorCode) {
		case HEADER_MISMATCH:
			return 'header_mismatch';
		case -32023:
			return 'not_found';
		case -32024:
			return 'forbidden';
		case -32602:
			return 'invalid_params';
		case -32601:
			return 'method_not_found';
		default:
			return 'error';
	}
}

interface ModernRequestData {
	responseCapture: MetricsResponseCapture;
	headers: Record<string, string>;
	factoryHeaders: Record<string, string>;
	clientInfo?: { name: string; version: string };
	requestId: string;
	isAuthenticated: boolean;
	authenticatedUser?: ServerRequestContext['authenticatedUser'];
	capabilities: AuthCapabilities;
	useFullServer: boolean;
	skipGradio: boolean;
	/** Ineligible discovery keeps the cheap fallback selection (no tags advertised). */
	discoveryOnly: boolean;
	definitionTags?: DefinitionTagsPolicy;
	userSettings?: AppSettings;
	protocolVersion: string;
	clientCapabilities: Record<string, unknown>;
	userHash?: string;
}

const SUBSCRIPTION_BOOLEAN_FILTER_FIELDS = ['toolsListChanged', 'promptsListChanged', 'resourcesListChanged'] as const;
const SUBSCRIPTION_FILTER_FIELDS = new Set<string>([...SUBSCRIPTION_BOOLEAN_FILTER_FIELDS, 'resourceSubscriptions']);

function resourceSubscriptionCountBucket(length: number): string {
	if (length === 0) return '0';
	if (length === 1) return '1';
	if (length <= 10) return '2-10';
	if (length <= 100) return '11-100';
	return '101+';
}

/**
 * Produce a low-cardinality summary of subscription intent. In particular,
 * never retain resource URIs from the modern listen filter.
 */
export function summarizeSubscriptionRequest(method: SubscriptionMethod, params: unknown): string {
	if (method !== 'subscriptions/listen') {
		if (typeof params !== 'object' || params === null || Array.isArray(params) || !('uri' in params)) {
			return 'uri:missing';
		}
		return typeof params.uri === 'string' ? 'uri:present' : 'uri:invalid';
	}

	if (typeof params !== 'object' || params === null || Array.isArray(params) || !('notifications' in params)) {
		return 'notifications:missing';
	}
	const notificationValue = params.notifications;
	if (typeof notificationValue !== 'object' || notificationValue === null || Array.isArray(notificationValue)) {
		return 'notifications:invalid';
	}
	const notifications = notificationValue as Record<string, unknown>;

	const parts: string[] = [];
	for (const field of SUBSCRIPTION_BOOLEAN_FILTER_FIELDS) {
		if (!(field in notifications)) continue;
		const value = notifications[field];
		parts.push(`${field}:${typeof value === 'boolean' ? String(value) : 'invalid'}`);
	}

	if ('resourceSubscriptions' in notifications) {
		const subscriptions = notifications.resourceSubscriptions;
		if (Array.isArray(subscriptions) && subscriptions.every((uri) => typeof uri === 'string')) {
			parts.push(`resourceSubscriptions:${resourceSubscriptionCountBucket(subscriptions.length)}`);
		} else {
			parts.push('resourceSubscriptions:invalid');
		}
	}

	if (Object.keys(notifications).some((field) => !SUBSCRIPTION_FILTER_FIELDS.has(field))) {
		parts.push('unknownFields:present');
	}

	return parts.length > 0 ? `notifications:${parts.join(',')}` : 'notifications:empty';
}

export interface CapturedResponseSummary {
	isError: boolean | undefined;
	jsonRpcErrorCode?: number;
	responseItemCount?: number;
	eventsCount?: number;
	eventsTruncated?: boolean;
	advertisesEvents?: boolean;
	truncated?: boolean;
}

function extractEventResponseFields(result: unknown): {
	eventsCount?: number;
	eventsTruncated?: boolean;
	advertisesEvents?: boolean;
} {
	if (typeof result !== 'object' || result === null || Array.isArray(result)) {
		return {};
	}
	const record = result as Record<string, unknown>;
	const fields: { eventsCount?: number; eventsTruncated?: boolean; advertisesEvents?: boolean } = {};
	if (Array.isArray(record.events)) {
		fields.eventsCount = record.events.length;
	}
	if (typeof record.truncated === 'boolean') {
		fields.eventsTruncated = record.truncated;
	}
	const capabilities = record.capabilities;
	if (typeof capabilities === 'object' && capabilities !== null && !Array.isArray(capabilities)) {
		const extensions = (capabilities as Record<string, unknown>).extensions;
		if (
			typeof extensions === 'object' &&
			extensions !== null &&
			!Array.isArray(extensions) &&
			Object.hasOwn(extensions, EVENTS_EXTENSION)
		) {
			fields.advertisesEvents = true;
		}
	}
	return fields;
}

function getResponseItemCount(result: unknown): number | undefined {
	if (typeof result !== 'object' || result === null || Array.isArray(result)) {
		return undefined;
	}
	const record = result as Record<string, unknown>;
	for (const field of ['skills', 'resources', 'contents']) {
		const value = record[field];
		if (Array.isArray(value)) {
			return value.length;
		}
	}
	return typeof record.skill === 'object' && record.skill !== null ? 1 : undefined;
}

function inspectResponseBody(body: string): CapturedResponseSummary {
	const ssePayloads = body
		.split(/\r?\n\r?\n/u)
		.map((event) =>
			event
				.split(/\r?\n/u)
				.filter((line) => line === 'data' || line.startsWith('data:'))
				.map((line) => {
					if (line === 'data') return '';
					const value = line.slice(5);
					return value.startsWith(' ') ? value.slice(1) : value;
				})
				.join('\n')
		)
		.filter((payload) => payload.length > 0);
	const payloads = ssePayloads.length > 0 ? ssePayloads : [body];
	let isError = false;
	let jsonRpcErrorCode: number | undefined;
	let responseItemCount: number | undefined;
	let eventsCount: number | undefined;
	let eventsTruncated: boolean | undefined;
	let advertisesEvents: boolean | undefined;

	for (const payload of payloads) {
		try {
			const parsed = JSON.parse(payload) as
				{ error?: unknown; result?: { isError?: unknown } } | { error?: unknown; result?: { isError?: unknown } }[];
			const responses = Array.isArray(parsed) ? parsed : [parsed];
			for (const response of responses) {
				if (response.error !== undefined) {
					isError = true;
					if (
						jsonRpcErrorCode === undefined &&
						typeof response.error === 'object' &&
						response.error !== null &&
						'code' in response.error &&
						typeof response.error.code === 'number'
					) {
						jsonRpcErrorCode = response.error.code;
					}
				}
				if (response.result?.isError === true) {
					isError = true;
				}
				responseItemCount ??= getResponseItemCount(response.result);
				const eventFields = extractEventResponseFields(response.result);
				eventsCount ??= eventFields.eventsCount;
				eventsTruncated ??= eventFields.eventsTruncated;
				if (eventFields.advertisesEvents) advertisesEvents = true;
			}
		} catch {
			// Ignore SSE control events and malformed response fragments.
		}
	}
	return {
		isError,
		...(jsonRpcErrorCode !== undefined ? { jsonRpcErrorCode } : {}),
		...(responseItemCount !== undefined ? { responseItemCount } : {}),
		...(eventsCount !== undefined ? { eventsCount } : {}),
		...(eventsTruncated !== undefined ? { eventsTruncated } : {}),
		...(advertisesEvents ? { advertisesEvents } : {}),
	};
}

export function classifyServerDiscoverOutcome(input: {
	httpStatus: number;
	response: CapturedResponseSummary;
}): ServerDiscoverOutcome {
	const { httpStatus, response } = input;
	if (httpStatus === 401 || httpStatus === 403) return 'authRejected';
	if (response.jsonRpcErrorCode === -32603 || httpStatus >= 500) return 'internalServerError';
	if (response.jsonRpcErrorCode === -32020) return 'headerBodyMismatch';
	if (response.jsonRpcErrorCode === -32022) return 'unsupportedVersion';
	if (
		response.jsonRpcErrorCode === -32700 ||
		response.jsonRpcErrorCode === -32600 ||
		response.jsonRpcErrorCode === -32601 ||
		response.jsonRpcErrorCode === -32602 ||
		httpStatus === 400
	) {
		return 'invalidRequest';
	}
	if (response.truncated) return 'otherError';
	if (httpStatus < 200 || httpStatus >= 300 || response.isError) return 'otherError';
	return 'success';
}

/** Observe only response metadata; never retain tool content or serialized payloads. */
export function observeMetricsResponses(server: McpServer, capture: MetricsResponseCapture): void {
	const originalConnect = server.connect;
	server.connect = async (transport) => {
		const originalSend = transport.send.bind(transport);
		transport.send = (message, ...args) => {
			capture.observe(message);
			return originalSend(message, ...args);
		};
		// The SDK connects once per request; preserve the original method afterwards.
		server.connect = originalConnect;
		await originalConnect.call(server, transport);
	};
}

export class MetricsResponseCapture {
	private readonly chunks: Buffer[] = [];
	private capturedBytes = 0;
	private truncated = false;
	private observedSummary?: CapturedResponseSummary;

	observe(message: unknown): void {
		if (typeof message !== 'object' || message === null) return;
		const response = message as { result?: unknown; error?: { code?: unknown } };
		if (!('result' in response) && !('error' in response)) return;
		const result = response.result as { isError?: unknown } | undefined;
		const summary = (this.observedSummary ??= { isError: false });
		summary.isError ||= response.error !== undefined || result?.isError === true;
		if (typeof response.error?.code === 'number') summary.jsonRpcErrorCode ??= response.error.code;
		summary.responseItemCount ??= getResponseItemCount(response.result);
		const eventFields = extractEventResponseFields(response.result);
		summary.eventsCount ??= eventFields.eventsCount;
		summary.eventsTruncated ??= eventFields.eventsTruncated;
		if (eventFields.advertisesEvents) summary.advertisesEvents = true;
	}

	add(chunk: unknown): void {
		if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return;

		const remainingBytes = MAX_METRICS_RESPONSE_CAPTURE_BYTES - this.capturedBytes;
		if (remainingBytes <= 0) {
			this.truncated = true;
			return;
		}

		if (typeof chunk === 'string') {
			const candidate = Buffer.from(chunk.slice(0, remainingBytes));
			const captured = candidate.subarray(0, remainingBytes);
			if (captured.length > 0) {
				this.chunks.push(Buffer.from(captured));
				this.capturedBytes += captured.length;
			}
			if (chunk.length > remainingBytes || candidate.length > remainingBytes) {
				this.truncated = true;
			}
			return;
		}

		const captured = chunk.subarray(0, remainingBytes);
		if (captured.length > 0) {
			this.chunks.push(Buffer.from(captured));
			this.capturedBytes += captured.length;
		}
		if (chunk.length > remainingBytes) {
			this.truncated = true;
		}
	}

	isError(): boolean | undefined {
		return this.summary().isError;
	}

	summary(): CapturedResponseSummary {
		if (this.observedSummary) return { ...this.observedSummary };
		if (this.truncated) return { isError: undefined, truncated: true };
		return inspectResponseBody(Buffer.concat(this.chunks, this.capturedBytes).toString('utf8'));
	}
}

/**
 * Stateless HTTP JSON transport implementation
 * Creates a new server AND transport instance for each request to ensure complete isolation
 *
 * In analytics mode (ANALYTICS_MODE=true), maintains session tracking for analytics purposes
 * without affecting the stateless nature of request processing
 */
export interface StatelessHttpTransportOptions {
	metrics?: MetricsCounter;
	sessionStore?: SessionStore;
	mcpEventLogger?: McpEventLogger;
}

export class StatelessHttpTransport extends BaseTransport {
	private readonly analyticsMode: boolean;
	private readonly sessionStore: SessionStore;
	private readonly tempLogMax: number;
	private tempLogCounter: number = 0;
	private tempLogOriginalCount: number = 0;
	private readonly modernRequestStorage = new AsyncLocalStorage<ModernRequestData>();
	private modernHandler?: McpHttpHandler;
	private modernNodeHandler?: ReturnType<typeof toNodeHandler>;
	private readonly skillEventLogger: SkillEventLogger;
	private readonly mcpEventLogger: McpEventLogger;

	private trackSubscriptionAttempt(
		method: SubscriptionMethod,
		protocolEra: 'legacy' | 'modern',
		protocolVersion: string,
		params: unknown,
		clientInfo?: { name: string; version: string }
	): void {
		this.metrics.trackSubscriptionAttempt({
			method,
			protocolEra,
			protocolVersion,
			clientName: clientInfo?.name,
			clientVersion: clientInfo?.version,
			requestShape: summarizeSubscriptionRequest(method, params),
		});
	}

	constructor(
		serverFactory: ServerFactory,
		app: Express,
		skillEventLogger: SkillEventLogger = logSkillEvent,
		options: StatelessHttpTransportOptions = {}
	) {
		super(serverFactory, app, options.metrics);
		this.skillEventLogger = skillEventLogger;
		this.mcpEventLogger = options.mcpEventLogger ?? logMcpEvent;
		this.analyticsMode = process.env.ANALYTICS_MODE === 'true';
		this.tempLogMax = parseInt(process.env.TEMPLOG_MAX || '0', 10);
		this.sessionStore =
			options.sessionStore ??
			new LocalSessionStore(
				new SessionRegistry({
					metrics: this.metrics,
					idleTtlMs: this.analyticsMode ? undefined : 0,
				})
			);

		if (this.analyticsMode) {
			logger.info('Analytics mode enabled for stateless HTTP transport.');
		}

		if (this.tempLogMax > 0) {
			logger.info(`Temporary logging available with max count: ${this.tempLogMax}`);
		}
	}

	private recordSkillEvent(
		requestBody: JsonRpcRequestBody | undefined,
		startTime: number,
		success: boolean,
		context: SkillEventContext,
		responseItemCount?: number
	): void {
		const classified = classifySkillRequest(requestBody);
		if (!classified) return;

		const skillPath = resolveCatalogSkillForUri(peekSkillCatalog(), classified.targetUri)?.skillPath;
		skillsLiveMetrics.record({
			method: classified.methodName,
			success,
			skillDocument: isSkillDocumentUri(classified.targetUri),
			clientName: context.clientInfo?.name,
			clientVersion: context.clientInfo?.version,
			profile: context.profile,
			isAuthenticated: context.isAuthenticated,
			skillPath,
		});

		const options: SkillEventLoggerOptions = {
			clientSessionId: context.clientSessionId,
			requestId: context.requestId,
			protocolEra: context.protocolEra,
			protocolVersion: context.protocolVersion,
			userHash: context.userHash,
			isAuthenticated: context.isAuthenticated,
			clientName: context.clientInfo?.name,
			clientVersion: context.clientInfo?.version,
			durationMs: Date.now() - startTime,
			success,
			cursorSupplied: classified.cursorSupplied,
			targetUri: classified.targetUri,
			responseItemCount,
		};

		try {
			this.skillEventLogger(classified.methodName, options);
		} catch (error) {
			logger.warn({ error, methodName: classified.methodName }, 'Failed to record Skills protocol event');
		}
	}

	private recordMcpEvent(
		requestBody: JsonRpcRequestBody | undefined,
		startTime: number,
		httpStatus: number,
		context: SkillEventContext,
		response?: CapturedResponseSummary,
		overrideOutcome?: EventMetricOutcome,
		overrideErrorCode?: number
	): void {
		const classified = classifyMcpEventRequest(requestBody);
		if (!classified) return;

		const outcome = classifyMcpEventOutcome({
			methodName: classified.methodName,
			httpStatus,
			response,
			overrideOutcome,
		});
		const success = outcome === 'ok' || outcome === 'delivered' || outcome === 'empty' || outcome === 'truncated';
		const deliveredEventCount =
			classified.methodName === 'events/poll' && success ? (response?.eventsCount ?? 0) : undefined;
		const truncated = classified.methodName === 'events/poll' && success ? response?.eventsTruncated : undefined;
		const errorCode = overrideErrorCode ?? response?.jsonRpcErrorCode;

		eventsLiveMetrics.record({
			method: classified.methodName,
			eventName: classified.eventName,
			success,
			outcome,
			deliveredEventCount,
			clientName: context.clientInfo?.name,
			clientVersion: context.clientInfo?.version,
		});

		const options: McpEventLoggerOptions = {
			clientSessionId: context.clientSessionId,
			requestId: context.requestId,
			protocolEra: context.protocolEra,
			protocolVersion: context.protocolVersion,
			userHash: context.userHash,
			isAuthenticated: context.isAuthenticated,
			clientName: context.clientInfo?.name,
			clientVersion: context.clientInfo?.version,
			eventName: classified.eventName,
			durationMs: Date.now() - startTime,
			success,
			outcome,
			errorCode,
			cursorSupplied: classified.cursorSupplied,
			maxAgeMsSupplied: classified.maxAgeMsSupplied,
			deliveredEventCount,
			truncated,
		};

		try {
			this.mcpEventLogger(classified.methodName, options);
		} catch (error) {
			logger.warn({ error, methodName: classified.methodName }, 'Failed to record MCP event protocol request');
		}
	}

	/**
	 * Determines if a request should be handled by the full server
	 * or can be handled by the stub responder
	 */
	private shouldHandle(requestBody: unknown, clientName?: string, userAgent?: string, eventsEligible = false): boolean {
		const body = requestBody as { method?: string } | undefined;
		const method = body?.method;

		if (method && FULL_SERVER_METHODS.has(method)) {
			if (EVENT_METHODS.has(method) && !eventsEligible) {
				return false;
			}
			// Denied clients (e.g. cursor-vscode flooding the resource surface) get no
			// resources: route their resource list/read to the stub responder so the
			// full Skills server is never built for them.
			if (
				(RESOURCE_METHODS.has(method) || SKILL_METHODS.has(method) || EVENT_METHODS.has(method)) &&
				isClientDenied(clientName, userAgent)
			) {
				return false;
			}
			return true;
		}

		// All other requests can be handled by stub responder
		return false;
	}

	private requestsProgress(requestBody: unknown): boolean {
		const body = requestBody as { method?: unknown; params?: { _meta?: { progressToken?: unknown } } } | undefined;
		const token = body?.params?._meta?.progressToken;
		return body?.method === 'tools/call' && isProgressToken(token);
	}

	private hasProxyAppResources(): boolean {
		return getProxyToolsConfig().some((config) => {
			const ui = config.meta?.ui;
			return (
				typeof ui === 'object' &&
				ui !== null &&
				'resourceUri' in ui &&
				typeof ui.resourceUri === 'string' &&
				ui.resourceUri.startsWith('ui://')
			);
		});
	}

	private async tryHandleStaticResourceRequest(
		req: Request,
		res: Response,
		requestBody: JsonRpcRequestBody | undefined,
		clientInfo: { name: string; version: string } | undefined,
		startTime: number,
		eventContext: SkillEventContext
	): Promise<boolean> {
		const method = requestBody?.method;
		if (isPtcProfile(req.headers as Record<string, string>)) return false;
		if (!method || !RESOURCE_METHODS.has(method)) return false;

		// This shortcut runs before the SDK transport. Only bypass it for requests
		// satisfying its POST validation; leave rejection bodies and validation order
		// to the SDK. Use SDK validators for media types and JSON-RPC (including
		// id, params and _meta), rather than maintaining a second message schema.
		const accept = req.headers.accept;
		const contentType = req.headers['content-type'];
		const protocolVersion = req.headers['mcp-protocol-version'];
		if (
			typeof accept !== 'string' ||
			!accept.includes('application/json') ||
			!accept.includes('text/event-stream') ||
			typeof contentType !== 'string' ||
			!isJsonContentType(contentType) ||
			(protocolVersion !== undefined &&
				(typeof protocolVersion !== 'string' || !SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion))) ||
			!isJSONRPCRequest(req.body)
		) {
			return false;
		}

		// Resource discovery must include dynamic Gradio MCP Apps.
		if (method === 'resources/list' || method === 'resources/templates/list') return false;

		// Preserve the full server path for resource surfaces that are not purely static skills.
		if (this.hasProxyAppResources()) return false;
		if (isClientDenied(clientInfo?.name, req.headers['user-agent'])) return false;

		const catalog = await getSkillCatalog();
		// Curated catalogs carry per-caller visibility filters; let the full server filter them.
		if (!catalog?.entries.length || catalog.hasMcpFilters) return false;

		const id = extractJsonRpcId(req.body);

		if (method === 'resources/list') {
			res.status(200).json({
				jsonrpc: '2.0',
				id,
				result: {
					resources: listSkillResources(catalog),
				},
			});
			this.trackMethodCall('resources/list', startTime, false, clientInfo);
			return true;
		}

		if (method === 'resources/templates/list') {
			res.status(200).json({
				jsonrpc: '2.0',
				id,
				result: {
					resourceTemplates: [],
				},
			});
			this.trackMethodCall('resources/templates/list', startTime, false, clientInfo);
			return true;
		}

		const uri = requestBody?.params?.uri;
		if (method === 'resources/read' && typeof uri === 'string' && uri.startsWith('skill://')) {
			const content = await readSkillResource(catalog, uri);
			if (!content) {
				res.status(200).json(JsonRpcErrors.invalidParams(`Unknown resource URI: ${uri}`, id));
				this.trackMethodCall('resources/read', startTime, true, clientInfo);
				this.recordSkillEvent(requestBody, startTime, false, eventContext);
				return true;
			}

			res.status(200).json({
				jsonrpc: '2.0',
				id,
				result: {
					contents: [content],
				},
			});
			this.trackMethodCall('resources/read', startTime, false, clientInfo);
			this.recordSkillEvent(requestBody, startTime, true, eventContext, 1);
			return true;
		}

		if (method === RESOURCES_DIRECTORY_READ_METHOD && typeof uri === 'string' && uri.startsWith('skill://')) {
			const parsedParams = ResourcesDirectoryReadParamsSchema.safeParse(requestBody.params);
			if (!parsedParams.success) return false;
			const { cursor } = parsedParams.data;
			const listing = readSkillDirectory(catalog, uri, cursor);
			if (!listing) {
				res.status(200).json(JsonRpcErrors.invalidParams(`Not a directory resource: ${uri}`, id));
				this.trackMethodCall(RESOURCES_DIRECTORY_READ_METHOD, startTime, true, clientInfo);
				this.recordSkillEvent(requestBody, startTime, false, eventContext);
				return true;
			}

			res.status(200).json({
				jsonrpc: '2.0',
				id,
				result: listing,
			});
			this.trackMethodCall(RESOURCES_DIRECTORY_READ_METHOD, startTime, false, clientInfo);
			this.recordSkillEvent(requestBody, startTime, true, eventContext, listing.resources.length);
			return true;
		}

		return false;
	}

	private extractModernClientInfo(
		requestBody: JsonRpcRequestBody | undefined
	): { name: string; version: string } | undefined {
		const clientInfo = requestBody?.params?._meta?.['io.modelcontextprotocol/clientInfo'];
		if (typeof clientInfo !== 'object' || clientInfo === null) return undefined;

		const { name, version } = clientInfo as { name?: unknown; version?: unknown };
		return typeof name === 'string' && typeof version === 'string' ? { name, version } : undefined;
	}

	private extractModernProtocolVersion(requestBody: JsonRpcRequestBody | undefined): string {
		const version = requestBody?.params?._meta?.['io.modelcontextprotocol/protocolVersion'];
		return typeof version === 'string' ? version : 'unknown';
	}

	private extractModernClientCapabilities(requestBody: JsonRpcRequestBody | undefined): Record<string, unknown> {
		const capabilities = requestBody?.params?._meta?.['io.modelcontextprotocol/clientCapabilities'];
		return typeof capabilities === 'object' && capabilities !== null && !Array.isArray(capabilities)
			? (sanitizeClientCapabilities(capabilities as Record<string, unknown>) ?? {})
			: {};
	}

	private toWebRequest(req: Request): globalThis.Request {
		const headers = new Headers();
		for (const [name, value] of Object.entries(req.headers)) {
			if (Array.isArray(value)) {
				for (const item of value) headers.append(name, item);
			} else if (value !== undefined) {
				headers.set(name, value);
			}
		}

		const host = req.get('host') || 'localhost';
		return new globalThis.Request(`${req.protocol}://${host}${req.originalUrl}`, {
			method: req.method,
			headers,
			body: JSON.stringify(req.body),
		});
	}

	private setupModernHandler(): void {
		this.modernHandler = createMcpHandler(
			async () => {
				const requestData = this.modernRequestStorage.getStore();
				if (!requestData) {
					throw new Error('Modern MCP server factory called outside a request context');
				}

				if (!requestData.useFullServer) {
					const server = new McpServer({ name: '@huggingface/internal-responder', version: '0.0.1' });
					observeMetricsResponses(server, requestData.responseCapture);
					return server;
				}

				const result = await this.serverFactory(
					requestData.factoryHeaders,
					requestData.discoveryOnly ? BOUQUET_FALLBACK : requestData.userSettings,
					requestData.skipGradio,
					{
						requestId: requestData.requestId,
						definitionTags: requestData.definitionTags,
						isAuthenticated: requestData.isAuthenticated,
						clientInfo: requestData.clientInfo,
						authenticatedUser: requestData.authenticatedUser,
						capabilities: requestData.capabilities,
						discoveryOnly: requestData.discoveryOnly,
						protocolEra: 'modern',
						protocolVersion: requestData.protocolVersion,
						clientCapabilities: requestData.clientCapabilities,
						userHash: requestData.userHash,
					}
				);
				result.server.server.onerror = (error) => {
					this.trackError(undefined, error);
					logger.error(
						{
							...getErrorLogFields(error),
							requestId: requestData.requestId,
							protocolEra: 'modern',
							protocolVersion: requestData.protocolVersion,
							clientName: requestData.clientInfo?.name,
							clientVersion: requestData.clientInfo?.version,
						},
						'Modern HTTP MCP server error'
					);
				};
				observeMetricsResponses(result.server, requestData.responseCapture);
				return result.server;
			},
			{
				legacy: 'reject',
				responseMode: 'auto',
				// This deployment does not publish subscription notifications, so
				// refuse listen streams through the SDK's pre-ack capacity guard.
				maxSubscriptions: 0,
				onerror: (error) => {
					const requestData = this.modernRequestStorage.getStore();
					logger.error(
						{
							...getErrorLogFields(error),
							requestId: requestData?.requestId,
							protocolEra: 'modern',
							protocolVersion: requestData?.protocolVersion,
							clientName: requestData?.clientInfo?.name,
							clientVersion: requestData?.clientInfo?.version,
						},
						'Modern HTTP MCP handler error'
					);
				},
			}
		);
		this.modernNodeHandler = toNodeHandler(this.modernHandler);
	}

	override initialize(): Promise<void> {
		this.setupModernHandler();
		if (this.analyticsMode) {
			this.sessionStore.startSweep();
		}

		this.app.get(SERVER_CARD_PATH, handleServerCardRequest);

		this.app.post('/mcp', async (req: Request, res: Response) => {
			this.trackRequest();
			const legacy = await isLegacyRequest(this.toWebRequest(req));
			if (legacy) {
				await this.handleJsonRpcRequest(req, res);
			} else {
				await this.handleModernRequest(req, res);
			}
		});

		// Serve the MCP welcome page on GET requests (or 405 if strict compliance is enabled)
		this.app.get('/mcp', (req: Request, res: Response) => {
			// Check for strict compliance mode or non-browser client
			if (process.env.MCP_STRICT_COMPLIANCE === 'true' || !isBrowser(req.headers)) {
				this.metrics.trackStaticPageHit(405);
				logger.debug('Rejected GET request to /mcp in strict compliance mode or from non-browser client');
				res
					.status(405)
					.json(JsonRpcErrors.methodNotAllowed(null, 'Method not allowed. Use POST for stateless JSON-RPC requests.'));
				return;
			}

			// Check if the request is not secure and redirect to HTTPS (skip for localhost)
			const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
			const host = req.get('host') || '';
			const isLocalhost =
				host === 'localhost' || host.startsWith('localhost:') || host === '127.0.0.1' || host.startsWith('127.0.0.1:');
			if (!isSecure && !isLocalhost) {
				const httpsUrl = `https://${host}${req.originalUrl}`;
				logger.debug(`Redirecting insecure request to HTTPS: ${httpsUrl}`);
				res.redirect(301, httpsUrl);
				return;
			}

			// Track successful static page hit
			this.metrics.trackStaticPageHit(200);

			// Serve the MCP welcome page (always serve the self-contained version)
			const mcpWelcomePath = path.join(__dirname, '..', '..', 'web', 'mcp-welcome.html');
			res.sendFile(mcpWelcomePath);
		});

		// Handle DELETE requests for analytics tracking
		this.app.delete('/mcp', async (req: Request, res: Response) => {
			this.trackRequest();
			await this.handleDeleteRequest(req, res);
		});

		logger.info('HTTP JSON transport initialized (stateless mode)');
		return Promise.resolve();
	}

	/**
	 * Definition-tag policy for an eligible request, with its memo key. A call with
	 * known tags is checked against the memo first: a match keeps the per-request
	 * shortcuts (`verified`), a remembered mismatch is answered without building a
	 * server (`stale`), and only an unknown entry takes the full path (`checkedCall`),
	 * which computes and remembers the current tags.
	 */
	private resolveDefinitionTags(
		headers: Record<string, string>,
		requestBody: unknown,
		context: {
			userName?: string;
			capabilities: AuthCapabilities;
			clientName?: string;
			protocolVersion?: string;
		}
	): { policy?: DefinitionTagsPolicy; checkedCall: boolean; stale?: TagMismatchData } {
		const base = definitionTagsPolicy(headers);
		if (!base) return { checkedCall: false };
		// For skills-dependent (non-PTC) selections, always verify `server/discover`
		// claims on the full path so an in-flight skills catalog reload can never
		// bypass capability verification; keep the memo fast path for list/primitive calls.
		const bypassMemoForDiscover = !isPtcProfile(headers) && hasDiscoverTagClaim(requestBody);
		const capabilityFingerprint = authCapabilitiesFingerprint(context.capabilities);
		const memoKey = bypassMemoForDiscover
			? undefined
			: definitionTagsMemoKey({
					headers,
					salt: base.salt,
					userName: context.userName,
					capabilityFingerprint,
					clientName: context.clientName,
					protocolVersion: context.protocolVersion,
					disabledTools: process.env.DISABLE_TOOLS,
					eventsEnabled: jobEventsEnabled(),
				});
		const policy: DefinitionTagsPolicy = memoKey === undefined ? base : { ...base, memoKey };
		if (policy.mode === 'ignore') return { policy, checkedCall: false };
		if (!hasKnownTags(requestBody)) return { policy, checkedCall: false };
		if (memoKey === undefined) return { policy, checkedCall: true };
		const verdict = checkKnownTagsAgainstMemo(requestBody, memoKey);
		if (verdict.kind === 'match') return { policy: { ...policy, verified: true }, checkedCall: false };
		if (verdict.kind === 'accept-stale') {
			return {
				policy: { ...policy, verified: true, acceptedStaleTags: verdict.staleTags },
				checkedCall: false,
			};
		}
		if (verdict.kind === 'stale') return { policy, checkedCall: true, stale: verdict.data };
		return { policy, checkedCall: true };
	}

	private async handleModernRequest(req: Request, res: Response): Promise<void> {
		const startTime = Date.now();
		const requestId = randomUUID();
		const headers = req.headers as Record<string, string>;
		extractQueryParamsToHeaders(req, headers);
		try {
			validatePtcMix(headers);
		} catch (error) {
			res.status(400).json(JsonRpcErrors.invalidRequest(extractJsonRpcId(req.body), (error as Error).message));
			return;
		}
		const skillsProfile: SkillProfile = isPtcProfile(headers) ? 'ptc' : 'legacy';

		const requestBody = req.body as JsonRpcRequestBody | undefined;
		const trackingName = this.extractMethodForTracking(requestBody);
		const clientInfo = this.extractModernClientInfo(requestBody);
		const protocolVersion = this.extractModernProtocolVersion(requestBody);
		const clientCapabilities = this.extractModernClientCapabilities(requestBody);
		const ipAddress = this.extractIpAddress(req.headers, req.ip);
		const isServerDiscover = requestBody?.method === 'server/discover';
		let serverDiscoverOutcomeTracked = false;
		const trackServerDiscoverOutcome = (outcome: ServerDiscoverOutcome): void => {
			if (!isServerDiscover || serverDiscoverOutcomeTracked) return;
			this.metrics.trackServerDiscoverOutcome(outcome);
			serverDiscoverOutcomeTracked = true;
		};

		this.trackIpAddress(ipAddress);
		this.trackProtocolRequest('modern', protocolVersion);
		if (requestBody?.method === 'subscriptions/listen') {
			this.trackSubscriptionAttempt('subscriptions/listen', 'modern', protocolVersion, requestBody.params, clientInfo);
		}

		const authResult = await this.validateAuthAndTrackMetrics(headers);
		if (!authResult.shouldContinue) {
			const statusCode = authResult.statusCode || 401;
			trackServerDiscoverOutcome('authRejected');
			this.recordSkillEvent(requestBody, startTime, false, {
				requestId,
				protocolEra: 'modern',
				protocolVersion,
				isAuthenticated: false,
				profile: skillsProfile,
				clientInfo,
			});
			this.recordMcpEvent(
				requestBody,
				startTime,
				statusCode,
				{
					requestId,
					protocolEra: 'modern',
					protocolVersion,
					isAuthenticated: false,
					clientInfo,
				},
				undefined,
				statusCode === 503 ? 'error' : 'auth_rejected'
			);
			if (statusCode === 401) res.set('WWW-Authenticate', buildOAuthResourceHeader(req));
			res.status(statusCode).send(statusCode === 503 ? 'Service Unavailable' : 'Unauthorized');
			return;
		}

		const nameHeaderMismatch = jobEventsEnabled()
			? eventsNameHeaderMismatch(requestBody, req.headers['mcp-name'], {
					protocolVersion: req.headers['mcp-protocol-version'],
					mcpMethod: req.headers['mcp-method'],
				})
			: null;
		if (nameHeaderMismatch) {
			this.trackMethodCall(trackingName, startTime, true, clientInfo, { era: 'modern', version: protocolVersion });
			this.recordMcpEvent(
				requestBody,
				startTime,
				400,
				{
					requestId,
					protocolEra: 'modern',
					protocolVersion,
					isAuthenticated: authResult.userIdentified,
					clientInfo,
				},
				undefined,
				'header_mismatch',
				HEADER_MISMATCH
			);
			res.status(400).json({
				jsonrpc: '2.0',
				id: (requestBody as { id?: string | number } | undefined)?.id ?? null,
				error: { code: HEADER_MISMATCH, message: 'HeaderMismatch', data: { reason: nameHeaderMismatch } },
			});
			return;
		}

		this.trackNewConnection();
		if (clientInfo) {
			// Modern HTTP is request-scoped. Mark the identity connected only
			// while this exchange is active instead of manufacturing a session.
			this.enterModernClient(clientInfo);
			this.updateClientActivity(clientInfo);
			this.trackClientIpAddress(ipAddress, clientInfo);
			this.trackClientAuth(headers['authorization']?.replace(/^Bearer\s+/i, ''), clientInfo);
			this.trackClientProtocol(clientInfo, 'modern', protocolVersion);
		}
		const userHash = this.trackAuthenticatedUser(
			authResult.authenticatedUser?.name,
			'modern',
			protocolVersion,
			clientInfo
		);
		this.trackProtocolToolCall(trackingName, 'modern', protocolVersion, clientInfo);

		// Tags (and tag checks) only where the full tool list is cheap to
		// build; elsewhere known-tag hints are ignored and shortcuts stay.
		const {
			policy: definitionTags,
			checkedCall,
			stale: staleTags,
		} = this.resolveDefinitionTags(headers, requestBody, {
			userName: authResult.authenticatedUser?.name,
			capabilities: authResult.capabilities,
			clientName: clientInfo?.name,
			protocolVersion,
		});
		if (staleTags) {
			this.trackMethodCall(trackingName, startTime, true, clientInfo, { era: 'modern', version: protocolVersion });
			res
				.status(200)
				.json(JsonRpcErrors.definitionTagMismatch(staleTags, TAG_MISMATCH_MESSAGE, extractJsonRpcId(req.body)));
			this.exitModernClient(clientInfo);
			return;
		}
		const disabledTool = checkedCall ? undefined : disabledToolCallName(requestBody);
		if (disabledTool) {
			this.trackMethodCall(trackingName, startTime, true, clientInfo, { era: 'modern', version: protocolVersion });
			res.status(200).json(JsonRpcErrors.invalidParams(disabledToolMessage(disabledTool), extractJsonRpcId(req.body)));
			this.exitModernClient(clientInfo);
			return;
		}

		if (isServerDiscover) {
			logSystemEvent('server_discover', requestId, {
				requestId,
				protocolEra: 'modern',
				protocolVersion,
				userHash,
				isAuthenticated: authResult.userIdentified,
				clientName: clientInfo?.name,
				clientVersion: clientInfo?.version,
				requestJson: requestBody.params || {},
				capabilities: clientCapabilities,
				ipAddress,
			});
		}

		const eventsEligible =
			jobEventsEnabled() &&
			Boolean(extractAuthBouquetAndMix(headers).hfToken) &&
			supportsEventsProtocol(protocolVersion, 'modern');
		const useFullServer =
			isServerDiscover || this.shouldHandle(requestBody, clientInfo?.name, headers['user-agent'], eventsEligible);
		// Eligible discovery is tagged, so it must select exactly
		// what tools/list selects (cheap by eligibility). Ineligible discovery keeps
		// the fallback selection and skips Gradio, as before.
		const discoveryOnly = isServerDiscover && definitionTags === undefined;
		const userSettings = isServerDiscover || checkedCall ? undefined : getDirectToolCallSettings(requestBody, headers);
		const skipGradio =
			isPtcProfile(headers) ||
			(isServerDiscover
				? discoveryOnly
				: !checkedCall && (userSettings !== undefined || this.skipGradioSetup(requestBody)));
		const factoryHeaders = userSettings !== undefined ? withoutDiscoverySelectionHeaders(headers) : headers;
		const responseCapture = new MetricsResponseCapture();
		const requestData: ModernRequestData = {
			responseCapture,
			headers,
			factoryHeaders,
			clientInfo,
			requestId,
			isAuthenticated: authResult.userIdentified,
			authenticatedUser: authResult.authenticatedUser,
			capabilities: authResult.capabilities,
			useFullServer,
			skipGradio,
			discoveryOnly,
			definitionTags,
			userSettings,
			protocolVersion,
			clientCapabilities,
			userHash,
		};

		const originalWrite = res.write;
		const originalEnd = res.end;
		res.write = ((chunk: unknown, ...args: unknown[]) => {
			responseCapture.add(chunk);
			return Reflect.apply(originalWrite, res, [chunk, ...args]) as boolean;
		}) as typeof res.write;
		res.end = ((chunk?: unknown, ...args: unknown[]) => {
			responseCapture.add(chunk);
			return Reflect.apply(originalEnd, res, [chunk, ...args]) as Response;
		}) as typeof res.end;

		try {
			if (!this.modernNodeHandler) {
				throw new Error('Modern MCP handler is not initialized');
			}
			await this.modernRequestStorage.run(requestData, async () => {
				await this.modernNodeHandler?.(req, res, req.body);
			});

			const responseSummary = responseCapture.summary();
			// The capture limit bounds metrics inspection, not the response sent to the client.
			const responseIsError = res.statusCode >= 400 || responseSummary.isError === true;
			this.trackMethodCall(trackingName, startTime, responseIsError, clientInfo, {
				era: 'modern',
				version: protocolVersion,
			});
			this.recordSkillEvent(
				requestBody,
				startTime,
				res.statusCode < 400 && responseSummary.isError === false,
				{
					requestId,
					protocolEra: 'modern',
					protocolVersion,
					userHash,
					isAuthenticated: authResult.userIdentified,
					profile: skillsProfile,
					clientInfo,
				},
				responseSummary.responseItemCount
			);
			this.recordMcpEvent(
				requestBody,
				startTime,
				res.statusCode,
				{
					requestId,
					protocolEra: 'modern',
					protocolVersion,
					userHash,
					isAuthenticated: authResult.userIdentified,
					clientInfo,
				},
				responseSummary
			);
			if (
				isServerDiscover &&
				res.statusCode < 400 &&
				responseSummary.isError === false &&
				responseSummary.advertisesEvents
			) {
				eventsLiveMetrics.recordAdvertised({
					clientName: clientInfo?.name,
					clientVersion: clientInfo?.version,
				});
			}
			trackServerDiscoverOutcome(
				classifyServerDiscoverOutcome({
					httpStatus: res.statusCode,
					response: responseSummary,
				})
			);
			if (res.statusCode >= 400) {
				this.trackError(res.statusCode);
			}

			logger.debug(
				{
					duration: Date.now() - startTime,
					method: trackingName,
					protocolEra: 'modern',
					requestId,
					handledBy: useFullServer ? 'full' : 'stub',
				},
				'Modern MCP request completed'
			);
		} catch (error) {
			trackServerDiscoverOutcome('internalServerError');
			this.trackMethodCall(trackingName, startTime, true, clientInfo, { era: 'modern', version: protocolVersion });
			this.recordSkillEvent(requestBody, startTime, false, {
				requestId,
				protocolEra: 'modern',
				protocolVersion,
				userHash,
				isAuthenticated: authResult.userIdentified,
				profile: skillsProfile,
				clientInfo,
			});
			this.recordMcpEvent(
				requestBody,
				startTime,
				500,
				{
					requestId,
					protocolEra: 'modern',
					protocolVersion,
					userHash,
					isAuthenticated: authResult.userIdentified,
					clientInfo,
				},
				undefined,
				'error'
			);
			this.trackError(500, error instanceof Error ? error : new Error(String(error)));
			logger.error({ error, method: trackingName, requestId }, 'Error handling modern MCP request');
			if (!res.headersSent) {
				res.status(500).json(JsonRpcErrors.internalError(extractJsonRpcId(req.body)));
			}
		} finally {
			res.write = originalWrite;
			res.end = originalEnd;
			this.exitModernClient(clientInfo);
		}
	}

	private async handleJsonRpcRequest(req: Request, res: Response): Promise<void> {
		const startTime = Date.now();
		let server: McpServer | null = null;
		let transport: NodeStreamableHTTPServerTransport | null = null;
		let sessionId: string | undefined;

		// Check HF token validity if present
		const headers = req.headers as Record<string, string>;
		extractQueryParamsToHeaders(req, headers);
		try {
			validatePtcMix(headers);
		} catch (error) {
			res.status(400).json(JsonRpcErrors.invalidRequest(extractJsonRpcId(req.body), (error as Error).message));
			return;
		}
		const skillsProfile: SkillProfile = isPtcProfile(headers) ? 'ptc' : 'legacy';

		// Extract IP address for tracking
		const ipAddress = this.extractIpAddress(req.headers, req.ip);
		this.trackIpAddress(ipAddress);

		// Extract method name for tracking using shared utility
		const requestBody = req.body as JsonRpcRequestBody | undefined;

		const trackingName = this.extractMethodForTracking(requestBody);
		const rpcMethod = requestBody?.method;
		const requestSessionId = headers['mcp-session-id'];
		sessionId = typeof requestSessionId === 'string' ? requestSessionId : undefined;
		const requestedProtocolVersion = requestBody?.params?.protocolVersion;
		const wireProtocolVersion =
			(typeof requestedProtocolVersion === 'string' ? requestedProtocolVersion : undefined) ??
			headers['mcp-protocol-version'];

		const authResult = await this.validateAuthAndTrackMetrics(headers);
		if (!authResult.shouldContinue) {
			const rejectedProtocolVersion = wireProtocolVersion ?? 'unknown';
			this.trackProtocolRequest('legacy', rejectedProtocolVersion);
			this.recordSkillEvent(requestBody, startTime, false, {
				clientSessionId: sessionId,
				protocolEra: 'legacy',
				protocolVersion: rejectedProtocolVersion,
				isAuthenticated: false,
				profile: skillsProfile,
				clientInfo: this.extractClientInfoFromRequest(requestBody),
			});
			const statusCode = authResult.statusCode || 401;
			if (statusCode === 401) res.set('WWW-Authenticate', buildOAuthResourceHeader(req));
			res.status(statusCode).send(statusCode === 503 ? 'Service Unavailable' : 'Unauthorized');
			return;
		}

		let existingSession: SessionRecord | undefined;
		const isUnsupportedMethod =
			rpcMethod !== undefined &&
			(UNSUPPORTED_SUBSCRIBE_METHODS.has(rpcMethod) || UNSUPPORTED_PROMPT_METHODS.has(rpcMethod));
		if (this.analyticsMode && sessionId && rpcMethod !== 'initialize') {
			try {
				existingSession = isUnsupportedMethod
					? await this.sessionStore.peek(sessionId)
					: await this.sessionStore.touch(sessionId);
			} catch (error) {
				if (error instanceof IpcTimeoutError) {
					this.handleSessionStoreTimeout(res, req.body);
					return;
				}
				throw error;
			}
		}

		const protocolVersion = wireProtocolVersion ?? existingSession?.protocolVersion ?? 'unknown';
		const sentCapabilities = requestBody?.params?.capabilities;
		const sanitizedSentCapabilities =
			typeof sentCapabilities === 'object' && sentCapabilities !== null && !Array.isArray(sentCapabilities)
				? sanitizeClientCapabilities(sentCapabilities as Record<string, unknown>)
				: undefined;
		const clientCapabilities = sanitizedSentCapabilities ?? existingSession?.clientCapabilities ?? {};
		this.trackProtocolRequest('legacy', protocolVersion);

		// Resource subscriptions are never supported (skills are static). Reject these
		// cheaply before building any server — cursor-vscode floods `resources/subscribe`.
		if (rpcMethod && UNSUPPORTED_SUBSCRIBE_METHODS.has(rpcMethod)) {
			const earlyClientInfo = this.extractClientInfoFromRequest(requestBody) ?? existingSession?.clientInfo;

			this.trackSubscriptionAttempt(
				rpcMethod as 'resources/subscribe' | 'resources/unsubscribe',
				'legacy',
				protocolVersion,
				requestBody?.params,
				earlyClientInfo
			);
			this.trackMethodCall(trackingName, startTime, true, earlyClientInfo, { era: 'legacy', version: protocolVersion });
			res.status(200).json(JsonRpcErrors.methodNotFound(extractJsonRpcId(req.body), `${rpcMethod} is not supported`));
			return;
		}
		const protocolClientInfo = this.extractClientInfoFromRequest(requestBody) ?? existingSession?.clientInfo;
		const userHash = this.trackAuthenticatedUser(
			authResult.authenticatedUser?.name,
			'legacy',
			protocolVersion,
			protocolClientInfo
		);
		if (requestBody?.method !== 'initialize' && protocolClientInfo) {
			this.updateClientActivity(protocolClientInfo);
			this.trackClientProtocol(protocolClientInfo, 'legacy', protocolVersion);
		}
		this.trackProtocolToolCall(trackingName, 'legacy', protocolVersion, protocolClientInfo);

		if (rpcMethod && UNSUPPORTED_PROMPT_METHODS.has(rpcMethod)) {
			const clientInfo = this.extractClientInfoFromRequest(requestBody) ?? existingSession?.clientInfo;
			this.trackMethodCall(trackingName, startTime, true, protocolClientInfo ?? clientInfo, {
				era: 'legacy',
				version: protocolVersion,
			});
			res.status(200).json(JsonRpcErrors.methodNotFound(extractJsonRpcId(req.body), `${rpcMethod} is not supported`));
			return;
		}

		const {
			policy: definitionTags,
			checkedCall,
			stale: staleTags,
		} = this.resolveDefinitionTags(headers, requestBody, {
			userName: authResult.authenticatedUser?.name,
			capabilities: authResult.capabilities,
			clientName: protocolClientInfo?.name,
			protocolVersion,
		});
		const disabledTool = checkedCall ? undefined : disabledToolCallName(requestBody);
		if (staleTags || disabledTool) {
			const clientInfo = this.extractClientInfoFromRequest(requestBody) ?? existingSession?.clientInfo;
			this.trackMethodCall(trackingName, startTime, true, protocolClientInfo ?? clientInfo, {
				era: 'legacy',
				version: protocolVersion,
			});
			const id = extractJsonRpcId(req.body);
			res
				.status(200)
				.json(
					staleTags
						? JsonRpcErrors.definitionTagMismatch(staleTags, TAG_MISMATCH_MESSAGE, id)
						: JsonRpcErrors.invalidParams(disabledToolMessage(disabledTool ?? ''), id)
				);
			return;
		}
		const directToolSettings = checkedCall ? undefined : getDirectToolCallSettings(requestBody, headers);
		const factoryHeaders = directToolSettings !== undefined ? withoutDiscoverySelectionHeaders(headers) : headers;

		// Analytics mode session tracking
		if (this.analyticsMode) {
			sessionId = headers['mcp-session-id'];
			// Handle session creation/resumption
			if (requestBody?.method === 'initialize') {
				// Create new session (including clientInfo so registry owns client gauge association)
				sessionId = randomUUID();
				const initClientInfo = this.extractClientInfoFromRequest(requestBody);
				try {
					existingSession = await this.sessionStore.create({
						id: sessionId,
						isAuthenticated: authResult.userIdentified,
						ipAddress,
						protocolEra: 'legacy',
						protocolVersion,
						clientCapabilities,
						clientInfo: initClientInfo,
						userHash,
					});
				} catch (error) {
					if (error instanceof IpcTimeoutError) {
						this.handleSessionStoreTimeout(res, req.body);
						return;
					}
					throw error;
				}

				// Add session ID to response headers
				res.setHeader('Mcp-Session-Id', sessionId);

				// Log initialize event
				const loggedInitParams =
					requestBody.params &&
					sanitizedSentCapabilities !== undefined &&
					sanitizedSentCapabilities !== sentCapabilities
						? { ...requestBody.params, capabilities: sanitizedSentCapabilities }
						: requestBody.params || '{}';
				logSystemEvent('initialize', sessionId, {
					clientSessionId: sessionId,
					protocolEra: 'legacy',
					protocolVersion,
					userHash,
					isAuthenticated: authResult.userIdentified,
					clientName: initClientInfo?.name,
					clientVersion: initClientInfo?.version,
					requestJson: loggedInitParams,
					capabilities: sanitizedSentCapabilities ?? requestBody?.params?.capabilities,
					ipAddress,
				});
			} else if (sessionId) {
				if (!existingSession) {
					// Session not found - track failed resumption and return 404
					this.metrics.trackSessionResumeFailed();
					this.trackError(404);

					// Log details if temp logging is active
					let tempLogSlot: { logNumber: number; total: number; activeSessionCount: number } | null = null;
					if (this.tempLogMax > 0) {
						if (isClusterWorker) {
							try {
								tempLogSlot = await remoteClaimTempLogSlot();
							} catch {
								tempLogSlot = null;
							}
						} else if (this.tempLogCounter > 0) {
							const logNumber = this.tempLogOriginalCount - this.tempLogCounter + 1;
							const total = this.tempLogOriginalCount;
							this.tempLogCounter--;
							if (this.tempLogCounter === 0) {
								logger.info('Temporary logging completed - auto-disabled');
							}
							tempLogSlot = {
								logNumber,
								total,
								activeSessionCount: this.sessionStore.getLocalCount(),
							};
						}
					}
					if (tempLogSlot) {
						// Redact HF token if present - show only last 5 chars
						let hfTokenInfo: string | undefined;
						const hfToken = headers['authorization'] || headers['hf-token'] || headers['x-hf-token'];
						if (hfToken) {
							const tokenStr = hfToken.replace(/^Bearer\s+/i, '');
							if (tokenStr.length > 5) {
								hfTokenInfo = `[REDACTED]...${tokenStr.slice(-5)}`;
							} else {
								hfTokenInfo = '[PRESENT BUT TOO SHORT]';
							}
						}

						console.log(
							`[TEMPLOG ${String(tempLogSlot.logNumber)}/${String(tempLogSlot.total)}] Session Resume Failed:`,
							{
								sessionId: sessionId,
								timestamp: new Date().toISOString(),
								headers: {
									userAgent: headers['user-agent'],
									clientSessionId: headers['mcp-session-id'],
									xForwardedFor: headers['x-forwarded-for'],
									origin: headers['origin'],
									referer: headers['referer'],
									hfToken: hfTokenInfo || '[NOT PRESENT]',
								},
								method: requestBody?.method,
								clientInfo: requestBody?.params?.clientInfo,
								sessionExisted: false,
								activeSessionCount: tempLogSlot.activeSessionCount,
							}
						);
					}

					logger.debug({ sessionId }, 'Analytics session not found for resumption');
					this.recordSkillEvent(requestBody, startTime, false, {
						clientSessionId: sessionId,
						protocolEra: 'legacy',
						protocolVersion,
						userHash,
						isAuthenticated: authResult.userIdentified,
						profile: skillsProfile,
						clientInfo: protocolClientInfo,
					});
					res.status(404).json(JsonRpcErrors.sessionNotFound(sessionId, extractJsonRpcId(req.body)));
					return;
				}
			} else {
				// No session ID provided for non-initialize request - return 400
				this.trackError(400);
				logger.debug('Missing session ID for non-initialize request in analytics mode');
				this.recordSkillEvent(requestBody, startTime, false, {
					protocolEra: 'legacy',
					protocolVersion,
					userHash,
					isAuthenticated: authResult.userIdentified,
					profile: skillsProfile,
					clientInfo: protocolClientInfo,
				});
				res.status(400).json(JsonRpcErrors.invalidRequest(extractJsonRpcId(req.body), 'Session ID required'));
				return;
			}
		}

		// Track new connection for metrics (each request is a "connection" in stateless mode)
		this.trackNewConnection();

		if (isJSONRPCNotification(req.body)) {
			// For notifications, try to get client info from analytics session
			const analyticsSession = existingSession;
			const clientInfo = analyticsSession?.clientInfo;
			this.trackMethodCall(trackingName, startTime, false, clientInfo, { era: 'legacy', version: protocolVersion });
			this.recordSkillEvent(requestBody, startTime, false, {
				clientSessionId: sessionId,
				protocolEra: 'legacy',
				protocolVersion,
				userHash,
				isAuthenticated: analyticsSession?.isAuthenticated ?? authResult.userIdentified,
				profile: skillsProfile,
				clientInfo: clientInfo ?? protocolClientInfo,
			});
			res.status(202).json({ jsonrpc: '2.0', result: null });
			return;
		}

		try {
			// Track client info for initialize requests
			const extractedClientInfo = this.extractClientInfoFromRequest(requestBody);
			if (extractedClientInfo) {
				// In analytics mode, sessionStore.create() already associated the client gauge synchronously.
				if (!this.analyticsMode) {
					this.associateSessionWithClient(extractedClientInfo);
				}
				this.updateClientActivity(extractedClientInfo);

				// Track IP address for this client
				this.trackClientIpAddress(ipAddress, extractedClientInfo);

				// Track auth status for this client
				const authToken = headers['authorization']?.replace(/^Bearer\s+/i, '');
				this.trackClientAuth(authToken, extractedClientInfo);

				logger.debug(
					{
						clientInfo: requestBody?.params?.clientInfo,
						capabilities: requestBody?.params?.capabilities,
					},
					'Initialize request received'
				);
			}

			// Get session metadata for query logging
			const isAuthenticated = authResult.userIdentified;
			const analyticsSession = existingSession;

			// For initialize requests, get client info directly from the request
			let clientInfo = analyticsSession?.clientInfo;
			if (extractedClientInfo) {
				clientInfo = extractedClientInfo;
			}
			if (requestBody?.method === 'initialize' && clientInfo) {
				this.trackClientProtocol(clientInfo, 'legacy', protocolVersion);
				this.trackAuthenticatedUser(authResult.authenticatedUser?.name, 'legacy', protocolVersion, clientInfo);
			}

			if (
				await this.tryHandleStaticResourceRequest(req, res, requestBody, clientInfo, startTime, {
					clientSessionId: sessionId,
					protocolEra: 'legacy',
					protocolVersion,
					userHash,
					isAuthenticated: analyticsSession?.isAuthenticated ?? isAuthenticated,
					profile: skillsProfile,
					clientInfo,
				})
			) {
				return;
			}

			// Determine which server to use, passing client name + user-agent for resource method filtering
			const useFullServer = this.shouldHandle(requestBody, clientInfo?.name, headers['user-agent']);
			if (useFullServer) {
				// Create new server instance using factory with request headers and bouquet
				// Checked calls must use the same complete registry as tools/list.
				// Keep the existing Gradio shortcut only for unchecked requests.
				const skipGradio =
					isPtcProfile(headers) ||
					(!checkedCall && (directToolSettings !== undefined || this.skipGradioSetup(requestBody)));

				// Pass session info to server factory for query logging
				const sessionInfoForLogging = {
					clientSessionId: sessionId,
					protocolEra: 'legacy' as const,
					protocolVersion,
					clientCapabilities,
					userHash,
					isAuthenticated: analyticsSession?.isAuthenticated ?? isAuthenticated,
					clientInfo,
					authenticatedUser: authResult.authenticatedUser,
					capabilities: authResult.capabilities,
					definitionTags,
				};
				const result = await this.serverFactory(factoryHeaders, directToolSettings, skipGradio, sessionInfoForLogging);
				server = result.server;
			} else {
				// Create fresh stub responder for simple requests
				server = new McpServer({ name: '@huggingface/internal-responder', version: '0.0.1' });
			}

			// Create new transport instance for this request
			transport = new NodeStreamableHTTPServerTransport({
				sessionIdGenerator: undefined,
				enableJsonResponse: !this.requestsProgress(requestBody),
			});

			// Setup cleanup handlers - only cleanup on client disconnect
			const cleanup = async () => {
				if (transport) {
					await transport.close().catch((err: unknown) => {
						logger.warn({ error: err }, 'Error closing transport');
					});
				}
				if (server) {
					await server.close().catch((err: unknown) => {
						logger.warn({ error: err }, 'Error closing server');
					});
				}
			};

			// Only cleanup on early client disconnect
			res.on('close', () => {
				logger.debug('Client disconnected');
				void cleanup();
			});

			// Set up error tracking for server errors
			server.server.onerror = (error) => {
				this.trackError(undefined, error);
				logger.error({ error }, 'Stateless HTTP server error');
			};

			// Observe the structured response before the SDK serializes it.
			const responseCapture = new MetricsResponseCapture();
			observeMetricsResponses(server, responseCapture);
			await server.connect(transport);
			const originalWrite = res.write;
			const originalEnd = res.end;
			res.write = ((chunk: unknown, ...args: unknown[]) => {
				responseCapture.add(chunk);
				return Reflect.apply(originalWrite, res, [chunk, ...args]) as boolean;
			}) as typeof res.write;
			res.end = ((chunk?: unknown, ...args: unknown[]) => {
				responseCapture.add(chunk);
				return Reflect.apply(originalEnd, res, [chunk, ...args]) as Response;
			}) as typeof res.end;
			try {
				await transport.handleRequest(req, res, req.body);
			} finally {
				res.write = originalWrite;
				res.end = originalEnd;
			}

			const responseSummary = responseCapture.summary();
			const responseIsError = res.statusCode >= 400 || responseSummary.isError === true;
			this.trackMethodCall(trackingName, startTime, responseIsError, protocolClientInfo ?? clientInfo, {
				era: 'legacy',
				version: protocolVersion,
			});
			this.recordSkillEvent(
				requestBody,
				startTime,
				!responseIsError,
				{
					clientSessionId: sessionId,
					protocolEra: 'legacy',
					protocolVersion,
					userHash,
					isAuthenticated: analyticsSession?.isAuthenticated ?? isAuthenticated,
					profile: skillsProfile,
					clientInfo,
				},
				responseSummary.responseItemCount
			);
			this.recordMcpEvent(
				requestBody,
				startTime,
				res.statusCode,
				{
					clientSessionId: sessionId,
					protocolEra: 'legacy',
					protocolVersion,
					userHash,
					isAuthenticated: analyticsSession?.isAuthenticated ?? isAuthenticated,
					clientInfo: protocolClientInfo ?? clientInfo,
				},
				responseSummary
			);

			logger.debug(
				{
					duration: Date.now() - startTime,
					method: trackingName,
					handledBy: useFullServer ? 'full' : 'stub',
				},
				'Request completed'
			);
		} catch (error) {
			// Extract more error information for better debugging
			const errorInfo = {
				message: error instanceof Error ? error.message : String(error),
				stack: error instanceof Error ? error.stack : undefined,
				name: error instanceof Error ? error.name : undefined,
				...(error && typeof error === 'object' ? error : {}),
			};

			logger.error(
				{
					error: errorInfo,
					method: trackingName,
					requestBody: requestBody?.method,
					headers: Object.keys(headers),
				},
				'Error handling request'
			);

			// Track failed method call - try to get client info from analytics session
			const analyticsSession = existingSession;
			const clientInfo = analyticsSession?.clientInfo;
			this.trackMethodCall(trackingName, startTime, true, protocolClientInfo ?? clientInfo, {
				era: 'legacy',
				version: protocolVersion,
			});
			this.recordSkillEvent(requestBody, startTime, false, {
				clientSessionId: sessionId,
				protocolEra: 'legacy',
				protocolVersion,
				userHash,
				isAuthenticated: analyticsSession?.isAuthenticated ?? authResult.userIdentified,
				profile: skillsProfile,
				clientInfo: clientInfo ?? protocolClientInfo,
			});
			this.recordMcpEvent(
				requestBody,
				startTime,
				500,
				{
					clientSessionId: sessionId,
					protocolEra: 'legacy',
					protocolVersion,
					userHash,
					isAuthenticated: analyticsSession?.isAuthenticated ?? authResult.userIdentified,
					clientInfo: clientInfo ?? protocolClientInfo,
				},
				undefined,
				'error'
			);

			this.trackError(500, error instanceof Error ? error : new Error(String(error)));

			// Ensure cleanup on error
			if (transport) {
				await transport.close().catch(() => {
					// Ignore cleanup errors during error handling
				});
			}
			if (server) {
				await server.close().catch(() => {
					// Ignore cleanup errors during error handling
				});
			}

			if (!res.headersSent) {
				const id = extractJsonRpcId(req.body as unknown);
				res.status(500).json(JsonRpcErrors.internalError(id));
			}
		}
	}

	private async handleDeleteRequest(req: Request, res: Response): Promise<void> {
		if (!this.analyticsMode) {
			this.trackError(405);
			logger.warn('Rejected DELETE request to /mcp in stateless mode (analytics disabled)');
			res
				.status(405)
				.json(JsonRpcErrors.methodNotAllowed(null, 'Method not allowed. Use POST for stateless JSON-RPC requests.'));
			return;
		}

		const headers = req.headers as Record<string, string>;
		const sessionId = headers['mcp-session-id'];

		if (!sessionId) {
			this.trackError(400);
			res.status(400).json(JsonRpcErrors.invalidRequest(null, 'Session ID required for DELETE requests'));
			return;
		}

		let deletedSession: SessionRecord | undefined;
		try {
			deletedSession = await this.sessionStore.delete(sessionId);
		} catch (error) {
			if (error instanceof IpcTimeoutError) {
				this.handleSessionStoreTimeout(res, null);
				return;
			}
			throw error;
		}

		if (deletedSession) {
			logger.info({ sessionId }, 'Analytics session deleted via DELETE request');

			// Log session delete event
			logSystemEvent('session_delete', sessionId, {
				clientSessionId: sessionId,
				protocolEra: deletedSession.protocolEra,
				protocolVersion: deletedSession.protocolVersion,
				userHash: deletedSession.userHash,
				isAuthenticated: deletedSession.isAuthenticated,
				clientName: deletedSession.clientInfo?.name,
				clientVersion: deletedSession.clientInfo?.version,
				requestJson: { method: 'session_delete', sessionId },
				ipAddress: deletedSession.ipAddress,
			});

			res.status(200).json({ jsonrpc: '2.0', result: { deleted: true } });
		} else {
			this.trackError(404);
			logger.debug({ sessionId }, 'Analytics session not found for deletion');
			res.status(404).json(JsonRpcErrors.sessionNotFound(sessionId, null));
		}
	}

	private handleSessionStoreTimeout(res: Response, requestBody: unknown): void {
		this.metrics.trackSessionRpcFailure();
		this.trackError(503);
		res.setHeader('Retry-After', '1');
		res.status(503).json({
			jsonrpc: '2.0',
			error: {
				code: -32603,
				message: 'Session registry temporarily unavailable',
			},
			id: extractJsonRpcId(requestBody),
		});
	}

	/**
	 * Clean up resources
	 */
	override async cleanup(): Promise<void> {
		await this.modernHandler?.close().catch((error: unknown) => {
			logger.warn({ error }, 'Error closing modern HTTP MCP handler');
		});
		this.modernHandler = undefined;
		this.modernNodeHandler = undefined;
		await this.sessionStore.cleanup();
		logger.info('HTTP JSON transport cleanup complete');
	}

	override getSessionCount(): number {
		return this.sessionStore.getLocalCount();
	}

	private enterModernClient(clientInfo: { name: string; version: string } | undefined): void {
		if (!clientInfo) return;
		if (isClusterWorker) {
			forwardModernClientEnter(clusterWorkerId, clientInfo);
		} else {
			this.associateSessionWithClient(clientInfo);
		}
	}

	private exitModernClient(clientInfo: { name: string; version: string } | undefined): void {
		if (!clientInfo) return;
		if (isClusterWorker) {
			forwardModernClientExit(clusterWorkerId, clientInfo);
		} else {
			this.metrics.disconnectClient(clientInfo);
		}
	}

	override getSessions(limit?: number): SessionMetadata[] {
		return this.analyticsMode ? this.sessionStore.getLocalSessions(limit) : [];
	}

	override getSessionList(limit?: number): SessionListResult {
		return this.analyticsMode ? this.sessionStore.getLocalSessionList(limit) : { total: 0, sessions: [] };
	}

	/**
	 * Activate temporary logging for session resume failures
	 * @param count Number of failures to log
	 * @returns The actual number of logs that will be captured
	 */
	activateTempLogging(count: number): number {
		if (this.tempLogMax <= 0) return 0;
		this.tempLogCounter = Math.min(count, this.tempLogMax);
		this.tempLogOriginalCount = this.tempLogCounter;
		if (this.tempLogCounter > 0) {
			logger.info(`Temporary logging activated for ${this.tempLogCounter} session resume failures`);
		}
		return this.tempLogCounter;
	}

	/**
	 * Get the current temp logging status
	 */
	getTempLogStatus(): { enabled: boolean; remaining: number; maxAllowed: number } {
		return {
			enabled: this.tempLogMax > 0,
			remaining: this.tempLogCounter,
			maxAllowed: this.tempLogMax,
		};
	}
}
