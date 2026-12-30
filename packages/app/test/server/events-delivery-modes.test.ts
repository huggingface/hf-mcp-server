import { describe, expect, it } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/server';
import {
	EVENTS_STREAM_METHOD,
	EVENTS_SUBSCRIBE_METHOD,
	EVENTS_UNSUBSCRIBE_METHOD,
	registerEvents,
} from '../../src/server/events/events.js';
import { CHANGELOG_PUBLISHED } from '../../src/server/events/changelog-events.js';

type RequestHandler = (params: Record<string, unknown>) => unknown;

function handlers(principal: string | undefined = 'alice'): Map<string, RequestHandler> {
	const registered = new Map<string, RequestHandler>();
	const server = {
		server: {
			setRequestHandler(method: string, _schemas: unknown, handler: RequestHandler) {
				registered.set(method, handler);
			},
		},
	} as unknown as McpServer;
	registerEvents(server, undefined, principal);
	return registered;
}

function errorOf(call: () => unknown): { code: number; data: unknown } {
	try {
		call();
	} catch (error) {
		return error as { code: number; data: unknown };
	}
	throw new Error('expected an error');
}

describe('delivery modes the server does not offer', () => {
	it.each([
		[EVENTS_STREAM_METHOD, 'push'],
		[EVENTS_SUBSCRIBE_METHOD, 'webhook'],
	])('%s answers Unsupported for a known event type', (method, mode) => {
		const handler = handlers().get(method);
		if (!handler) throw new Error(`${method} was not registered`);

		const error = errorOf(() => handler({ name: CHANGELOG_PUBLISHED, arguments: {} }));

		expect(error.code).toBe(-32026);
		expect(error.data).toEqual({ feature: 'deliveryMode', value: mode });
	});

	it.each([EVENTS_STREAM_METHOD, EVENTS_SUBSCRIBE_METHOD])(
		'%s answers NotFound for an unknown event type',
		(method) => {
			const handler = handlers().get(method);
			if (!handler) throw new Error(`${method} was not registered`);

			const error = errorOf(() => handler({ name: 'no.such.event', arguments: {} }));

			expect(error.code).toBe(-32023);
			expect(error.data).toEqual({ kind: 'event' });
		}
	);

	it('events/unsubscribe answers NotFound for the subscription', () => {
		const handler = handlers().get(EVENTS_UNSUBSCRIBE_METHOD);
		if (!handler) throw new Error('events/unsubscribe was not registered');

		const error = errorOf(() => handler({ name: CHANGELOG_PUBLISHED, arguments: {} }));

		expect(error.code).toBe(-32023);
		expect(error.data).toEqual({ kind: 'subscription' });
	});

	it.each([EVENTS_SUBSCRIBE_METHOD, EVENTS_UNSUBSCRIBE_METHOD])(
		'%s answers Forbidden without an authenticated principal',
		(method) => {
			const handler = handlers(undefined).get(method);
			if (!handler) throw new Error(`${method} was not registered`);

			const error = errorOf(() => handler({ name: CHANGELOG_PUBLISHED, arguments: {} }));

			expect(error.code).toBe(-32024);
		}
	);

	it('events/stream needs no principal, so an anonymous caller still gets Unsupported', () => {
		const handler = handlers(undefined).get(EVENTS_STREAM_METHOD);
		if (!handler) throw new Error('events/stream was not registered');

		expect(errorOf(() => handler({ name: CHANGELOG_PUBLISHED, arguments: {} })).code).toBe(-32026);
	});
});
