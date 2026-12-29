import { channel } from 'node:diagnostics_channel';

export const LOG_HTTP_EVENT = 'hfLogHttpResponse';

type Upstream = 'hubApi' | 'whoami' | 'datasetViewer' | 'other';

function endpoint(url: string | undefined): URL | undefined {
	return url && URL.canParse(url) ? new URL(url) : undefined;
}

/**
 * Observe wire responses, including redirects and retries hidden by SDKs.
 * No fetch wrapping, header access, body reads or unbounded URL labels.
 */
export function observeFetchResponses(record: (source: Upstream, status: number) => void, hubUrl?: string): () => void {
	const hub = endpoint(hubUrl)?.origin ?? 'https://huggingface.co';
	const whoami = endpoint(process.env.HF_WHOAMI_URL);
	const headers = channel('undici:request:headers');
	const listener = (message: unknown): void => {
		// Exceptions escaping diagnostics_channel subscribers can terminate the process.
		try {
			const { request, response } = message as {
				request: { origin: string; path: string };
				response: { statusCode: number };
			};
			const { origin, path } = request;
			const status = response.statusCode;
			if (!Number.isInteger(status) || status < 200 || status > 599) return;
			let source: Upstream = 'other';
			if (origin === 'https://datasets-server.huggingface.co') source = 'datasetViewer';
			else if (origin === hub || origin === whoami?.origin) {
				const pathname = path.split('?', 1)[0];
				if (pathname === '/api/whoami-v2' || (origin === whoami?.origin && pathname === whoami?.pathname)) {
					source = 'whoami';
				} else if (origin === hub && path.startsWith('/api/')) source = 'hubApi';
			}
			record(source, status);
		} catch {
			// A different Undici message shape or a closing worker must not affect traffic.
		}
	};
	headers.subscribe(listener);
	return () => {
		headers.unsubscribe(listener);
	};
}
