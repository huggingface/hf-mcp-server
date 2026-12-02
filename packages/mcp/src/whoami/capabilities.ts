import { getGrantedOAuthScopes } from './oauth-scopes.js';
import type { HfWhoamiResponse } from './response-schema.js';
import type { AppEntityType, RawFineGrainedEntityType } from './entity-types.js';

/**
 * Resolved Hugging Face authorization capabilities for the current request.
 *
 * Single source of truth shared by both the PTC toolset and the normal/legacy
 * toolset to decide which tools are advertised and callable.
 */
export interface AuthCapabilities {
	readonly isAuthenticated: boolean;
	readonly isVerified: boolean;
	readonly canCreateRepos: boolean;
	readonly canWriteFiles: boolean;
	readonly canReadJobs: boolean;
	readonly canManageJobsAndSandboxes: boolean;
}

export type CapabilityRequirement =
	| 'anonymous'
	| 'authenticated'
	| 'verified'
	| 'canCreateRepos'
	| 'canWriteFiles'
	| 'canReadJobs'
	| 'canManageJobsAndSandboxes';

export function hasCapability(requirement: CapabilityRequirement, capabilities: AuthCapabilities): boolean {
	switch (requirement) {
		case 'anonymous':
			return true;
		case 'authenticated':
			return capabilities.isAuthenticated;
		case 'verified':
			return capabilities.isVerified;
		default:
			return capabilities[requirement];
	}
}

type Grants = Partial<Omit<AuthCapabilities, 'isAuthenticated' | 'isVerified'>>;

const verified = (grants: Grants = {}): AuthCapabilities => ({
	isAuthenticated: true,
	isVerified: true,
	canCreateRepos: false,
	canWriteFiles: false,
	canReadJobs: false,
	canManageJobsAndSandboxes: false,
	...grants,
});

export const ANONYMOUS_CAPABILITIES: AuthCapabilities = Object.freeze({
	isAuthenticated: false,
	isVerified: false,
	canCreateRepos: false,
	canWriteFiles: false,
	canReadJobs: false,
	canManageJobsAndSandboxes: false,
});

const UNVERIFIED_AUTHENTICATED_CAPABILITIES: AuthCapabilities = Object.freeze({
	isAuthenticated: true,
	isVerified: false,
	canCreateRepos: false,
	canWriteFiles: false,
	canReadJobs: true,
	canManageJobsAndSandboxes: false,
});

export const FULL_WRITE_CAPABILITIES: AuthCapabilities = Object.freeze(
	verified({
		canCreateRepos: true,
		canWriteFiles: true,
		canReadJobs: true,
		canManageJobsAndSandboxes: true,
	})
);

const NAMESPACE_ENTITY_TYPES: ReadonlySet<string> = new Set<RawFineGrainedEntityType>(['user', 'org']);
const WRITABLE_REPO_ENTITY_TYPES: ReadonlySet<string> = new Set<RawFineGrainedEntityType>([
	'user',
	'org',
	'resource-group',
	'model',
	'dataset',
	'space',
	'bucket',
]);
const APP_WRITABLE_ENTITY_TYPES: ReadonlySet<string> = new Set<AppEntityType>([
	'org',
	'model',
	'dataset',
	'space',
	'bucket',
]);
const CREATE_PERMS = ['repo.write', 'repo.contribute.write'] as const;
const WRITE_PERMS = ['repo.content.write', ...CREATE_PERMS] as const;

type AccessToken = HfWhoamiResponse['auth']['accessToken'];
type FineGrained = NonNullable<AccessToken>['fineGrained'];
type AppScope = Extract<HfWhoamiResponse, { type: 'app' }>['scope'];

const hasAny = (held: readonly string[], wanted: readonly string[]): boolean => wanted.some((p) => held.includes(p));

function fineGrainedCapabilities(fineGrained: FineGrained): AuthCapabilities {
	const scoped = fineGrained?.scoped ?? [];
	const namespaces = scoped.filter((grant) => NAMESPACE_ENTITY_TYPES.has(grant.entity.type));
	const jobPerms = [...(fineGrained?.global ?? []), ...namespaces.flatMap((grant) => grant.permissions)];
	const canManageJobsAndSandboxes = jobPerms.includes('job.write');
	return verified({
		canCreateRepos: namespaces.some((grant) => hasAny(grant.permissions, CREATE_PERMS)),
		canWriteFiles: scoped.some(
			(grant) => WRITABLE_REPO_ENTITY_TYPES.has(grant.entity.type) && hasAny(grant.permissions, WRITE_PERMS)
		),
		canReadJobs: canManageJobsAndSandboxes || jobPerms.includes('job.read'),
		canManageJobsAndSandboxes,
	});
}

function accessTokenCapabilities(accessToken: AccessToken): AuthCapabilities {
	switch (accessToken?.role) {
		case 'write':
			return FULL_WRITE_CAPABILITIES;
		case 'read':
			return verified({ canReadJobs: true });
		case 'fineGrained':
			return fineGrainedCapabilities(accessToken.fineGrained);
		default:
			return verified();
	}
}

function oauthCapabilities(hfToken: string): AuthCapabilities {
	const scopes = new Set(getGrantedOAuthScopes(hfToken).scopes);
	const canCreateRepos = scopes.has('contribute-repos') || scopes.has('manage-repos');
	const jobs = scopes.has('jobs');
	return verified({
		canCreateRepos,
		canWriteFiles: canCreateRepos || scopes.has('write-repos'),
		canReadJobs: jobs,
		canManageJobsAndSandboxes: jobs,
	});
}

function appCapabilities(scope: AppScope): AuthCapabilities {
	if (scope?.role !== 'write') {
		return verified();
	}
	const entities = scope.entities ?? [];
	return verified({
		canCreateRepos: entities.some((entity) => typeof entity === 'object' && entity.type === 'org'),
		canWriteFiles: entities.some((entity) => typeof entity === 'object' && APP_WRITABLE_ENTITY_TYPES.has(entity.type)),
	});
}

/**
 * Resolve tool capabilities from the supplied bearer token and Hub `/api/whoami-v2`
 * response across all supported authentication modes:
 * - Anonymous (`!hfToken`)
 * - Unverified fail-open (`hfToken` present, `whoami-v2` unavailable)
 * - App tokens (`type === 'app'`)
 * - Personal Access Token (`access_token`: `read`, `write`, `fineGrained`)
 * - OAuth access token (`oauth`: JWT `scope` claim)
 * - Other credentials (conservative read-only)
 */
export function resolveAuthCapabilities(
	hfToken: string | undefined,
	userDetails: HfWhoamiResponse | undefined
): AuthCapabilities {
	if (!hfToken) {
		return ANONYMOUS_CAPABILITIES;
	}
	if (!userDetails) {
		return UNVERIFIED_AUTHENTICATED_CAPABILITIES;
	}
	if (userDetails.type === 'app') {
		return appCapabilities(userDetails.scope);
	}
	switch (userDetails.auth.type) {
		case 'access_token':
			return accessTokenCapabilities(userDetails.auth.accessToken);
		case 'oauth':
			return oauthCapabilities(hfToken);
		default:
			return verified();
	}
}

const CAPABILITY_KEYS = Object.keys(ANONYMOUS_CAPABILITIES) as (keyof AuthCapabilities)[];

/**
 * Compact deterministic fingerprint of resolved capabilities for cache / memo keys.
 */
export function authCapabilitiesFingerprint(capabilities: AuthCapabilities): string {
	return CAPABILITY_KEYS.map((key) => (capabilities[key] ? '1' : '0')).join('');
}
