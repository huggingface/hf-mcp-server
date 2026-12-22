import { fetchWithProfile, NETWORK_FETCH_PROFILES, readCappedText } from '@llmindset/hf-mcp/network';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { z } from 'zod';
import type { EventsPollParams, EventsPollResult } from './events.js';

export const CHANGELOG_PUBLISHED = 'changelog.published';
const NEXT_POLL_MS = 6 * 60 * 60 * 1000;
const CACHE_MS = 5 * 60 * 1000;
const EXCERPT_LENGTH = 2000;
const PAGE_SIZE = 5;
const FEED_URL =
	'https://huggingface.co/api/recent-activity?feedType=org&entity=changelog&activityType=article&limit=20';

export const CHANGELOG_DESCRIPTOR = {
	name: CHANGELOG_PUBLISHED,
	description:
		'Fires when Hugging Face publishes a new Hub changelog entry. Subscribe without arguments and keep once=false for ongoing announcements. Includes a plain-text excerpt when available.',
	delivery: ['poll'],
	inputSchema: { type: 'object', properties: {}, additionalProperties: false },
	payloadSchema: {
		type: 'object',
		properties: {
			title: { type: 'string' },
			slug: { type: 'string' },
			url: { type: 'string', format: 'uri' },
			excerpt: { type: 'string', maxLength: EXCERPT_LENGTH },
		},
		required: ['title', 'slug', 'url'],
	},
};

const EntrySchema = z.object({
	_id: z.string().regex(/^[a-f0-9]{24}$/),
	publishedAt: z.iso.datetime(),
	title: z.string().min(1).max(1000),
	slug: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
});

async function fetchPublicText(url: string): Promise<string> {
	// Never forward credentials or cookies: all clients share this public snapshot.
	const signal = AbortSignal.timeout(5000);
	const { response } = await fetchWithProfile(
		url,
		{ ...NETWORK_FETCH_PROFILES.hfHub(), maxRedirects: 0 },
		{
			requestInit: { signal },
		}
	);
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Hub returned ${response.status}`);
	}
	return readCappedText(response, 1024 * 1024, signal);
}

function articleExcerpt(html: string): string | undefined {
	const chunks: string[] = [];
	function visit(node: DefaultTreeAdapterTypes.Node, inArticle: boolean): void {
		if ('value' in node && inArticle) chunks.push(node.value);
		if ('tagName' in node) {
			if (['script', 'style', 'svg', 'iframe', 'button', 'noscript'].includes(node.tagName)) return;
			if (!inArticle) {
				inArticle = node.attrs.some((a) => a.name === 'class' && a.value.split(/\s+/).includes('prose-changelog'));
			}
			if (inArticle && ['p', 'li', 'br', 'div', 'pre', 'h2', 'h3', 'h4'].includes(node.tagName)) chunks.push('\n');
		}
		if ('childNodes' in node) for (const child of node.childNodes) visit(child, inArticle);
	}
	visit(parse(html), false);
	const text = chunks
		.join('')
		.replace(/[^\S\n]+/g, ' ')
		.replace(/\s*\n\s*/g, '\n')
		.trim();
	if (!text) return undefined;
	const chars = Array.from(text);
	return chars.length > EXCERPT_LENGTH
		? chars
				.slice(0, EXCERPT_LENGTH - 1)
				.join('')
				.trimEnd() + '…'
		: text;
}

function publication({ _id, slug, title, publishedAt }: z.infer<typeof EntrySchema>) {
	const url = `https://huggingface.co/changelog/${slug}`;
	const timestamp = new Date(publishedAt).toISOString();
	let excerpt: Promise<string | undefined> | undefined;
	return {
		// Publication time, not activity time: edits and re-publications are not new announcements.
		position: `${timestamp}:${_id}`,
		publishedMs: Date.parse(timestamp),
		async event() {
			// Fetch only on delivery, at most once per entry per snapshot. HTML is optional enrichment.
			excerpt ??= fetchPublicText(url)
				.then(articleExcerpt)
				.catch(() => undefined);
			const text = await excerpt;
			return {
				eventId: _id,
				name: CHANGELOG_PUBLISHED,
				timestamp,
				data: { title, slug, url, ...(text ? { excerpt: text } : {}) },
			};
		},
	};
}

const FeedSchema = z.object({
	recentActivity: z.array(z.object({ type: z.string(), changelog: z.unknown().optional() })).max(20),
});

async function loadFeed() {
	const feed = FeedSchema.parse(JSON.parse(await fetchPublicText(FEED_URL)));
	const unique = new Map<string, ReturnType<typeof publication>>();
	for (const row of feed.recentActivity) {
		if (row.type !== 'changelog') continue;
		const entry = EntrySchema.parse(row.changelog);
		unique.set(entry._id, publication(entry));
	}
	const entries = [...unique.values()].sort((a, b) => a.position.localeCompare(b.position));
	const oldest = entries[0]?.position;
	const latest = entries.at(-1)?.position;
	// An empty or incompatible upstream response must not reset every subscriber.
	if (!oldest || !latest) throw new Error('Missing changelog history');
	return { entries, oldest, latest };
}

let snapshot: { expires: number; feed: ReturnType<typeof loadFeed> } | undefined;

async function getFeed() {
	if (!snapshot || snapshot.expires <= Date.now()) {
		snapshot = { expires: Date.now() + CACHE_MS, feed: loadFeed() };
	}
	const current = snapshot;
	try {
		return await current.feed;
	} catch {
		if (snapshot === current) snapshot = undefined;
		throw new ProtocolError(ProtocolErrorCode.InternalError, 'Failed to fetch changelog');
	}
}

export async function pollChangelog({
	arguments: args,
	cursor,
	maxEvents,
	maxAgeMs,
}: EventsPollParams): Promise<EventsPollResult> {
	if (args && Object.keys(args).length) {
		throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'changelog.published takes no arguments');
	}
	const { entries, oldest, latest } = await getFeed();
	const result = {
		resultType: 'complete' as const,
		events: [],
		cursor: latest,
		truncated: false,
		hasMore: false,
		nextPollMs: NEXT_POLL_MS,
	};
	if (cursor == null) return result;
	if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z:[a-f0-9]{24}$/.test(cursor)) {
		return { ...result, truncated: true };
	}
	// Another worker may have a slightly older cached snapshot. Never rewind a client.
	if (cursor >= latest) return { ...result, cursor };
	const newer = entries.filter((entry) => entry.position > cursor);
	const floor = maxAgeMs === undefined ? -Infinity : Date.now() - maxAgeMs;
	const eligible = newer.filter((entry) => entry.publishedMs >= floor);
	const batch = eligible.slice(0, Math.min(maxEvents ?? PAGE_SIZE, PAGE_SIZE));
	return {
		...result,
		events: await Promise.all(batch.map((entry) => entry.event())),
		cursor: batch.at(-1)?.position ?? latest,
		truncated: cursor < oldest || newer.length > eligible.length,
		hasMore: eligible.length > batch.length,
	};
}
