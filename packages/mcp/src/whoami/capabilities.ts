import { getGrantedOAuthScopes } from './oauth-scopes.js';
import type { HfWhoamiResponse } from './response-schema.js';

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

const READ_ONLY_AUTHENTICATED_CAPABILITIES: AuthCapabilities = Object.freeze({
	isAuthenticated: true,
	isVerified: true,
	canCreateRepos: false,
	canWriteFiles: false,
	canReadJobs: false,
	canManageJobsAndSandboxes: false,
});

const CLASSIC_READ_PAT_CAPABILITIES: AuthCapabilities = Object.freeze({
	isAuthenticated: true,
	isVerified: true,
	canCreateRepos: false,
	canWriteFiles: false,
	canReadJobs: true,
	canManageJobsAndSandboxes: false,
});

export const FULL_WRITE_CAPABILITIES: AuthCapabilities = Object.freeze({
	isAuthenticated: true,
	isVerified: true,
	canCreateRepos: true,
	canWriteFiles: true,
	canReadJobs: true,
	canManageJobsAndSandboxes: true,
});

const CREATION_ENTITY_TYPES = new Set(['user', 'org']);
const WRITABLE_REPO_ENTITY_TYPES = new Set(['user', 'org', 'resource-group', 'model', 'dataset', 'space', 'bucket']);

/**
 * Resolve tool capabilities from the supplied bearer token and Hub `/api/whoami-v2`
 * response across all supported authentication modes:
 * - Anonymous (`!hfToken`)
 * - Unverified fail-open (`hfToken` present, `whoami-v2` unavailable)
 * - Personal Access Token (`access_token`: `read`, `write`, `fineGrained`)
 * - OAuth access token (`oauth`: JWT `scope` claim)
 * - App tokens (`type === 'app'`) and other credentials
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

	const authType = userDetails.auth.type;

	if (authType === 'access_token') {
		const accessToken = userDetails.auth.accessToken;
		const role = accessToken?.role;
		if (role === 'write') {
			return FULL_WRITE_CAPABILITIES;
		}
		if (role === 'read') {
			return CLASSIC_READ_PAT_CAPABILITIES;
		}
		if (role === 'fineGrained') {
			const globalPerms = new Set<string>(accessToken?.fineGrained?.global ?? []);
			const scoped = accessToken?.fineGrained?.scoped ?? [];

			let canCreateRepos = false;
			let canWriteFiles = false;
			let canManageJobsAndSandboxes = globalPerms.has('job.write');
			let canReadJobs = canManageJobsAndSandboxes || globalPerms.has('job.read');

			for (const grant of scoped) {
				const entityType = grant.entity.type;
				const perms = grant.permissions;
				const isNamespace = CREATION_ENTITY_TYPES.has(entityType);

				if (isNamespace) {
					if (perms.includes('repo.write') || perms.includes('repo.contribute.write')) {
						canCreateRepos = true;
					}
					if (perms.includes('job.write')) {
						canManageJobsAndSandboxes = true;
						canReadJobs = true;
					} else if (perms.includes('job.read')) {
						canReadJobs = true;
					}
				}

				if (
					WRITABLE_REPO_ENTITY_TYPES.has(entityType) &&
					(perms.includes('repo.content.write') ||
						perms.includes('repo.write') ||
						perms.includes('repo.contribute.write'))
				) {
					canWriteFiles = true;
				}
			}

			return {
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos,
				canWriteFiles,
				canReadJobs,
				canManageJobsAndSandboxes,
			};
		}
		return READ_ONLY_AUTHENTICATED_CAPABILITIES;
	}

	if (authType === 'oauth') {
		const granted = getGrantedOAuthScopes(hfToken);
		if (granted.status !== 'available' || !granted.scopes) {
			return READ_ONLY_AUTHENTICATED_CAPABILITIES;
		}
		const scopes = new Set(granted.scopes);
		const canCreateRepos = scopes.has('contribute-repos') || scopes.has('manage-repos');
		const canWriteFiles = scopes.has('write-repos') || scopes.has('contribute-repos') || scopes.has('manage-repos');
		const hasJobsScope = scopes.has('jobs');
		return {
			isAuthenticated: true,
			isVerified: true,
			canCreateRepos,
			canWriteFiles,
			canReadJobs: hasJobsScope,
			canManageJobsAndSandboxes: hasJobsScope,
		};
	}

	if (userDetails.type === 'app') {
		if (userDetails.scope?.role === 'write') {
			const entities = userDetails.scope.entities ?? [];
			const hasOrgEntity = entities.some((entity) => typeof entity === 'object' && entity.type === 'org');
			const hasWritableEntity = entities.some(
				(entity) => typeof entity === 'string' || WRITABLE_REPO_ENTITY_TYPES.has(entity.type)
			);
			return {
				isAuthenticated: true,
				isVerified: true,
				canCreateRepos: hasOrgEntity,
				canWriteFiles: hasWritableEntity,
				canReadJobs: false,
				canManageJobsAndSandboxes: false,
			};
		}
		return READ_ONLY_AUTHENTICATED_CAPABILITIES;
	}

	return READ_ONLY_AUTHENTICATED_CAPABILITIES;
}

/**
 * Compact deterministic fingerprint of resolved capabilities for cache / memo keys.
 */
export function authCapabilitiesFingerprint(capabilities: AuthCapabilities): string {
	return [
		capabilities.isAuthenticated ? '1' : '0',
		capabilities.isVerified ? '1' : '0',
		capabilities.canCreateRepos ? '1' : '0',
		capabilities.canWriteFiles ? '1' : '0',
		capabilities.canReadJobs ? '1' : '0',
		capabilities.canManageJobsAndSandboxes ? '1' : '0',
	].join('');
}
