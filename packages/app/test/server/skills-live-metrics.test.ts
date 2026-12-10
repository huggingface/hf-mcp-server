import { describe, expect, it } from 'vitest';
import {
	SkillsLiveMetrics,
	isSkillDocumentUri,
	parseSkillsMetricsFilters,
	SKILLS_MAX_AGE_MS,
	SKILLS_MAX_CLIENTS,
	SKILLS_MAX_SLICES_PER_MINUTE,
} from '../../src/server/utils/skills-live-metrics.js';
import type {
	SkillCatalogEntrySummary,
	SkillsLiveMetricsSnapshot,
	SkillsMetricsFilters,
} from '../../src/shared/skills-metrics.js';

const defaults: SkillsMetricsFilters = { window: '1h', client: '', method: 'all', outcome: 'all' };
const COUNT_FIELDS = [
	'requests',
	'successes',
	'failures',
	'skillDocumentReads',
	'supportingFileReads',
	'activations',
	'getRequests',
	'getSuccesses',
	'listRequests',
	'directoryRequests',
	'anonymousRequests',
	'authenticatedRequests',
] as const;

function skill(skillPath: string, profiles: SkillCatalogEntrySummary['profiles'] = ['legacy', 'ptc']) {
	return {
		skillPath,
		name: skillPath,
		description: `${skillPath} description`,
		uri: `skill://${skillPath}/SKILL.md`,
		profiles,
		requiresCapabilities: [],
		requiresTools: [],
		resourceCount: 2,
	};
}

/** Every breakdown that partitions the selected events must sum back to the totals. */
function expectConsistent(result: SkillsLiveMetricsSnapshot): void {
	expect(
		result.byClient.reduce((sum, group) => sum + group.requests, 0) +
			result.nonListingClientRequests +
			result.clientOverflowRequests
	).toBe(result.totals.requests);
	expect(result.nonListingClients.reduce((sum, group) => sum + group.requests, 0)).toBe(
		result.nonListingClientRequests
	);
	expect(
		result.bySkill.reduce((sum, row) => sum + row.requests, 0) +
			result.unmatchedSkillRequests +
			result.totals.listRequests
	).toBe(result.totals.requests);
	for (const groups of [result.byMethod, result.timeline, result.series]) {
		for (const field of COUNT_FIELDS) {
			expect(groups.reduce((sum, group) => sum + group[field], 0)).toBe(result.totals[field]);
		}
	}
	for (let i = 1; i < result.series.length; i++) {
		expect(result.series[i]?.bucketStart).toBe((result.series[i - 1]?.bucketStart ?? 0) + result.bucketMs);
	}
}

describe('Skills live metrics', () => {
	it('aggregates successes and reads with consistent filters and full-window rates', () => {
		let now = 0;
		const metrics = new SkillsLiveMetrics(() => now);
		now = 60_000;
		metrics.record({ method: 'skills/list', success: true, skillDocument: false, clientName: 'Alpha' });
		metrics.record({ method: 'skills/get', success: true, skillDocument: true, clientName: 'Alpha' });
		metrics.record({ method: 'skills/get', success: false, skillDocument: true, clientName: 'Alpha' });
		now = 120_000;
		metrics.record({ method: 'skills/resource-read', success: true, skillDocument: false, clientVersion: 'BETA' });
		metrics.record({ method: 'skills/directory-read', success: true, skillDocument: false });
		const all = metrics.snapshot(defaults);
		expect(all.totals).toEqual({
			requests: 5,
			successes: 4,
			failures: 1,
			skillDocumentReads: 0,
			supportingFileReads: 1,
			activations: 1,
			getRequests: 2,
			getSuccesses: 1,
			listRequests: 1,
			directoryRequests: 1,
			anonymousRequests: 5,
			authenticatedRequests: 0,
			requestsPerMinute: 5 / 60,
			lastSeen: now,
		});
		for (const filters of [
			{},
			{ client: 'aLpHa' },
			{ client: 'beta' },
			{ method: 'skills/get' as const },
			{ outcome: 'failure' as const },
			{ client: 'alpha', method: 'skills/get' as const, outcome: 'success' as const },
			{ window: '15m' as const },
			{ window: '24h' as const },
		]) {
			expectConsistent(metrics.snapshot({ ...defaults, ...filters }));
		}
		expect(metrics.snapshot({ ...defaults, client: 'beta' }).totals.requests).toBe(1);
		expect(metrics.snapshot({ ...defaults, outcome: 'failure' }).totals.skillDocumentReads).toBe(0);
		expect(metrics.snapshot({ ...defaults, outcome: 'failure' }).totals.activations).toBe(0);
		expect(metrics.snapshot({ ...defaults, window: '15m' }).totals.requestsPerMinute).toBe(5 / 15);
		now = 60_000 + 60 * 60_000;
		expect(metrics.snapshot(defaults).totals.requests).toBe(5); // inclusive start
		now++;
		expect(metrics.snapshot(defaults).totals.requests).toBe(2);
	});

	it('lists only clients that have called skills/list, independent of method and outcome filters', () => {
		let now = 0;
		const metrics = new SkillsLiveMetrics(() => now);
		metrics.record({
			method: 'skills/list',
			success: false,
			skillDocument: false,
			clientName: 'lister',
			clientVersion: '1',
		});
		now = 2 * 60 * 60_000; // the list falls outside the 1h window but stays in the ledger
		metrics.record({
			method: 'skills/resource-read',
			success: true,
			skillDocument: true,
			clientName: 'lister',
			clientVersion: '1',
		});
		// Same name, different version: a separate client that has never listed.
		metrics.record({
			method: 'skills/get',
			success: true,
			skillDocument: false,
			clientName: 'lister',
			clientVersion: '2',
		});
		metrics.record({ method: 'skills/resource-read', success: true, skillDocument: true, clientName: 'reader' });

		const result = metrics.snapshot({ ...defaults, method: 'skills/resource-read', outcome: 'success' });
		expect(result.byClient).toEqual([
			expect.objectContaining({ name: 'lister', version: '1', requests: 1, skillDocumentReads: 1, activations: 1 }),
		]);
		expect(result.nonListingClientRequests).toBe(1);
		expect(result.nonListingClients).toEqual([
			expect.objectContaining({ name: 'reader', version: '', requests: 1, profiles: ['legacy'] }),
		]);
		expect(result.totals.requests).toBe(2);
		expect(metrics.snapshot(defaults).nonListingClientRequests).toBe(2);

		now += SKILLS_MAX_AGE_MS; // the list expires from the ledger; the reads remain in the 24h window
		now -= 60 * 60_000;
		const expired = metrics.snapshot({ ...defaults, window: '24h' });
		expect(expired.byClient).toEqual([]);
		expect(expired.nonListingClientRequests).toBe(3);
		expect(expired.nonListingClients).toHaveLength(3);
		expectConsistent(expired);
	});

	it('counts file content retrieval separately from metadata probes and failed gets', () => {
		const metrics = new SkillsLiveMetrics(() => 0);
		metrics.record({ method: 'skills/get', success: true, skillDocument: true });
		metrics.record({ method: 'skills/get', success: false, skillDocument: false });
		expect(metrics.snapshot(defaults).totals).toMatchObject({
			requests: 2,
			skillDocumentReads: 0,
			supportingFileReads: 0,
			getRequests: 2,
			getSuccesses: 1,
			activations: 1,
		});
		metrics.record({ method: 'skills/resource-read', success: true, skillDocument: true });
		metrics.record({ method: 'skills/resource-read', success: false, skillDocument: true });
		metrics.record({ method: 'skills/resource-read', success: true, skillDocument: false });
		expect(metrics.snapshot(defaults).totals).toMatchObject({
			requests: 5,
			skillDocumentReads: 1,
			supportingFileReads: 1,
			activations: 2,
		});
	});

	it('coalesces events per minute, reports startup coverage and expires at exact TTL boundaries', () => {
		let now = 0;
		const metrics = new SkillsLiveMetrics(() => now);
		expect(metrics.snapshot(defaults).retention.truncated).toBe(true);
		now = 1000;
		for (let i = 0; i < 10_001; i++) {
			metrics.record({ method: 'skills/list', success: true, skillDocument: false });
		}
		let result = metrics.snapshot(defaults);
		expect(result.retention).toMatchObject({
			retainedEvents: 10_001,
			retainedSlices: 1,
			retainedBuckets: 1,
			capacityEvictions: 0,
			availableSince: 0,
		});
		now += SKILLS_MAX_AGE_MS;
		expect(metrics.snapshot({ ...defaults, window: '24h' }).totals.requests).toBe(10_001);
		now++;
		result = metrics.snapshot(defaults);
		expect(result.retention).toMatchObject({
			retainedEvents: 0,
			retainedSlices: 0,
			retainedBuckets: 0,
			trackedClients: 0,
			expiredEvents: 10_001,
			capacityEvictions: 0,
			truncated: false,
		});
		expect(result.retention.availableSince).toBe(now - SKILLS_MAX_AGE_MS);
		expect(result.totals.lastSeen).toBeNull();
		expect(result.timeline).toEqual([]);
		expect(result.series.every((bucket) => bucket.requests === 0 && !bucket.uncovered)).toBe(true);
	});

	it('marks series buckets before process startup as uncovered rather than zero traffic', () => {
		const startedAt = 60 * 60_000 + 30_000;
		let now = startedAt;
		const metrics = new SkillsLiveMetrics(() => now);
		metrics.record({ method: 'skills/list', success: true, skillDocument: false, clientName: 'a' });
		now = startedAt + 2 * 60_000;
		const result = metrics.snapshot({ ...defaults, window: '15m' });
		expect(result.bucketMs).toBe(60_000);
		expect(result.series).toHaveLength(16);
		expect(result.series[0]?.bucketStart).toBe(Math.floor(result.windowStart / 60_000) * 60_000);
		expect(result.series.at(-1)?.bucketStart).toBe(Math.floor(now / 60_000) * 60_000);
		const uncovered = result.series.filter((bucket) => bucket.uncovered);
		expect(uncovered).toHaveLength(13);
		expect(uncovered.every((bucket) => bucket.bucketEnd <= startedAt && bucket.requests === 0)).toBe(true);
		// The startup minute is partially covered and holds the event.
		expect(result.series[13]).toMatchObject({ bucketStart: 60 * 60_000, uncovered: false, requests: 1 });
		expect(result.retention.truncated).toBe(true);
		expectConsistent(result);
	});

	it('retains rare activations across 400k skills/list calls in 24h without truncation', () => {
		let now = 0;
		const metrics = new SkillsLiveMetrics(() => now);
		metrics.setCatalogSkills([skill('hf-cli'), skill('datasets', ['legacy']), skill('jobs', ['ptc'])]);
		const total = 400_000;
		let activations = 0;
		for (let i = 0; i < total; i++) {
			now = Math.floor((i * SKILLS_MAX_AGE_MS) / total);
			const clientName = `poller-${String(i % 20)}`;
			metrics.record({ method: 'skills/list', success: true, skillDocument: false, clientName, clientVersion: '1' });
			if (i % 20_000 === 10_000) {
				metrics.record({
					method: 'skills/resource-read',
					success: true,
					skillDocument: true,
					clientName: 'reader',
					clientVersion: '2',
					isAuthenticated: true,
					profile: 'ptc',
					skillPath: 'hf-cli',
				});
				metrics.record({
					method: 'skills/get',
					success: true,
					skillDocument: false,
					clientName: `poller-${String(Math.floor(i / 20_000))}`,
					clientVersion: '1',
					skillPath: 'datasets',
				});
				activations += 2;
			}
		}
		now = SKILLS_MAX_AGE_MS;
		const day = metrics.snapshot({ ...defaults, window: '24h' });
		expect(day.retention).toMatchObject({ truncated: false, capacityEvictions: 0, expiredEvents: 0 });
		expect(day.retention.retainedEvents).toBe(total + activations);
		expect(day.retention.retainedBuckets).toBeLessThanOrEqual(day.retention.maxBuckets);
		expect(day.retention.retainedSlices).toBeLessThan(1441 * 25);
		expect(day.totals).toMatchObject({
			requests: total + activations,
			listRequests: total,
			activations,
			skillDocumentReads: activations / 2,
			getSuccesses: activations / 2,
			authenticatedRequests: activations / 2,
		});
		// The first activation (~23.5h ago) is still in totals, bySkill, byClient and series.
		const firstAt = Math.floor((10_000 * SKILLS_MAX_AGE_MS) / total);
		expect(SKILLS_MAX_AGE_MS - firstAt).toBeGreaterThan(23 * 60 * 60_000);
		const firstBucket = day.series.find((bucket) => bucket.bucketStart <= firstAt && firstAt < bucket.bucketEnd);
		expect(firstBucket?.activations).toBe(2);
		expect(day.bySkill.map((row) => [row.skillPath, row.activations, row.distinctClients])).toEqual([
			['datasets', 20, 20],
			['hf-cli', 20, 1],
			['jobs', 0, 0],
		]);
		expect(day.bySkill.find((row) => row.skillPath === 'hf-cli')?.lastActivatedAt).toBeGreaterThan(firstAt);
		expect(day.byClient).toHaveLength(20);
		expect(day.byClient.reduce((sum, row) => sum + row.getSuccesses, 0)).toBe(20);
		expect(day.nonListingClients).toEqual([
			expect.objectContaining({ name: 'reader', activations: 20, profiles: ['ptc'], distinctSkillsActivated: 1 }),
		]);
		expect(day.bucketMs).toBe(15 * 60_000);
		expect(day.series).toHaveLength(97);
		expect(day.series.some((bucket) => bucket.uncovered)).toBe(false);
		expectConsistent(day);

		const hour = metrics.snapshot(defaults);
		expect(hour.series).toHaveLength(61);
		expect(hour.retention.truncated).toBe(false);
		expectConsistent(hour);
		const quarter = metrics.snapshot({ ...defaults, window: '15m' });
		expect(quarter.series).toHaveLength(16);
		expectConsistent(quarter);

		const ptc = metrics.snapshot({ ...defaults, window: '24h', profile: 'ptc' });
		expect(ptc.totals.requests).toBe(20);
		expect(ptc.bySkill.map((row) => row.skillPath)).toEqual(['hf-cli', 'jobs']);
		expectConsistent(ptc);
	});

	it('bounds the client registry and per-minute slices while keeping totals exact', () => {
		let now = 0;
		const metrics = new SkillsLiveMetrics(() => now);
		const spoofed = SKILLS_MAX_CLIENTS + 100;
		for (let i = 0; i < spoofed; i++) {
			metrics.record({ method: 'skills/list', success: true, skillDocument: false, clientName: `spoof-${String(i)}` });
		}
		let result = metrics.snapshot(defaults);
		expect(result.byClient).toHaveLength(SKILLS_MAX_CLIENTS);
		expect(result.retention.trackedClients).toBe(SKILLS_MAX_CLIENTS);
		expect(result.clientOverflowRequests).toBe(100);
		expect(result.totals.requests).toBe(spoofed);
		expect(result.retention.capacityEvictions).toBe(100);
		expect(metrics.snapshot({ ...defaults, client: 'spoof' }).totals.requests).toBe(SKILLS_MAX_CLIENTS);
		expectConsistent(result);

		// Next minute: 500 clients x 4 outcome/auth variants = 2000 distinct slices.
		now = 60_000;
		let events = 0;
		for (let i = 0; i < SKILLS_MAX_CLIENTS; i++) {
			for (const success of [true, false]) {
				for (const isAuthenticated of [true, false]) {
					metrics.record({
						method: 'skills/get',
						success,
						isAuthenticated,
						skillDocument: false,
						clientName: `spoof-${String(i)}`,
					});
					events++;
				}
			}
		}
		result = metrics.snapshot(defaults);
		expect(result.retention.retainedSlices).toBe(SKILLS_MAX_CLIENTS + 1 + SKILLS_MAX_SLICES_PER_MINUTE + 4);
		expect(result.retention.capacityEvictions).toBe(100 + events - SKILLS_MAX_SLICES_PER_MINUTE);
		expect(result.totals).toMatchObject({
			requests: spoofed + events,
			getRequests: events,
			getSuccesses: events / 2,
			failures: events / 2,
			authenticatedRequests: events / 2,
		});
		expectConsistent(result);
		// Spoofed clients age out after 24h and free registry capacity.
		now += SKILLS_MAX_AGE_MS + 1;
		metrics.record({ method: 'skills/list', success: true, skillDocument: false, clientName: 'fresh' });
		result = metrics.snapshot(defaults);
		expect(result.byClient.map((row) => row.name)).toEqual(['fresh']);
		expect(result.retention.trackedClients).toBe(1);
	});

	it('stores only bounded allowlisted fields, attributes only catalog skills, and returns detached snapshots', () => {
		const metrics = new SkillsLiveMetrics(() => 0);
		const input = {
			method: 'skills/get' as const,
			success: true,
			skillDocument: true,
			clientName: 'a'.repeat(1000),
			clientVersion: 'b'.repeat(1000),
			userHash: 'PRIVATE',
			sessionId: 'PRIVATE',
			requestId: 'PRIVATE',
			targetUri: 'PRIVATE',
			skillPath: 'PRIVATE',
			body: 'PRIVATE',
			content: 'PRIVATE',
			error: 'PRIVATE',
		};
		metrics.record(input);
		metrics.record({ ...input, method: 'skills/list' });
		expect(JSON.stringify(metrics)).not.toContain('PRIVATE');
		let result = metrics.snapshot(defaults);
		expect(JSON.stringify(result)).not.toContain('PRIVATE');
		expect(result.unmatchedSkillRequests).toBe(1);
		expect(result.byClient[0]?.name.length).toBe(128);
		expect(result.byClient[0]?.version.length).toBe(128);
		result.totals.requests = 999;
		result.byClient.length = 0;
		expect(metrics.snapshot(defaults).totals.requests).toBe(2);

		metrics.setCatalogSkills([
			{ ...skill('hf-cli'), name: 'n'.repeat(1000), description: 'd\u0000'.repeat(1000) },
			{ ...skill('bad\npath') },
			{ ...skill('x'.repeat(300)) },
		]);
		metrics.record({ ...input, skillPath: 'hf-cli' });
		metrics.record({ ...input, skillPath: 'hf-cli/../PRIVATE' });
		result = metrics.snapshot(defaults);
		expect(JSON.stringify(result)).not.toContain('PRIVATE');
		expect(result.bySkill).toHaveLength(1);
		expect(result.bySkill[0]).toMatchObject({ skillPath: 'hf-cli', requests: 1, activations: 1 });
		expect(result.bySkill[0]?.name).toHaveLength(128);
		expect(result.bySkill[0]?.description).not.toContain('\u0000');
		expect(result.unmatchedSkillRequests).toBe(2);
		expectConsistent(result);
	});

	it('preserves active catalog against lagging worker updates and attributes retired skills', () => {
		let now = 1_000;
		const metrics = new SkillsLiveMetrics(() => now);
		// Worker A loads initial catalog at t=1000
		metrics.setCatalogSkills([skill('old-skill'), skill('shared-skill')], 1_000);
		metrics.record({ method: 'skills/get', success: true, skillDocument: true, skillPath: 'old-skill' });

		// Worker A refreshes at t=2000: removes old-skill, adds new-skill
		now = 2_000;
		metrics.setCatalogSkills([skill('new-skill'), skill('shared-skill')], 2_000);

		// Lagging Worker B re-sends its older t=1000 catalog and still serves an event for old-skill
		now = 2_500;
		metrics.setCatalogSkills([skill('old-skill'), skill('shared-skill')], 1_000);
		metrics.record({ method: 'skills/resource-read', success: true, skillDocument: true, skillPath: 'old-skill' });

		const snap = metrics.snapshot(defaults);
		expect(snap.unmatchedSkillRequests).toBe(0);
		const byPath = new Map(snap.bySkill.map((row) => [row.skillPath, row]));
		expect(byPath.get('new-skill')).toMatchObject({ inCatalog: true, activations: 0 });
		expect(byPath.get('shared-skill')).toMatchObject({ inCatalog: true, activations: 0 });
		expect(byPath.get('old-skill')).toMatchObject({ inCatalog: false, activations: 2, requests: 2 });
		expectConsistent(snap);
	});

	it('decodes only the URI path and safely handles malformed escapes', () => {
		expect(isSkillDocumentUri('hf://skills/example/%53KILL%2Emd?x=1')).toBe(true);
		expect(isSkillDocumentUri('hf://skills/example%2FSKILL.md')).toBe(true);
		for (const uri of [
			undefined,
			'bad',
			'hf://skills/%XX/SKILL.md',
			'hf://skills/file?x=/SKILL.md',
			'hf://skills/skill.md',
		]) {
			expect(isSkillDocumentUri(uri)).toBe(false);
		}
	});

	it('strictly validates bounded filters', () => {
		expect(parseSkillsMetricsFilters({})).toEqual({ ...defaults, profile: 'all' });
		expect(
			parseSkillsMetricsFilters({
				window: '24h',
				client: 'ABC',
				method: 'skills/get',
				outcome: 'failure',
				profile: 'ptc',
			})
		).toEqual({ window: '24h', client: 'ABC', method: 'skills/get', outcome: 'failure', profile: 'ptc' });
		for (const query of [
			{ window: '2h' },
			{ method: 'resources/read' },
			{ outcome: 'ok' },
			{ profile: 'bench' },
			{ profile: ['ptc'] },
			{ client: ['x'] },
			{ client: {} },
			{ client: 'x'.repeat(129) },
			{ extra: '' },
			{ window: '' },
		])
			expect(parseSkillsMetricsFilters(query)).toBeNull();
	});
});
