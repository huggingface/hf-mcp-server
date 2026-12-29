import { channel } from 'node:diagnostics_channel';
import { describe, expect, it, vi } from 'vitest';
import { observeFetchResponses } from '../../../src/server/utils/http-response-observer.js';

describe('HTTP response observer', () => {
	it('uses fixed labels, counts individual attempts and detaches cleanly', () => {
		const record = vi.fn();
		const headers = channel('undici:request:headers');
		const emit = (origin: string, path: string, statusCode: number) => {
			headers.publish({ request: { origin, path, headers: 'secret' }, response: { statusCode } });
		};
		const stop = observeFetchResponses(record);
		try {
			emit('https://huggingface.co', '/api/whoami-v2?private', 429);
			emit('https://huggingface.co', '/api/models/private', 429);
			emit('https://huggingface.co', '/api/models/private', 200);
			emit('https://datasets-server.huggingface.co', '/rows?private', 429);
			emit('https://unrelated.example', '/api/whoami-v2', 503);
			emit('https://huggingface.co', '/api/test', 103);
			headers.publish({});
		} finally {
			stop();
		}
		emit('https://huggingface.co', '/api/models', 200);
		expect(record.mock.calls).toEqual([
			['whoami', 429],
			['hubApi', 429],
			['hubApi', 200],
			['datasetViewer', 429],
			['other', 503],
		]);
	});
});
