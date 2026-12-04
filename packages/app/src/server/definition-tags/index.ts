import {
	ProtocolError,
	ProtocolErrorCode,
	SUPPORTED_PROTOCOL_VERSIONS,
	type McpServer,
	type Tool,
	type RequestTypeMap,
	type HandlerResultTypeMap,
	type ServerContext,
	type RequestMethod,
} from '@modelcontextprotocol/server';
import { recordCheckedCall, recordTaggedDiscovery, recordTaggedList } from './stats.js';
import { recallTag, recallTools, rememberTag, rememberToolsTags } from './memo.js';
import {
	definitionTag,
	sortedUnique,
	TAGGED_METHODS,
	type StaleTags,
	type TaggedMethod,
	type TagMismatchData,
} from './tag.js';
import type { DefinitionTagsMode } from './policy.js';

export {
	definitionTagsCacheHints,
	definitionTagsEnabled,
	definitionTagsSalt,
	definitionTagsPolicy,
	definitionTagsTestEnabled,
	setDefinitionTagsTestSalt,
	type DefinitionTagsPolicy,
} from './policy.js';
export { definitionTagsStats, resetDefinitionTagsStats } from './stats.js';
export { definitionTagsMemoKey, resetDefinitionTagsMemo, MEMO_TTL_MS } from './memo.js';
export type { TagMismatchData } from './tag.js';

/**
 * Results carry a single top-level `tag` field beside `ttlMs`/`cacheScope`
 * (proposed addition to CacheableResult). What it covers is fixed by the method
 * that produced the result, so the method is not on the wire in the response.
 */
export const TAG = 'tag';
/** Response `_meta` key mirroring the top-level `tag` on list and discover results. */
export const META_TAG = 'io.modelcontextprotocol/tag';
/** Tool `_meta` key (on `tools/list`) and request `_meta` key (on `tools/call`) for a single tool's tag. */
export const PRIMITIVE_TAG = 'io.modelcontextprotocol/primitiveTag';
/** Request `_meta` key: a map from the method that produced each tag to the tag the client holds. */
export const KNOWN_TAGS = 'io.modelcontextprotocol/knownTags';
/** Response `_meta` key on `tools/call` when a stale list tag was accepted via unchanged-tool pass-through. */
export const STALE_TAGS = 'io.modelcontextprotocol/staleTags';
/**
 * Application error code for a tag mismatch. Outside JSON-RPC's
 * reserved range (-32768..-32000), so it cannot collide with protocol codes.
 * The SEP has not allocated a standard code yet.
 */
export const TAG_MISMATCH = -32987;

/**
 * Result-envelope fields a tag never covers: the tag covers the payload with
 * these removed.
 */
const ENVELOPE = new Set(['resultType', '_meta', 'ttlMs', 'cacheScope', TAG, 'nextCursor']);

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeMeta(
	existing: Record<string, unknown> | undefined,
	entries: Record<string, unknown>
): Record<string, unknown> {
	return existing ? { ...existing, ...entries } : { ...entries };
}

/**
 * Strip `PRIMITIVE_TAG` from `tool._meta` and canonicalize empty `_meta: {}` to
 * absent `_meta` so rehashing a decorated tool always round-trips identically.
 */
function stripPrimitiveTag(tool: Tool): Tool {
	if (!record(tool._meta)) return tool;
	const rest: Record<string, unknown> = {};
	let hasOther = false;
	for (const [key, value] of Object.entries(tool._meta)) {
		if (key === PRIMITIVE_TAG) continue;
		rest[key] = value;
		hasOther = true;
	}
	if (hasOther) return Object.hasOwn(tool._meta, PRIMITIVE_TAG) ? { ...tool, _meta: rest } : tool;
	const { _meta: _removed, ...withoutMeta } = tool;
	return withoutMeta;
}

/** Tag for a single tool definition (undecorated). Domain-separated from list tags. */
export function toolTag(tool: Tool, salt = ''): string {
	return definitionTag('tool', stripPrimitiveTag(tool), salt);
}

/** Tag for the complete tool list (undecorated). Order is not significant. */
export function toolsTag(tools: readonly Tool[], salt = ''): string {
	return definitionTag(
		'tools/list',
		{ tools: sortedUnique(tools.map(stripPrimitiveTag), (tool) => tool.name, 'tool name') },
		salt
	);
}

/**
 * Tag for a `server/discover` result: `supportedVersions`, `capabilities` and
 * `instructions` together, i.e. the payload without the envelope. Absent and
 * empty instructions differ.
 */
export function discoverTag(result: Readonly<Record<string, unknown>>, salt = ''): string {
	return definitionTag('server/discover', payload(result), salt);
}

function payload(result: Readonly<Record<string, unknown>>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(result).filter(([key]) => !ENVELOPE.has(key)));
}

/** Presence of known-tag or primitive-tag metadata keys on a tools/call. */
export function hasKnownTags(request: unknown): boolean {
	if (!record(request) || request.method !== 'tools/call' || !record(request.params)) return false;
	if (!record(request.params._meta)) return false;
	return Object.hasOwn(request.params._meta, KNOWN_TAGS) || Object.hasOwn(request.params._meta, PRIMITIVE_TAG);
}

/** Whether a tools/call request supplies a string `server/discover` claim in `knownTags`. */
export function hasDiscoverTagClaim(request: unknown): boolean {
	if (!record(request) || request.method !== 'tools/call' || !record(request.params)) return false;
	const meta = record(request.params._meta) ? request.params._meta : undefined;
	return parseKnownTags(meta)['server/discover'] !== undefined;
}

/**
 * Known tags are advisory hints, keyed by method. Methods this server does not tag
 * or check (e.g. `prompts/list`, `skills/list`) and non-string values make no claim
 * and are ignored; a non-object value is treated as no hint. Any string is compared
 * for equality, so an unrecognized tag is simply stale.
 */
function parseKnownTags(meta: Record<string, unknown> | undefined): StaleTags {
	const value = meta?.[KNOWN_TAGS];
	if (!record(value)) return {};
	const known: StaleTags = {};
	for (const method of TAGGED_METHODS) {
		const tag = value[method];
		if (typeof tag === 'string') known[method] = tag;
	}
	return known;
}

/** Malformed non-string primitiveTag values are ignored as nonclaims. */
function parsePrimitiveTag(meta: Record<string, unknown> | undefined): string | undefined {
	const value = meta?.[PRIMITIVE_TAG];
	return typeof value === 'string' ? value : undefined;
}

type ClaimEvaluation =
	| { kind: 'no-claims' }
	| { kind: 'unknown' }
	| { kind: 'match' }
	| { kind: 'accept-stale'; staleTags: StaleTags }
	| { kind: 'stale'; data: TagMismatchData };

function evaluateTagClaims(
	known: StaleTags,
	primitiveTag: string | undefined,
	toolName: string | undefined,
	current: {
		toolsListTag: string | undefined;
		toolTags: ReadonlyMap<string, string> | undefined;
		discoverTag: string | undefined;
	}
): ClaimEvaluation {
	const needsToolsList = known['tools/list'] !== undefined;
	const needsDiscover = known['server/discover'] !== undefined;
	const needsPrimitive = primitiveTag !== undefined;
	if (!needsToolsList && !needsDiscover && !needsPrimitive) return { kind: 'no-claims' };

	// Never return `stale` or `accept-stale` if ANY supplied claim is unknown.
	if (
		(needsToolsList && current.toolsListTag === undefined) ||
		(needsDiscover && current.discoverTag === undefined) ||
		(needsPrimitive && current.toolTags === undefined)
	) {
		return { kind: 'unknown' };
	}

	const staleTags: StaleTags = {};
	if (needsToolsList && known['tools/list'] !== current.toolsListTag) {
		staleTags['tools/list'] = known['tools/list'];
	}
	if (needsDiscover && known['server/discover'] !== current.discoverTag) {
		staleTags['server/discover'] = known['server/discover'];
	}
	const currentPrimitiveTag = needsPrimitive && toolName !== undefined ? current.toolTags?.get(toolName) : undefined;
	const primitiveMismatch = needsPrimitive && primitiveTag !== currentPrimitiveTag;

	if (staleTags['tools/list'] === undefined && staleTags['server/discover'] === undefined && !primitiveMismatch) {
		return { kind: 'match' };
	}

	// Unchanged-tool pass-through: stale tools/list + absent-or-matching server/discover + matching primitiveTag.
	if (
		staleTags['tools/list'] !== undefined &&
		staleTags['server/discover'] === undefined &&
		needsPrimitive &&
		!primitiveMismatch
	) {
		return { kind: 'accept-stale', staleTags: { 'tools/list': staleTags['tools/list'] } };
	}

	const data: TagMismatchData =
		primitiveMismatch && primitiveTag !== undefined ? { staleTags, stalePrimitiveTag: primitiveTag } : { staleTags };
	return { kind: 'stale', data };
}

type Handler<M extends RequestMethod> = (
	request: RequestTypeMap[M],
	ctx: ServerContext
) => HandlerResultTypeMap[M] | Promise<HandlerResultTypeMap[M]>;

export interface DefinitionTagsOptions {
	/** Mixed into every tag; empty means unsalted. Fixed for the server instance. */
	salt?: string;
	/** Enforcement mode for `tools/call` tag checks (defaults to 'reject'). */
	mode?: DefinitionTagsMode;
	/**
	 * Memo key for this request's selection. Tags computed by this (full-selection)
	 * server are remembered under it, so later checked calls can compare strings.
	 */
	memoKey?: string;
	/**
	 * The transport already checked the known tags against the memo and they all
	 * matched (or qualified for unchanged-tool pass-through); the call may run on a
	 * reduced (shortcut) server, so it must not be re-checked here, and nothing it
	 * computes is remembered.
	 */
	verified?: boolean;
	/** Stale list tag accepted on the memo fast path (unchanged-tool pass-through). */
	acceptedStaleTags?: StaleTags;
}

export type MemoVerdict =
	| { kind: 'match' }
	| { kind: 'accept-stale'; staleTags: StaleTags }
	| { kind: 'stale'; data: TagMismatchData }
	| { kind: 'unknown' };

/**
 * Checks a request's known tags and primitive tag against the memo.
 * - `match`: every claim matches a remembered current tag (or there is no claim at all).
 * - `accept-stale`: `tools/list` is stale, `server/discover` is absent or matched, and `primitiveTag` matches.
 * - `stale`: all supplied claims are known and at least one fails verification.
 * - `unknown`: at least one supplied claim is not remembered and needs computing.
 */
export function checkKnownTagsAgainstMemo(request: unknown, memoKey: string, now = Date.now()): MemoVerdict {
	if (!record(request) || !record(request.params)) return { kind: 'unknown' };
	const meta = record(request.params._meta) ? request.params._meta : undefined;
	const known = parseKnownTags(meta);
	const primitiveTag = parsePrimitiveTag(meta);
	const toolName = typeof request.params.name === 'string' ? request.params.name : undefined;

	const rememberedTools =
		known['tools/list'] !== undefined || primitiveTag !== undefined ? recallTools(memoKey, now) : undefined;
	const rememberedDiscover =
		known['server/discover'] !== undefined ? recallTag(memoKey, 'server/discover', now) : undefined;

	const evaluation = evaluateTagClaims(known, primitiveTag, toolName, {
		toolsListTag: rememberedTools?.tag,
		toolTags: rememberedTools?.toolTags,
		discoverTag: rememberedDiscover,
	});
	if (evaluation.kind === 'unknown') return { kind: 'unknown' };
	if (evaluation.kind === 'no-claims' || evaluation.kind === 'match') {
		recordCheckedCall([], true);
		return { kind: 'match' };
	}
	if (evaluation.kind === 'accept-stale') {
		recordCheckedCall([], true);
		return { kind: 'accept-stale', staleTags: evaluation.staleTags };
	}
	const staleMethods = Object.keys(evaluation.data.staleTags) as TaggedMethod[];
	recordCheckedCall(staleMethods.length ? staleMethods : ['tools/list'], true);
	return { kind: 'stale', data: evaluation.data };
}

/** The JSON-RPC error for a tag mismatch: echoes the client's stale tags, never the current ones. */
export const TAG_MISMATCH_MESSAGE = 'Definitions changed; refresh them before retrying.';

function attachStaleTags(
	result: HandlerResultTypeMap['tools/call'],
	staleTags: StaleTags
): HandlerResultTypeMap['tools/call'] {
	const existingMeta = record(result._meta) ? result._meta : undefined;
	return {
		...result,
		_meta: mergeMeta(existingMeta, { [STALE_TAGS]: staleTags }),
	};
}

/** Install before first registerTool; call the returned finalizer after registration. */
export function installDefinitionTags(
	server: McpServer,
	instructions?: string,
	options: DefinitionTagsOptions = {}
): () => void {
	const low = server.server;
	const register = low.setRequestHandler.bind(low);
	const salt = options.salt ?? '';
	const mode: DefinitionTagsMode = options.mode ?? 'reject';
	const rememberDiscover = (tag: string): string => {
		if (options.memoKey !== undefined && !options.verified) rememberTag(options.memoKey, 'server/discover', tag);
		return tag;
	};
	const computeAndRememberTools = (rawTools: readonly Tool[]): { tag: string; toolTags: Map<string, string> } => {
		const tag = toolsTag(rawTools, salt);
		const toolTags = new Map(rawTools.map((tool) => [tool.name, toolTag(tool, salt)]));
		if (options.memoKey !== undefined && !options.verified) {
			rememberToolsTags(options.memoKey, tag, toolTags);
		}
		return { tag, toolTags };
	};
	let hasToolHandlers = false;
	let list: Handler<'tools/list'> = () => ({ tools: [] });
	// Replaced when the SDK (or a serving entry) registers its own discovery handler.
	// Checks call the same handler that answers discovery, so they agree by construction.
	let discover: Handler<'server/discover'> = () => ({
		supportedVersions: SUPPORTED_PROTOCOL_VERSIONS.filter((version) => version >= '2026-07-28'),
		capabilities: low.getCapabilities(),
		...(instructions !== undefined ? { instructions } : {}),
	});
	const currentTools = async (ctx: ServerContext): Promise<{ tag: string; toolTags: Map<string, string> }> =>
		computeAndRememberTools((await list({ method: 'tools/list' }, ctx)).tools);
	const currentDiscover = async (ctx: ServerContext): Promise<string> =>
		rememberDiscover(discoverTag(await discover({ method: 'server/discover' }, ctx), salt));

	// The cast is confined to the overload-dispatch seam; intercepted handlers are
	// typed by method, and custom-schema registrations pass through untouched.
	low.setRequestHandler = ((method: string, handler: unknown, customHandler?: unknown) => {
		if (customHandler !== undefined) {
			Reflect.apply(register, low, [method, handler, customHandler]);
		} else if (method === 'tools/list') {
			hasToolHandlers = true;
			list = handler as Handler<'tools/list'>;
			register('tools/list', async (request, ctx) => {
				const result = await list(request, ctx);
				// Current listings are unpaginated: result.tools is the complete registry.
				// Pagination would need the same collection-wide tag on every page.
				const { tag: listTag, toolTags } = computeAndRememberTools(result.tools);
				const tools = result.tools.map((tool) => ({
					...tool,
					_meta: mergeMeta(record(tool._meta) ? tool._meta : undefined, {
						[PRIMITIVE_TAG]: toolTags.get(tool.name),
					}),
				}));
				recordTaggedList();
				const existingMeta = record(result._meta) ? result._meta : undefined;
				return {
					...result,
					tools,
					[TAG]: listTag,
					_meta: mergeMeta(existingMeta, { [META_TAG]: listTag }),
				};
			});
		} else if (method === 'tools/call') {
			const call = handler as Handler<'tools/call'>;
			register('tools/call', async (request, ctx) => {
				if (mode === 'ignore') return call(request, ctx);
				if (options.verified) {
					const result = await call(request, ctx);
					return options.acceptedStaleTags ? attachStaleTags(result, options.acceptedStaleTags) : result;
				}
				const meta = record(request.params._meta) ? request.params._meta : undefined;
				const known = parseKnownTags(meta);
				const primitiveTag = parsePrimitiveTag(meta);
				const needsTools = known['tools/list'] !== undefined || primitiveTag !== undefined;
				const needsDiscover = known['server/discover'] !== undefined;
				if (!needsTools && !needsDiscover) return call(request, ctx);

				// Only compute what the client vouched for.
				const toolsSnapshot = needsTools ? await currentTools(ctx) : undefined;
				const discoverSnapshot = needsDiscover ? await currentDiscover(ctx) : undefined;
				const evaluation = evaluateTagClaims(known, primitiveTag, request.params.name, {
					toolsListTag: toolsSnapshot?.tag,
					toolTags: toolsSnapshot?.toolTags,
					discoverTag: discoverSnapshot,
				});
				if (evaluation.kind === 'stale') {
					const staleMethods = Object.keys(evaluation.data.staleTags) as TaggedMethod[];
					recordCheckedCall(staleMethods.length ? staleMethods : ['tools/list']);
					// Echo the client's own stale tags, never the current ones:
					// clients must refetch the definitions a tag describes.
					throw new ProtocolError(TAG_MISMATCH, TAG_MISMATCH_MESSAGE, evaluation.data);
				}
				recordCheckedCall([]);
				const result = await call(request, ctx);
				return evaluation.kind === 'accept-stale' ? attachStaleTags(result, evaluation.staleTags) : result;
			});
		} else if (method === 'server/discover') {
			discover = handler as Handler<'server/discover'>;
			register('server/discover', async (request, ctx) => {
				const result = await discover(request, ctx);
				// Covers supportedVersions, capabilities and instructions; the tools
				// tag comes from tools/list.
				const tag = rememberDiscover(discoverTag(result, salt));
				recordTaggedDiscovery();
				const existingMeta = record(result._meta) ? result._meta : undefined;
				return {
					...result,
					[TAG]: tag,
					_meta: mergeMeta(existingMeta, { [META_TAG]: tag }),
				};
			});
		} else {
			Reflect.apply(register, low, [method, handler]);
		}
	}) as typeof low.setRequestHandler;

	// Matches SDK 2.0's constructor discovery response. HTTP serving entries later
	// install their own discover handler, which the adapter above also decorates.
	low.setRequestHandler('server/discover', discover);

	return () => {
		// With every tool disabled by configuration, registerTool is never called.
		// Install empty-registry handlers only after registration, so we do not
		// conflict with the high-level SDK's assertCanSetRequestHandler checks.
		if (hasToolHandlers) return;
		low.registerCapabilities({ tools: { listChanged: false } });
		low.setRequestHandler('tools/list', () => ({ tools: [] }));
		low.setRequestHandler('tools/call', (request) => {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Tool ${request.params.name} not found`);
		});
	};
}
