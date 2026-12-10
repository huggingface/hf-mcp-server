import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as skillCatalogCache from '../../src/server/skills/skill-catalog-cache.js';
import { toSkillCatalogSummaries } from '../../src/server/skills/skill-filter.js';
import type { SkillCatalog } from '../../src/server/skills/skill-types.js';
import { StatelessHttpTransport } from '../../src/server/transport/stateless-http-transport.js';
import type { ServerFactory } from '../../src/server/transport/base-transport.js';
import { SkillsLiveMetrics, skillsLiveMetrics } from '../../src/server/utils/skills-live-metrics.js';
import type { SkillsMetricsFilters } from '../../src/shared/skills-metrics.js';

const filters: SkillsMetricsFilters = { window: '1h', method: 'all', outcome: 'all', client: 'live-hook-test' };

describe('Skills live event hook', () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	it.each(['disabled', 'throws'])('counts each classified event once when historical logger %s', (mode) => {
		vi.stubEnv('LOG_SKILL_EVENTS', 'false');
		const historical = vi.fn(() => {
			if (mode === 'throws') throw new Error('historical unavailable');
		});
		const transport = new StatelessHttpTransport(vi.fn() as unknown as ServerFactory, express(), historical);
		const hook = transport as unknown as {
			recordSkillEvent(
				request: { method: string; params?: { uri: string } },
				start: number,
				success: boolean,
				context: { protocolEra: string; isAuthenticated: boolean; clientInfo: { name: string; version: string } }
			): void;
		};
		const before = skillsLiveMetrics.snapshot(filters).totals;
		const context = {
			protocolEra: 'modern',
			isAuthenticated: false,
			clientInfo: { name: 'live-hook-test', version: '1' },
		};
		for (const method of ['skills/list', 'skills/get', 'resources/read', 'resources/directory/read', 'tools/list']) {
			hook.recordSkillEvent({ method, params: { uri: 'skill://private/%53KILL.md' } }, Date.now(), true, context);
		}
		hook.recordSkillEvent(
			{ method: 'skills/get', params: { uri: 'skill://private/file.txt' } },
			Date.now(),
			false,
			context
		);
		const after = skillsLiveMetrics.snapshot(filters).totals;
		expect(after.requests - before.requests).toBe(5);
		expect(after.successes - before.successes).toBe(4);
		expect(after.failures - before.failures).toBe(1);
		expect(after.skillDocumentReads - before.skillDocumentReads).toBe(1);
		expect(after.supportingFileReads - before.supportingFileReads).toBe(0);
		// One SKILL.md read plus one successful skills/get; the failed get is not an activation.
		expect(after.activations - before.activations).toBe(2);
		expect(after.getRequests - before.getRequests).toBe(2);
		expect(after.getSuccesses - before.getSuccesses).toBe(1);
		expect(after.listRequests - before.listRequests).toBe(1);
		expect(after.anonymousRequests - before.anonymousRequests).toBe(5);
		expect(after.authenticatedRequests - before.authenticatedRequests).toBe(0);
		expect(historical).toHaveBeenCalledTimes(5);
	});

	it('attributes verified catalog skill paths, profile and auth without retaining unlisted URIs', () => {
		vi.stubEnv('LOG_SKILL_EVENTS', 'false');
		const catalog: SkillCatalog = {
			manifestPath: '/tmp/skills.json',
			loadedAt: 1000,
			hasMcpFilters: true,
			entries: [
				{
					uri: 'skill://hf-jobs/SKILL.md',
					skillPath: 'hf-jobs',
					frontmatter: { name: 'hf-jobs', description: 'Jobs skill' },
					mcp: {
						profiles: ['ptc'],
						requiresCapabilities: ['canManageJobsAndSandboxes'],
						requiresTools: ['hf_job_run'],
					},
					resources: [{ uri: 'skill://hf-jobs/SKILL.md', digest: 'sha256:00', size: 10 }],
				},
			],
			entriesByUri: new Map(),
			resourcesByUri: new Map(),
			directories: new Map(),
		};
		catalog.entriesByUri.set(catalog.entries[0]!.uri, catalog.entries[0]!);
		vi.spyOn(skillCatalogCache, 'peekSkillCatalog').mockReturnValue(catalog);

		const isolated = new SkillsLiveMetrics();
		isolated.setCatalogSkills(toSkillCatalogSummaries(catalog));
		vi.spyOn(skillsLiveMetrics, 'record').mockImplementation((input) => isolated.record(input));

		const transport = new StatelessHttpTransport(vi.fn() as unknown as ServerFactory, express(), vi.fn());
		const hook = transport as unknown as {
			recordSkillEvent(
				request: { method: string; params?: { uri: string } },
				start: number,
				success: boolean,
				context: {
					protocolEra: string;
					isAuthenticated: boolean;
					profile?: 'legacy' | 'ptc';
					clientInfo: { name: string; version: string };
				}
			): void;
		};
		const context = {
			protocolEra: 'modern',
			isAuthenticated: true,
			profile: 'ptc' as const,
			clientInfo: { name: 'ptc-agent', version: '2.0' },
		};
		hook.recordSkillEvent({ method: 'skills/list' }, Date.now(), true, context);
		hook.recordSkillEvent(
			{ method: 'resources/read', params: { uri: 'skill://hf-jobs/references/guide.md' } },
			Date.now(),
			true,
			context
		);
		hook.recordSkillEvent(
			{ method: 'resources/read', params: { uri: 'skill://hf-jobs/%53KILL.md' } },
			Date.now(),
			true,
			context
		);
		hook.recordSkillEvent(
			{ method: 'skills/get', params: { uri: 'skill://SECRET-UNLISTED/SKILL.md' } },
			Date.now(),
			false,
			context
		);

		const snap = isolated.snapshot({ window: '1h', client: '', method: 'all', outcome: 'all', profile: 'ptc' });
		expect(JSON.stringify(snap)).not.toContain('SECRET-UNLISTED');
		expect(snap.unmatchedSkillRequests).toBe(1);
		expect(snap.totals).toMatchObject({
			requests: 4,
			authenticatedRequests: 4,
			anonymousRequests: 0,
			activations: 1,
			skillDocumentReads: 1,
			supportingFileReads: 1,
		});
		expect(snap.bySkill).toEqual([
			expect.objectContaining({
				skillPath: 'hf-jobs',
				activations: 1,
				skillDocumentReads: 1,
				supportingFileReads: 1,
				distinctClients: 1,
			}),
		]);
		expect(snap.byClient).toEqual([
			expect.objectContaining({
				name: 'ptc-agent',
				version: '2.0',
				profiles: ['ptc'],
				distinctSkillsActivated: 1,
			}),
		]);
	});
});
