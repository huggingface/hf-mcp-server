import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { EventsPollParams } from '../../src/server/events/events.js';

const name = 'changelog.published';
const now = Date.parse('2026-12-22T12:00:00Z');
const day = 86_400_000;
const { hub } = vi.hoisted(() => ({ hub: vi.fn<typeof import('@llmindset/hf-mcp/network').fetchWithProfile>() }));
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../src/server/utils/logger.js', () => ({ logger: { warn } }));
vi.mock('@llmindset/hf-mcp/network', async (importOriginal) => ({
	...(await importOriginal<typeof import('@llmindset/hf-mcp/network')>()),
	fetchWithProfile: hub,
}));

function result(response: Response) {
	return { response, finalUrl: new URL('https://huggingface.co/'), redirectsFollowed: 0 };
}
function respond(response: Response) {
	hub.mockResolvedValueOnce(result(response));
}

function row(id: number, at = now - (10 - id) * day) {
	return {
		type: 'changelog',
		changelog: {
			_id: id.toString(16).padStart(24, '0'),
			title: `Announcement ${id}`,
			slug: `announcement-${id}`,
			publishedAt: new Date(at).toISOString(),
		},
	};
}

function feed(...rows: unknown[]) {
	respond(Response.json({ recentActivity: rows }));
}

async function poll(params: Partial<EventsPollParams> = {}) {
	const { pollChangelog } = await import('../../src/server/events/changelog-events.js');
	return pollChangelog({ name, ...params });
}

describe(name, () => {
	beforeEach(() => {
		vi.resetModules();
		warn.mockClear();
		vi.spyOn(Date, 'now').mockReturnValue(now);
		hub.mockReset().mockImplementation(async () => result(new Response('', { status: 404 })));
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('baselines without fetching articles and shares anonymous requests and excerpts across subscribers', async () => {
		feed(row(1));
		const [baseline, second] = await Promise.all([poll(), poll({ cursor: null, arguments: {} })]);
		expect(second).toEqual(baseline);
		expect(baseline).toMatchObject({ events: [], truncated: false, hasMore: false, nextPollMs: 21600000 });
		expect(hub).toHaveBeenCalledTimes(1);
		expect(await poll({ cursor: baseline.cursor })).toEqual(baseline);

		vi.mocked(Date.now).mockReturnValue(now + 301000);
		feed(row(2), row(2), row(1), { type: 'article' });
		respond(
			new Response(`<nav>Ignore</nav>
    <div class="prose-changelog prose"><p>One <strong>new</strong> feature &amp; more.</p>
    <p>Learn <a href="/docs">more</a>.<script>ignore()</script></p><svg>noise</svg></div>
    <footer>Ignore</footer>`)
		);
		const [one, two] = await Promise.all([poll({ cursor: baseline.cursor }), poll({ cursor: baseline.cursor })]);
		expect(one).toEqual(two);
		expect(one.events).toEqual([
			{
				name,
				eventId: row(2).changelog._id,
				timestamp: row(2).changelog.publishedAt,
				data: {
					title: 'Announcement 2',
					slug: 'announcement-2',
					url: 'https://huggingface.co/changelog/announcement-2',
					excerpt: 'One new feature & more.\nLearn more.',
				},
			},
		]);
		expect(hub).toHaveBeenCalledTimes(3);
		for (const [url, profile, options] of hub.mock.calls) {
			expect(String(url)).toMatch(/^https:\/\/huggingface\.co\//);
			expect(options?.requestInit?.headers).toBeUndefined();
			expect(profile).toMatchObject({ externalOnly: true, maxRedirects: 0 });
		}
		expect(await poll({ cursor: one.cursor })).toMatchObject({ events: [], cursor: one.cursor, truncated: false });
	});

	it('orders by publication time and stable ID, pages without skipping ties and does not replay edits', async () => {
		feed(row(1));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		const edited = row(1);
		edited.changelog.title = 'Updated';
		feed(edited, row(3, now), row(2, now));
		const first = await poll({ cursor, maxEvents: 1 });
		expect(first.events.map((e) => e.eventId)).toEqual([row(2).changelog._id]);
		expect(first.hasMore).toBe(true);
		expect(first.truncated).toBe(false);
		const second = await poll({ cursor: first.cursor, maxEvents: 1 });
		expect(second.events.map((e) => e.eventId)).toEqual([row(3).changelog._id]);
		expect(second.hasMore).toBe(false);
		expect(second.events[0]?.data).not.toHaveProperty('excerpt');
	});

	it('resets malformed cursors, signals history gaps and filters by maxAgeMs before paging', async () => {
		feed(row(1));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		feed(...[10, 9, 8, 7, 6, 5, 4].map((id) => row(id)));
		expect(await poll({ cursor: 'invalid' })).toMatchObject({ events: [], truncated: true });
		const gap = await poll({ cursor });
		expect(gap.events).toHaveLength(5);
		expect(gap).toMatchObject({ truncated: true, hasMore: true });
		const filtered = await poll({ cursor: gap.cursor, maxAgeMs: day, maxEvents: 1 });
		expect(filtered).toMatchObject({ truncated: true, hasMore: false, events: [{ eventId: row(10).changelog._id }] });
		expect(await poll({ cursor: gap.cursor, maxAgeMs: 0 })).toMatchObject({
			truncated: true,
			events: [],
			cursor: filtered.cursor,
		});
	});

	it('never rolls back the cursor on a worker with an older snapshot', async () => {
		feed(row(2));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		feed(row(1));
		expect(await poll({ cursor })).toMatchObject({ cursor, events: [], truncated: false });
	});

	it('bounds excerpts without splitting unicode characters', async () => {
		feed(row(1));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		feed(row(2), row(1));
		respond(new Response(`<div class="prose-changelog">${'🙂'.repeat(2050)}</div>`));
		expect((await poll({ cursor })).events[0]?.data.excerpt).toBe('🙂'.repeat(1999) + '…');
	});

	it('skips malformed entries and flags only the replay page that crosses their position', async () => {
		feed(row(1));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		const bad = row(3);
		bad.changelog.slug = '../private-value';
		feed(row(5), row(4), bad, row(2), row(1));
		const first = await poll({ cursor, maxEvents: 1 });
		expect(first).toMatchObject({ truncated: false, hasMore: true, events: [{ eventId: row(2).changelog._id }] });
		const second = await poll({ cursor: first.cursor, maxEvents: 1 });
		expect(second).toMatchObject({ truncated: true, hasMore: true, events: [{ eventId: row(4).changelog._id }] });
		const last = await poll({ cursor: second.cursor });
		expect(last).toMatchObject({ truncated: false, hasMore: false, events: [{ eventId: row(5).changelog._id }] });
		expect(warn).toHaveBeenCalledExactlyOnceWith({ skipped: 1 }, 'Skipped invalid changelog rows');
		expect(hub).toHaveBeenCalledTimes(5);
	});

	it('tolerates malformed activity wrappers and unknown positions without dropping valid announcements', async () => {
		feed(row(1));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		feed(null, { type: 'article' }, { type: 'changelog', changelog: { title: 'private-value' } }, row(2), row(1));
		const next = await poll({ cursor });
		expect(next).toMatchObject({ truncated: true, events: [{ eventId: row(2).changelog._id }] });
		expect(await poll({ cursor: next.cursor })).toMatchObject({ truncated: false, events: [] });
		expect(warn).toHaveBeenCalledExactlyOnceWith({ skipped: 2 }, 'Skipped invalid changelog rows');
	});

	it('rejects unexpected arguments before fetching and fails closed with no valid history', async () => {
		await expect(poll({ arguments: { slug: 'x' } })).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
		expect(hub).not.toHaveBeenCalled();
		const bad = row(1);
		bad.changelog.slug = '../unexpected';
		feed(bad);
		await expect(poll()).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
		expect(warn).toHaveBeenCalledExactlyOnceWith({ reason: 'no_valid_entries' }, 'Failed to refresh changelog');
	});

	it('shares failed refreshes for 30 seconds and resumes from the previous cursor after recovery', async () => {
		feed(row(1));
		const { cursor } = await poll();
		vi.mocked(Date.now).mockReturnValue(now + 301000);
		respond(new Response('private-value', { status: 503 }));
		const failure = { code: ProtocolErrorCode.InternalError, message: 'Failed to fetch changelog' };
		await Promise.all([poll({ cursor }), poll()].map((request) => expect(request).rejects.toMatchObject(failure)));
		vi.mocked(Date.now).mockReturnValue(now + 330999);
		await expect(poll({ cursor })).rejects.toMatchObject(failure);
		expect(hub).toHaveBeenCalledTimes(2);
		expect(warn).toHaveBeenCalledExactlyOnceWith({ reason: 'http_503' }, 'Failed to refresh changelog');
		vi.mocked(Date.now).mockReturnValue(now + 331000);
		feed(row(2), row(1));
		expect(await poll({ cursor })).toMatchObject({ truncated: false, events: [{ eventId: row(2).changelog._id }] });
	});

	it('distinguishes timeouts and incompatible responses without logging their contents', async () => {
		hub.mockRejectedValueOnce(new DOMException('private-value', 'TimeoutError'));
		respond(Response.json({ recentActivity: 'private-value' }));
		respond(new Response('private-value'));
		for (const [index, reason] of ['timeout', 'invalid_schema', 'invalid_json'].entries()) {
			vi.mocked(Date.now).mockReturnValue(now + index * 30000);
			await expect(poll()).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
			expect(warn).toHaveBeenNthCalledWith(index + 1, { reason }, 'Failed to refresh changelog');
		}
	});
});
