import { describe, expect, it } from 'vitest';
import {
	ANONYMOUS_CAPABILITIES,
	FULL_WRITE_CAPABILITIES,
	authCapabilitiesFingerprint,
	hasCapability,
	resolveAuthCapabilities,
} from './capabilities.js';
import { createHfWhoamiOutput } from './normalize.js';
import { hfWhoamiResponseSchema, type HfWhoamiResponse } from './response-schema.js';
import { ptcAccessTier } from '../ptc/index.js';

function makeOAuthJwt(scope: string): string {
	const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
	const payload = Buffer.from(JSON.stringify({ sub: 'user-1', scope })).toString('base64url');
	return `hf_oauth_${header}.${payload}.sig`;
}

function makeUser(auth: HfWhoamiResponse['auth']): HfWhoamiResponse {
	return {
		id: 'u1',
		type: 'user',
		name: 'alice',
		orgs: [],
		auth,
	};
}

describe('resolveAuthCapabilities', () => {
	it('returns anonymous capabilities when token is absent', () => {
		expect(resolveAuthCapabilities(undefined, undefined)).toEqual(ANONYMOUS_CAPABILITIES);
		expect(authCapabilitiesFingerprint(ANONYMOUS_CAPABILITIES)).toBe('000000');
	});

	it('returns unverified fail-open capabilities (isVerified: false) when token is present but userDetails is missing', () => {
		const caps = resolveAuthCapabilities('hf_unverified_token', undefined);
		expect(caps).toEqual({
			isAuthenticated: true,
			isVerified: false,
			canCreateRepos: false,
			canWriteFiles: false,
			canReadJobs: true,
			canManageJobsAndSandboxes: false,
		});
		expect(authCapabilitiesFingerprint(caps)).toBe('100010');
	});

	it('grants full write capabilities for classic write PAT', () => {
		const user = makeUser({
			type: 'access_token',
			accessToken: { displayName: 'w', role: 'write', createdAt: '2026-01-01T00:00:00.000Z' },
		});
		expect(resolveAuthCapabilities('hf_write', user)).toEqual(FULL_WRITE_CAPABILITIES);
		expect(authCapabilitiesFingerprint(FULL_WRITE_CAPABILITIES)).toBe('111111');
	});

	it('grants read + job.read only for classic read PAT', () => {
		const user = makeUser({
			type: 'access_token',
			accessToken: { displayName: 'r', role: 'read', createdAt: '2026-01-01T00:00:00.000Z' },
		});
		expect(resolveAuthCapabilities('hf_read', user)).toEqual({
			isAuthenticated: true,
			isVerified: true,
			canCreateRepos: false,
			canWriteFiles: false,
			canReadJobs: true,
			canManageJobsAndSandboxes: false,
		});
	});

	describe('fine-grained PAT entity namespace distinction', () => {
		it('grants file writes only (NOT repo creation) when repo.write is scoped to a specific model/dataset/space/bucket', () => {
			for (const entityType of ['model', 'dataset', 'space', 'bucket'] as const) {
				const user = makeUser({
					type: 'access_token',
					accessToken: {
						displayName: `fg-${entityType}-write`,
						role: 'fineGrained',
						createdAt: '2026-01-01T00:00:00.000Z',
						fineGrained: {
							scoped: [
								{
									entity: { _id: 'e1', type: entityType, name: 'alice/repo' },
									permissions: ['repo.write'],
								},
							],
						},
					},
				});
				expect(resolveAuthCapabilities('hf_fg', user)).toEqual({
					isAuthenticated: true,
					isVerified: true,
					canCreateRepos: false,
					canWriteFiles: true,
					canReadJobs: false,
					canManageJobsAndSandboxes: false,
				});
			}
		});

		it('grants both repo creation and file writes when repo.write or repo.contribute.write is scoped to user/org', () => {
			for (const entityType of ['user', 'org'] as const) {
				for (const perm of ['repo.write', 'repo.contribute.write'] as const) {
					const user = makeUser({
						type: 'access_token',
						accessToken: {
							displayName: `fg-${entityType}-${perm}`,
							role: 'fineGrained',
							createdAt: '2026-01-01T00:00:00.000Z',
							fineGrained: {
								scoped: [
									{
										entity: { _id: 'ns1', type: entityType, name: 'alice' },
										permissions: [perm],
									},
								],
							},
						},
					});
					expect(resolveAuthCapabilities('hf_fg', user)).toEqual({
						isAuthenticated: true,
						isVerified: true,
						canCreateRepos: true,
						canWriteFiles: true,
						canReadJobs: false,
						canManageJobsAndSandboxes: false,
					});
				}
			}
		});

		it('grants file writes only (NOT repo creation) when repo.write is scoped to a resource-group', () => {
			const user = makeUser({
				type: 'access_token',
				accessToken: {
					displayName: 'fg-resource-group-write',
					role: 'fineGrained',
					createdAt: '2026-01-01T00:00:00.000Z',
					fineGrained: {
						scoped: [
							{
								entity: { _id: 'rg1', type: 'resource-group', name: 'my-group' },
								permissions: ['repo.write'],
							},
						],
					},
				},
			});
			expect(resolveAuthCapabilities('hf_fg', user)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});

		it('grants repo file writes without repo creation for repo.content.write on a namespace or repo', () => {
			const user = makeUser({
				type: 'access_token',
				accessToken: {
					displayName: 'fg-content-write',
					role: 'fineGrained',
					createdAt: '2026-01-01T00:00:00.000Z',
					fineGrained: {
						scoped: [
							{
								entity: { _id: 'u1', type: 'user', name: 'alice' },
								permissions: ['repo.content.write'],
							},
						],
					},
				},
			});
			expect(resolveAuthCapabilities('hf_fg', user)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});

		it('grants org-scoped job.read and job.write accurately and ignores job perms on non-namespace entities', () => {
			const orgJobRead = makeUser({
				type: 'access_token',
				accessToken: {
					displayName: 'fg-org-job-read',
					role: 'fineGrained',
					createdAt: '2026-01-01T00:00:00.000Z',
					fineGrained: {
						scoped: [{ entity: { _id: 'o1', type: 'org', name: 'acme' }, permissions: ['job.read'] }],
					},
				},
			});
			expect(resolveAuthCapabilities('hf_fg', orgJobRead)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: true,
				canManageJobsAndSandboxes: false,
			});

			const orgJobWrite = makeUser({
				type: 'access_token',
				accessToken: {
					displayName: 'fg-org-job-write',
					role: 'fineGrained',
					createdAt: '2026-01-01T00:00:00.000Z',
					fineGrained: {
						scoped: [{ entity: { _id: 'o1', type: 'org', name: 'acme' }, permissions: ['job.write'] }],
					},
				},
			});
			expect(resolveAuthCapabilities('hf_fg', orgJobWrite)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: true,
				canManageJobsAndSandboxes: true,
			});
		});

		it('parses container entity grants via hfWhoamiResponseSchema without failing and preserves sibling grants', () => {
			const parsed = hfWhoamiResponseSchema.parse({
				id: 'u1',
				type: 'user',
				name: 'alice',
				orgs: [],
				auth: {
					type: 'access_token',
					accessToken: {
						displayName: 'fg-container-and-org-jobs',
						role: 'fineGrained',
						createdAt: '2026-01-01T00:00:00.000Z',
						fineGrained: {
							scoped: [
								{
									entity: { _id: 'c1', type: 'container', name: 'alice/my-container' },
									permissions: ['repo.write'],
								},
								{
									entity: { _id: 'o1', type: 'org', name: 'acme' },
									permissions: ['job.write'],
								},
							],
						},
					},
				},
			});

			// Container grant does NOT unlock MCP repo writes/creates, while org job.write is preserved!
			expect(resolveAuthCapabilities('hf_fg', parsed)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: true,
				canManageJobsAndSandboxes: true,
			});
		});
	});

	describe('OAuth JWT scopes', () => {
		const oauthUser = makeUser({ type: 'oauth' });

		it('keeps read-repos OAuth tokens read-only without job.read', () => {
			expect(resolveAuthCapabilities(makeOAuthJwt('openid profile read-repos'), oauthUser)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});

		it('grants file writes only for write-repos', () => {
			expect(resolveAuthCapabilities(makeOAuthJwt('read-repos write-repos'), oauthUser)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});

		it('grants repo creation and file writes for contribute-repos or manage-repos', () => {
			for (const scope of ['contribute-repos', 'manage-repos']) {
				expect(resolveAuthCapabilities(makeOAuthJwt(scope), oauthUser)).toEqual({
					isAuthenticated: true,
					isVerified: true,
					canCreateRepos: true,
					canWriteFiles: true,
					canReadJobs: false,
					canManageJobsAndSandboxes: false,
				});
			}
		});

		it('grants jobs and sandboxes only when jobs scope is present', () => {
			expect(resolveAuthCapabilities(makeOAuthJwt('read-repos jobs'), oauthUser)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: true,
				canManageJobsAndSandboxes: true,
			});
		});

		it('defaults to read-only authenticated when OAuth token cannot be decoded', () => {
			expect(resolveAuthCapabilities('hf_oauth_opaque_token', oauthUser)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});
	});

	describe('App tokens (conservative)', () => {
		it('never grants Jobs/Sandboxes to app tokens, and restricts repo creation to org-scoped write apps', () => {
			const singleModelWriteApp: HfWhoamiResponse = {
				id: 'app1',
				type: 'app',
				name: 'my-app',
				scope: { role: 'write', entities: [{ type: 'model', name: 'alice/m1' }] },
				auth: { type: 'app_token' },
			};
			expect(resolveAuthCapabilities('hf_app', singleModelWriteApp)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});

			const orgWriteApp: HfWhoamiResponse = {
				id: 'app2',
				type: 'app',
				name: 'org-app',
				scope: { role: 'write', entities: [{ type: 'org', name: 'acme' }] },
				auth: { type: 'app_token' },
			};
			expect(resolveAuthCapabilities('hf_app', orgWriteApp)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: true,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});

			const containerOnlyWriteApp: HfWhoamiResponse = {
				id: 'app-container',
				type: 'app',
				name: 'container-app',
				scope: { role: 'write', entities: [{ type: 'container', name: 'alice/my-container' }] },
				auth: { type: 'app_token' },
			};
			expect(resolveAuthCapabilities('hf_app', containerOnlyWriteApp)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});

			const readApp: HfWhoamiResponse = {
				id: 'app3',
				type: 'app',
				name: 'read-app',
				scope: { role: 'read', entities: [{ type: 'org', name: 'acme' }] },
				auth: { type: 'app_token' },
			};
			expect(resolveAuthCapabilities('hf_app', readApp)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});

		it('does not treat bare string entities on app tokens as writable and checks app principal before auth.type', () => {
			const bareStringApp: HfWhoamiResponse = {
				id: 'app4',
				type: 'app',
				name: 'string-entity-app',
				scope: { role: 'write', entities: ['alice/unknown-entity'] },
				auth: { type: 'app_token' },
			};
			expect(resolveAuthCapabilities('hf_app', bareStringApp)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});

			const appWithAccessTokenAuth: HfWhoamiResponse = {
				id: 'app5',
				type: 'app',
				name: 'app-with-access-token-auth',
				scope: { role: 'read', entities: [{ type: 'org', name: 'acme' }] },
				auth: {
					type: 'access_token',
					accessToken: { displayName: 'legacy', role: 'write', createdAt: '2026-01-01T00:00:00.000Z' },
				},
			};
			expect(resolveAuthCapabilities('hf_app', appWithAccessTokenAuth)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: false,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
		});
	});

	describe('Unknown future Hub entity types (D1 resilience)', () => {
		it('parses, normalizes, and resolves capabilities when fine-grained or app scopes contain an unknown entity type', () => {
			const rawFineGrained = {
				id: 'u-future',
				type: 'user',
				name: 'alice',
				orgs: [],
				auth: {
					type: 'access_token',
					accessToken: {
						displayName: 'future-fg',
						role: 'fineGrained',
						createdAt: '2026-01-01T00:00:00.000Z',
						fineGrained: {
							scoped: [
								{ entity: { _id: 'e1', type: 'future-widget', name: 'w1' }, permissions: ['repo.write'] },
								{ entity: { _id: 'e2', type: 'model', name: 'alice/m1' }, permissions: ['repo.content.write'] },
							],
						},
					},
				},
			};
			const parsed = hfWhoamiResponseSchema.parse(rawFineGrained);
			expect(resolveAuthCapabilities('hf_fg', parsed)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
			const normalized = createHfWhoamiOutput(parsed, 'hf_fg', 'guidance');
			expect(normalized.status).toBe('authenticated');
			if (normalized.status === 'authenticated' && normalized.credential.type === 'personal_access_token') {
				expect(normalized.credential.permissions?.scoped).toHaveLength(1);
				expect(normalized.credential.permissions?.scoped[0]?.entity.type).toBe('model');
			}

			const rawApp = {
				id: 'app-future',
				type: 'app',
				name: 'future-app',
				scope: {
					role: 'write',
					entities: [
						{ type: 'future-widget', name: 'alice/w1' },
						{ type: 'dataset', name: 'alice/ds1' },
					],
				},
				auth: { type: 'app_token' },
			};
			const parsedApp = hfWhoamiResponseSchema.parse(rawApp);
			expect(resolveAuthCapabilities('hf_app', parsedApp)).toEqual({
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: false,
				canWriteFiles: true,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			});
			const normalizedApp = createHfWhoamiOutput(parsedApp, 'hf_app', 'guidance');
			expect(normalizedApp.status).toBe('authenticated');
			if (normalizedApp.status === 'authenticated' && normalizedApp.credential.type === 'app_token') {
				expect(normalizedApp.credential.entities).toEqual([{ type: 'dataset', name: 'alice/ds1' }]);
			}
		});
	});

	describe('hasCapability and ptcAccessTier', () => {
		it('evaluates capability requirements and maps coarse PTC access tiers', () => {
			expect(hasCapability('anonymous', ANONYMOUS_CAPABILITIES)).toBe(true);
			expect(hasCapability('authenticated', ANONYMOUS_CAPABILITIES)).toBe(false);
			expect(hasCapability('verified', ANONYMOUS_CAPABILITIES)).toBe(false);
			expect(hasCapability('canCreateRepos', FULL_WRITE_CAPABILITIES)).toBe(true);

			expect(ptcAccessTier(ANONYMOUS_CAPABILITIES)).toBe('anonymous');
			expect(ptcAccessTier(resolveAuthCapabilities('hf_x', undefined))).toBe('authenticated');
			expect(ptcAccessTier(FULL_WRITE_CAPABILITIES)).toBe('write');
		});
	});
});
