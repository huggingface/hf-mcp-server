import {
	ProtocolError,
	ProtocolErrorCode,
	type CacheHint,
	type McpServer,
	type ServerResult,
} from '@modelcontextprotocol/server';
import { logger } from '../utils/logger.js';
import type { ReadableSkillFile, SkillCatalog } from './skill-types.js';
import {
	getSkill,
	listSkillResources,
	listSkills,
	readSkillDirectory,
	readSkillFile,
	skillsListTag,
} from './skill-resource-data.js';
import { RESOURCES_DIRECTORY_READ_METHOD, ResourcesDirectoryReadParamsSchema } from './skill-directory-schema.js';
import {
	SKILLS_GET_METHOD,
	SKILLS_LIST_METHOD,
	SkillsGetParamsSchema,
	SkillsListParamsSchema,
} from './skill-method-schema.js';

interface RegisterSkillResourcesOptions {
	protocolVersion?: string;
	ttlMs: number;
	/**
	 * Salt for the `skills/list` definition tag; undefined disables the tag. The tag
	 * is only sent beside the cache fields (2026-era protocol).
	 */
	tagSalt?: string;
	/**
	 * Defaults to `public` for unfiltered snapshots and `private` for curated ones:
	 * callers with different tokens or bouquets receive different skill subsets, so a
	 * shared cache must not serve one caller's subset to another.
	 */
	cacheScope?: SkillCacheScope;
}

type SkillCacheScope = 'public' | 'private';

function skillCacheScope(catalog: SkillCatalog): SkillCacheScope {
	return catalog.hasMcpFilters ? 'private' : 'public';
}

function isCacheAwareProtocol(protocolVersion: string | undefined): boolean {
	return protocolVersion !== undefined && protocolVersion >= '2026-07-28';
}

function registerReadable(
	server: McpServer,
	file: ReadableSkillFile,
	ttlMs: number,
	cacheScope: SkillCacheScope
): void {
	server.registerResource(
		file.name,
		file.uri,
		{
			...(file.description ? { description: file.description } : {}),
			mimeType: file.mimeType,
			cacheHint: { ttlMs, cacheScope },
		},
		async () => ({ contents: [readSkillFile(file)] })
	);
}

export function registerSkillResources(
	server: McpServer,
	catalog: SkillCatalog,
	options: RegisterSkillResourcesOptions
): void {
	const cacheScope = options.cacheScope ?? skillCacheScope(catalog);
	const cacheFields: Required<Pick<CacheHint, 'ttlMs' | 'cacheScope'>> | Record<string, never> = isCacheAwareProtocol(
		options.protocolVersion
	)
		? { ttlMs: options.ttlMs, cacheScope }
		: {};

	for (const file of catalog.resourcesByUri.values()) {
		registerReadable(server, file, options.ttlMs, cacheScope);
	}

	server.server.setRequestHandler(
		SKILLS_LIST_METHOD,
		{ params: SkillsListParamsSchema },
		({ cursor }): ServerResult => {
			const result = listSkills(catalog, cursor);
			if (!result) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Invalid skills/list cursor: ${cursor ?? ''}`);
			}
			return {
				...result,
				...cacheFields,
				...(isCacheAwareProtocol(options.protocolVersion) && options.tagSalt !== undefined
					? { tag: skillsListTag(catalog, options.tagSalt) }
					: {}),
			} as ServerResult;
		}
	);

	server.server.setRequestHandler(SKILLS_GET_METHOD, { params: SkillsGetParamsSchema }, ({ uri }): ServerResult => {
		const skill = getSkill(catalog, uri);
		if (!skill) {
			throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown skill URI: ${uri}`);
		}
		return { skill, ...cacheFields } as ServerResult;
	});

	server.server.setRequestHandler(
		RESOURCES_DIRECTORY_READ_METHOD,
		{ params: ResourcesDirectoryReadParamsSchema },
		({ uri, cursor }): ServerResult => {
			const listing = readSkillDirectory(catalog, uri, cursor);
			if (!listing) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Not a directory resource: ${uri}`);
			}
			return listing as ServerResult;
		}
	);

	logger.info(
		{ skills: catalog.entries.length, resources: listSkillResources(catalog).length },
		'registered skill resources'
	);
}
