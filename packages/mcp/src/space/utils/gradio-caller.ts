import { Client, SSEClientTransport, StreamableHTTPClientTransport, Protocol } from '@modelcontextprotocol/client';
import type {
	SSEClientTransportOptions,
	StreamableHTTPClientTransportOptions,
	CallToolResult,
	Progress,
	RequestOptions,
	Transport,
} from '@modelcontextprotocol/client';
import { logger } from '../../logger.js';
import { fetchWithProfile, NETWORK_FETCH_PROFILES } from '../../network/fetch-profile.js';
import { createGradioMcpPolicy, parseAndValidateUrl } from '../../network/url-policy.js';

class GradioClient extends Client {
	override async connect(transport: Transport, _options?: RequestOptions): Promise<void> {
		await Protocol.prototype.connect.call(this, transport);
	}
}

export interface GradioCallResult {
	result: CallToolResult;
	capturedHeaders: Record<string, string>;
}

export interface GradioCallOptions {
	/** Called for every response to capture custom headers */
	onHeaders?: (headers: Headers) => void;
	/** Log the X-Proxied-Replica header to stderr once */
	logProxiedReplica?: boolean;
	/** Receives progress reported by the upstream Gradio MCP server. */
	onProgress?: (progress: Progress) => void | Promise<void>;
	/** Caller cancellation: aborts the connection and the tool call. */
	signal?: AbortSignal;
	/**
	 * Total deadline for connect plus call, in ms. Progress resets the per-request timeout,
	 * so without this a Space that keeps reporting progress could hold the call open forever.
	 */
	maxTotalMs?: number;
}

/**
 * Extract the replica ID from the X-Proxied-Replica header.
 * Example: "oyerizs4-dspr4" => "dspr4"
 */
export function extractReplicaId(headerValue: string | undefined): string | null {
	if (!headerValue) return null;
	const parts = headerValue.split('-');
	if (parts.length < 2) return null;
	const replicaId = parts[parts.length - 1];
	if (!replicaId || replicaId.trim() === '') return null;
	return replicaId;
}

/**
 * Rewrites any Gradio API URLs in text content to include the replica path segment.
 * Example: https://mcp-tools-qwen-image-fast.hf.space/gradio_api =>
 *          https://mcp-tools-qwen-image-fast.hf.space/--replicas/<replica_id>/gradio_api
 */
export function rewriteReplicaUrlsInResult(
	result: CallToolResult,
	proxiedReplicaHeader: string | undefined
): CallToolResult {
	if (process.env.NO_REPLICA_REWRITE) return result;
	const replicaId = extractReplicaId(proxiedReplicaHeader);
	if (!replicaId) return result;

	const urlPattern = /https:\/\/([^\s"']+)\/gradio_api(\S*)?/g;

	const rewriteText = (text: string): string =>
		text.replace(urlPattern, (_match, host, rest = '') => {
			return `https://${host}/--replicas/${replicaId}/gradio_api${rest}`;
		});

	let changed = false;
	const newContent = result.content.map((item) => {
		if (typeof item === 'string') {
			const rewritten = rewriteText(item);
			if (rewritten !== item) {
				changed = true;
				return { type: 'text', text: rewritten } satisfies (typeof result.content)[number];
			}
			return { type: 'text', text: item } satisfies (typeof result.content)[number];
		}

		if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
			const rewritten = rewriteText(item.text);
			if (rewritten !== item.text) {
				changed = true;
				return { ...item, text: rewritten };
			}
		}

		return item;
	});

	if (!changed) return result;
	return {
		...result,
		content: newContent,
	};
}

function deriveGradioSseFallbackUrl(mcpUrl: URL): URL | null {
	if (mcpUrl.pathname !== '/gradio_api/mcp' && mcpUrl.pathname !== '/gradio_api/mcp/') {
		return null;
	}
	const fallback = new URL(mcpUrl.toString());
	fallback.pathname = '/gradio_api/mcp/sse';
	return parseAndValidateUrl(fallback.toString(), createGradioMcpPolicy());
}

function isSseFallbackStatus(error: unknown, lastStatus: number | undefined): boolean {
	if (lastStatus === 404 || lastStatus === 405) return true;
	if (error && typeof error === 'object') {
		const record = error as { statusCode?: unknown; status?: unknown; code?: unknown };
		const status = record.statusCode ?? record.status ?? record.code;
		if (status === 404 || status === 405) return true;
	}
	if (error instanceof Error && /\b(?:HTTP|status)\s+40[45]\b/i.test(error.message)) {
		return true;
	}
	return false;
}

/**
 * Shared helper to call a Gradio MCP tool over Streamable HTTP (falling back to legacy SSE on 404/405),
 * capturing response headers (including X-Proxied-Replica).
 * This handles transport setup and cleans up the client connection.
 */
export async function callGradioToolWithHeaders(
	mcpUrl: string,
	toolName: string,
	parameters: Record<string, unknown>,
	hfToken: string | undefined,
	options: GradioCallOptions = {}
): Promise<GradioCallResult> {
	const validatedMcpUrl = parseAndValidateUrl(mcpUrl, createGradioMcpPolicy());
	const protocol = validatedMcpUrl.protocol === 'http:' ? 'http:' : 'https:';
	const mcpRequestProfile = NETWORK_FETCH_PROFILES.gradioMcpHost(validatedMcpUrl.hostname, protocol);

	const capturedHeaders: Record<string, string> = {};
	let loggedHeader = false;
	let lastResponseStatus: number | undefined;

	const handleHeaders = (headers: Headers): void => {
		const proxiedReplica = headers.get('x-proxied-replica') ?? '';
		if (proxiedReplica) {
			capturedHeaders['x-proxied-replica'] = proxiedReplica;
		}
		if (options.logProxiedReplica && !loggedHeader) {
			loggedHeader = true;
		}
		options.onHeaders?.(headers);
	};

	const captureHeadersFetch: StreamableHTTPClientTransportOptions['fetch'] = async (url, init) => {
		const method = init?.method ?? 'GET';
		let requestSummary: {
			method?: unknown;
			id?: unknown;
			isBatch?: boolean;
		} | null = null;
		if (typeof init?.body === 'string') {
			try {
				const parsed = JSON.parse(init.body) as
					{ method?: unknown; id?: unknown } | Array<{ method?: unknown; id?: unknown }>;
				if (Array.isArray(parsed)) {
					requestSummary = {
						isBatch: true,
						method: parsed[0]?.method,
						id: parsed[0]?.id,
					};
				} else if (parsed && typeof parsed === 'object') {
					requestSummary = {
						isBatch: false,
						method: parsed.method,
						id: parsed.id,
					};
				}
			} catch {
				requestSummary = null;
			}
		}
		logger.trace('[gradio] upstream fetch', {
			method,
			url: url.toString(),
			hasBody: Boolean(init?.body),
			requestSummary,
		});
		const { response } = await fetchWithProfile(url.toString(), mcpRequestProfile, {
			requestInit: init,
		});
		lastResponseStatus = response.status;
		logger.trace('[gradio] upstream response', {
			method,
			url: url.toString(),
			status: response.status,
			contentType: response.headers.get('content-type') ?? null,
			mcpSessionId: response.headers.get('mcp-session-id') ?? null,
		});
		handleHeaders(response.headers);
		return response;
	};

	const skipInitialize = process.env.GRADIO_SKIP_INITIALIZE === 'true';

	// Create MCP client
	const clientInfo = {
		name: 'hf-mcp-gradio-client',
		version: '1.0.0',
	};
	const clientOptions = {
		capabilities: {},
	};
	const createClient = () =>
		skipInitialize ? new GradioClient(clientInfo, clientOptions) : new Client(clientInfo, clientOptions);

	const customRequestInit: RequestInit | undefined = hfToken
		? { headers: { 'X-HF-Authorization': `Bearer ${hfToken}` } }
		: undefined;

	const attachTransportLogging = (transport: Transport, getIsClosing: () => boolean): void => {
		transport.onmessage = (message) => {
			const messageInfo =
				message && typeof message === 'object'
					? {
							hasId: 'id' in message,
							id: (message as { id?: unknown }).id ?? null,
							method: 'method' in message ? (message as { method?: unknown }).method : null,
							isResult: 'result' in message,
							isError: 'error' in message,
						}
					: { messageType: typeof message };
			logger.trace('[gradio] transport message', messageInfo);
		};
		transport.onerror = (error) => {
			if (getIsClosing() && error instanceof Error && error.message.includes('AbortError')) {
				logger.trace('[gradio] transport aborted after close', { message: error.message });
				return;
			}
			logger.trace('[gradio] transport error', { error });
		};
		transport.onclose = () => {
			logger.trace('[gradio] transport closed');
		};
	};

	const signals = [
		...(options.signal ? [options.signal] : []),
		...(options.maxTotalMs !== undefined ? [AbortSignal.timeout(options.maxTotalMs)] : []),
	];
	const callSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

	let remoteClient = createClient();
	let isClosing = false;

	const streamableOptions: StreamableHTTPClientTransportOptions = {
		fetch: captureHeadersFetch,
		...(customRequestInit ? { requestInit: customRequestInit } : {}),
	};

	logger.trace('[gradio] connecting streamable client', {
		mcpUrl: validatedMcpUrl.toString(),
		hasToken: Boolean(hfToken),
		skipInitialize,
	});
	const streamableTransport = new StreamableHTTPClientTransport(validatedMcpUrl, streamableOptions);
	attachTransportLogging(streamableTransport, () => isClosing);

	const connectWithWatchdog = async (client: Client, transport: Transport, targetUrl: URL): Promise<void> => {
		let connectCompleted = false;
		const connectWatchdog = setTimeout(() => {
			if (!connectCompleted) {
				logger.trace('[gradio] connect still pending', { mcpUrl: targetUrl.toString() });
			}
		}, 15000);
		try {
			await client.connect(transport, callSignal ? { signal: callSignal } : undefined);
			connectCompleted = true;
		} finally {
			clearTimeout(connectWatchdog);
		}
	};

	try {
		await connectWithWatchdog(remoteClient, streamableTransport, validatedMcpUrl);
		logger.trace('[gradio] connected streamable client', { mcpUrl: validatedMcpUrl.toString() });
	} catch (streamableError) {
		const sseUrl = deriveGradioSseFallbackUrl(validatedMcpUrl);
		if (!sseUrl || callSignal?.aborted || !isSseFallbackStatus(streamableError, lastResponseStatus)) {
			throw streamableError;
		}
		isClosing = true;
		await remoteClient.close().catch(() => {});
		isClosing = false;

		logger.trace('[gradio] streamable connect returned 404/405, falling back to SSE', {
			mcpUrl: validatedMcpUrl.toString(),
			sseUrl: sseUrl.toString(),
		});
		remoteClient = createClient();
		const sseOptions: SSEClientTransportOptions = {
			fetch: captureHeadersFetch,
			...(customRequestInit ? { requestInit: customRequestInit } : {}),
		};
		const sseTransport = new SSEClientTransport(sseUrl, sseOptions);
		attachTransportLogging(sseTransport, () => isClosing);
		await connectWithWatchdog(remoteClient, sseTransport, sseUrl);
		logger.trace('[gradio] connected SSE client', { sseUrl: sseUrl.toString() });
	}

	try {
		const requestOptions: RequestOptions = {
			onprogress: (progress) => {
				logger.trace('[gradio] upstream progress event', { toolName, progress });
				if (options.onProgress) {
					void Promise.resolve(options.onProgress(progress)).catch((error: unknown) => {
						logger.trace('[gradio] downstream progress callback failed', { toolName, error });
					});
				}
			},
			resetTimeoutOnProgress: true,
			...(callSignal ? { signal: callSignal } : {}),
			...(options.maxTotalMs !== undefined ? { maxTotalTimeout: options.maxTotalMs } : {}),
		};

		const result = await remoteClient.request(
			{
				method: 'tools/call',
				params: {
					name: toolName,
					arguments: parameters,
				},
			},
			requestOptions
		);
		logger.trace('[gradio] tool request completed', { toolName, isError: result.isError });

		const proxiedReplica = capturedHeaders['x-proxied-replica'];
		const rewritten = rewriteReplicaUrlsInResult(result, proxiedReplica);

		return { result: rewritten, capturedHeaders };
	} finally {
		isClosing = true;
		await remoteClient.close();
	}
}
