import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExternalHttpsPolicy, createHfDocsPolicy } from './url-policy.js';
import { createTimeoutFetch, safeFetch } from './safe-fetch.js';

describe('safeFetch', () => {
	afterEach(() => {
		vi.clearAllMocks();
		vi.unstubAllGlobals();
	});

	it('follows redirects manually and validates each hop', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/docs/next' } }))
			.mockResolvedValueOnce(new Response('ok', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);

		const result = await safeFetch('https://huggingface.co/docs/start', {
			urlPolicy: createHfDocsPolicy(),
			externalOnly: true,
		});

		expect(result.redirectsFollowed).toBe(1);
		expect(result.finalUrl.toString()).toBe('https://huggingface.co/docs/next');
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(fetchMock.mock.calls[0]?.[0]).toBe('https://huggingface.co/docs/start');
		expect(fetchMock.mock.calls[1]?.[0]).toBe('https://huggingface.co/docs/next');
	});

	it('rejects redirect to disallowed host', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 302, headers: { location: 'https://example.com/path' } }));
		vi.stubGlobal('fetch', fetchMock);

		await expect(
			safeFetch('https://huggingface.co/docs/start', {
				urlPolicy: createHfDocsPolicy(),
				externalOnly: true,
			})
		).rejects.toThrow('URL hostname is not allowed');
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it('strips sensitive headers on cross-origin redirects without skipping sorted entries', async () => {
		let redirectedHeaders: Headers | undefined;
		let callCount = 0;
		const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
			callCount += 1;
			if (callCount === 1) {
				return Promise.resolve(
					new Response('', { status: 302, headers: { location: 'https://redirected.example/path' } })
				);
			}
			redirectedHeaders = new Headers(init?.headers);
			return Promise.resolve(new Response('ok', { status: 200 }));
		});
		vi.stubGlobal('fetch', fetchMock);

		await safeFetch('https://example.com/start', {
			urlPolicy: createExternalHttpsPolicy(),
			requestInit: {
				headers: {
					Accept: 'application/json',
					Authorization: 'Bearer hf-token',
					'Content-Type': 'application/json',
					'X-HF-Authorization': 'Bearer hf-token',
					'X-Sandbox-Token': 'sandbox-token',
				},
			},
		});

		expect(redirectedHeaders?.get('authorization')).toBeNull();
		expect(redirectedHeaders?.get('x-hf-authorization')).toBeNull();
		expect(redirectedHeaders?.get('accept')).toBe('application/json');
		expect(redirectedHeaders?.get('content-type')).toBe('application/json');
		expect(redirectedHeaders?.get('x-sandbox-token')).toBe('sandbox-token');
	});

	it('enforces redirect limits', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/docs/a' } }))
			.mockResolvedValueOnce(new Response('', { status: 302, headers: { location: '/docs/b' } }));
		vi.stubGlobal('fetch', fetchMock);

		await expect(
			safeFetch('https://huggingface.co/docs/start', {
				urlPolicy: createHfDocsPolicy(),
				maxRedirects: 1,
			})
		).rejects.toThrow('Redirect limit exceeded');
	});

	it('enforces timeout', async () => {
		const fetchMock = vi.fn().mockImplementation(
			(_url: string, init?: RequestInit) =>
				new Promise((_, reject) => {
					const signal = init?.signal;
					signal?.addEventListener(
						'abort',
						() => {
							reject(new DOMException('aborted', 'AbortError'));
						},
						{ once: true }
					);
				})
		);
		vi.stubGlobal('fetch', fetchMock);

		await expect(
			safeFetch('https://example.com/file.wav', {
				urlPolicy: createExternalHttpsPolicy(),
				timeoutMs: 5,
			})
		).rejects.toThrow('Request timed out');
	});

	it('keeps caller abort signal active while streaming response body', async () => {
		const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					init?.signal?.addEventListener(
						'abort',
						() => {
							controller.error(new DOMException('aborted', 'AbortError'));
						},
						{ once: true }
					);
				},
				pull() {
					return new Promise<void>(() => {});
				},
			});

			return Promise.resolve(new Response(stream, { status: 200 }));
		});
		vi.stubGlobal('fetch', fetchMock);

		const controller = new AbortController();
		const { response } = await safeFetch('https://example.com/file.wav', {
			urlPolicy: createExternalHttpsPolicy(),
			timeoutMs: 500,
			requestInit: { signal: controller.signal },
		});

		const reader = response.body?.getReader();
		if (!reader) {
			throw new Error('Expected response body to exist');
		}

		const readPromise = Promise.race([
			reader.read(),
			new Promise<never>((_, reject) => {
				setTimeout(() => {
					reject(new Error('stream read did not abort'));
				}, 100);
			}),
		]);
		controller.abort();

		await expect(readPromise).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('enforces timeout while streaming response body', async () => {
		const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					init?.signal?.addEventListener(
						'abort',
						() => {
							controller.error(new DOMException('aborted', 'AbortError'));
						},
						{ once: true }
					);
				},
				pull() {
					return new Promise<void>(() => {});
				},
			});

			return Promise.resolve(new Response(stream, { status: 200 }));
		});
		vi.stubGlobal('fetch', fetchMock);

		const { response } = await safeFetch('https://example.com/file.wav', {
			urlPolicy: createExternalHttpsPolicy(),
			timeoutMs: 10,
		});

		const reader = response.body?.getReader();
		if (!reader) {
			throw new Error('Expected response body to exist');
		}

		const readPromise = Promise.race([
			reader.read(),
			new Promise<never>((_, reject) => {
				setTimeout(() => {
					reject(new Error('stream read did not timeout'));
				}, 200);
			}),
		]);

		await expect(readPromise).rejects.toMatchObject({ name: 'AbortError' });
	});

	it('blocks internal destinations when externalOnly is enabled', async () => {
		await expect(
			safeFetch('https://127.0.0.1/x', {
				urlPolicy: createExternalHttpsPolicy(),
				externalOnly: true,
			})
		).rejects.toThrow('Blocked internal or reserved address');
	});
});

describe('createTimeoutFetch', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});

	/** A fetch that never answers until its signal aborts, like a stalled API. */
	function stalledFetch() {
		return vi.fn(
			(_input: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => {
						const reason: unknown = init.signal?.reason;
						reject(reason instanceof Error ? reason : new Error('aborted'));
					});
				})
		);
	}

	it('aborts a request that gets no answer', async () => {
		vi.stubGlobal('fetch', stalledFetch());
		await expect(createTimeoutFetch(20)('https://huggingface.co/api/models/a/b')).rejects.toMatchObject({
			name: 'TimeoutError',
		});
	});

	it('aborts a response body that stops arriving', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('{"id":'));
						init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
					},
				});
				return Promise.resolve(new Response(body, { status: 200 }));
			})
		);
		const response = await createTimeoutFetch(20)('https://huggingface.co/api/models/a/b');
		await expect(response.json()).rejects.toMatchObject({ name: 'TimeoutError' });
	});

	it("keeps the caller's own signal", async () => {
		vi.stubGlobal('fetch', stalledFetch());
		const controller = new AbortController();
		const pending = createTimeoutFetch(60_000)('https://huggingface.co/api/models/a/b', { signal: controller.signal });
		controller.abort(new Error('cancelled by caller'));
		await expect(pending).rejects.toThrow('cancelled by caller');
	});

	it.each(['0', '-1'])('adds no deadline and preserves caller cancellation with HF_API_TIMEOUT=%s', async (value) => {
		vi.stubEnv('HF_API_TIMEOUT', value);
		const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('ok'));
		vi.stubGlobal('fetch', fetchMock);
		const { signal } = new AbortController();

		await createTimeoutFetch()('https://huggingface.co/api/models/a/b', { signal });

		expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(signal);
	});

	it('uses HF_API_TIMEOUT when no timeout is given', async () => {
		vi.stubEnv('HF_API_TIMEOUT', '20');
		vi.stubGlobal('fetch', stalledFetch());
		const started = Date.now();
		await expect(createTimeoutFetch()('https://huggingface.co/api/models/a/b')).rejects.toMatchObject({
			name: 'TimeoutError',
		});
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});
