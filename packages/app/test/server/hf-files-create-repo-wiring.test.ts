import { Buffer } from 'node:buffer';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
	CREATE_REPO_TOOL_ID,
	DYNAMIC_SPACE_TOOL_ID,
	HF_FS_TOOL_ID,
	HF_FS_WRITE_TOOL_ID,
	HF_JOBS_TOOL_ID,
	HF_SANDBOX_EXEC_TOOL_ID,
	HF_SANDBOX_FS_TOOL_ID,
	HF_SANDBOX_TOOL_ID,
	HUB_REPO_DETAILS_TOOL_ID,
} from '@llmindset/hf-mcp';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerFactory } from '../../src/server/mcp-server.js';
import type { HfWhoamiResponse } from '../../src/server/utils/hf-whoami-client.js';
import { McpApiClient } from '../../src/server/utils/mcp-api-client.js';
import type { TransportInfo } from '../../src/shared/transport-info.js';

const originalDisabledTools = process.env.DISABLE_TOOLS;

afterEach(() => {
	if (originalDisabledTools === undefined) delete process.env.DISABLE_TOOLS;
	else process.env.DISABLE_TOOLS = originalDisabledTools;
});

const transportInfo: TransportInfo = {
	transport: 'streamableHttpJson',
	port: 3000,
	defaultHfTokenSet: false,
	externalApiMode: false,
	stdioClient: null,
};

function oauthToken(scopes?: string[] | string): string {
	const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
	const payload = Buffer.from(JSON.stringify(scopes === undefined ? {} : { scope: scopes })).toString('base64url');
	return `hf_oauth_${header}.${payload}.signature`;
}

function makeUser(auth: HfWhoamiResponse['auth']): HfWhoamiResponse {
	return {
		id: 'user-id',
		type: 'user',
		name: 'alice',
		orgs: [],
		auth,
	};
}

interface InspectToolsOptions {
	token?: string;
	user?: HfWhoamiResponse;
}

async function inspectTools({
	token,
	user,
}: InspectToolsOptions): Promise<{ enabledToolIds: string[]; toolNames: string[] }> {
	const apiClient = new McpApiClient({ type: 'static' }, transportInfo);
	const factory = createServerFactory(apiClient);
	const result = await factory(
		token ? { authorization: `Bearer ${token}` } : {},
		undefined,
		true,
		user ? { authenticatedUser: user } : {}
	);
	const client = new Client({ name: 'scope-wiring-test', version: '1.0.0' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await Promise.all([result.server.connect(serverTransport), client.connect(clientTransport)]);

	try {
		return {
			enabledToolIds: result.enabledToolIds ?? [],
			toolNames: (await client.listTools()).tools.map((tool) => tool.name),
		};
	} finally {
		await client.close();
		await result.server.close();
	}
}

describe('scope-driven legacy tool wiring', () => {
	it('exposes anonymous read-only tools without hub_repo_search', async () => {
		const result = await inspectTools({});
		expect(result.toolNames).toEqual(['hf_whoami', HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID]);
	});

	it('exposes baseline authenticated tools for OAuth token with read-repos only', async () => {
		const result = await inspectTools({
			token: oauthToken(['openid', 'read-repos']),
			user: makeUser({ type: 'oauth' }),
		});
		expect(result.toolNames).toEqual(['hf_whoami', HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID, DYNAMIC_SPACE_TOOL_ID]);
	});

	it('enables hf_fs_write (but not create_repo) for OAuth token with write-repos scope', async () => {
		const result = await inspectTools({
			token: oauthToken(['read-repos', 'write-repos']),
			user: makeUser({ type: 'oauth' }),
		});
		expect(result.toolNames).toEqual([
			'hf_whoami',
			HUB_REPO_DETAILS_TOOL_ID,
			HF_FS_TOOL_ID,
			HF_FS_WRITE_TOOL_ID,
			DYNAMIC_SPACE_TOOL_ID,
		]);
	});

	it.each(['contribute-repos', 'manage-repos'])(
		'enables create_repo and hf_fs_write for OAuth token with %s scope',
		async (scope) => {
			const result = await inspectTools({
				token: oauthToken(['read-repos', scope]),
				user: makeUser({ type: 'oauth' }),
			});
			expect(result.toolNames).toEqual([
				'hf_whoami',
				CREATE_REPO_TOOL_ID,
				HUB_REPO_DETAILS_TOOL_ID,
				HF_FS_TOOL_ID,
				HF_FS_WRITE_TOOL_ID,
				DYNAMIC_SPACE_TOOL_ID,
			]);
		}
	);

	it('enables hf_jobs and graduated hf_sandbox* tools for OAuth token with jobs scope', async () => {
		const result = await inspectTools({
			token: oauthToken('read-repos jobs'),
			user: makeUser({ type: 'oauth' }),
		});
		expect(result.toolNames).toEqual([
			'hf_whoami',
			HUB_REPO_DETAILS_TOOL_ID,
			HF_FS_TOOL_ID,
			HF_JOBS_TOOL_ID,
			HF_SANDBOX_TOOL_ID,
			HF_SANDBOX_EXEC_TOOL_ID,
			HF_SANDBOX_FS_TOOL_ID,
			DYNAMIC_SPACE_TOOL_ID,
		]);
	});

	it('requires exact OAuth scope names and fails closed when scope claim is missing', async () => {
		for (const token of [oauthToken(['contribute-repos-extra', 'write-repos-admin']), oauthToken()]) {
			const result = await inspectTools({ token, user: makeUser({ type: 'oauth' }) });
			expect(result.toolNames).toEqual(['hf_whoami', HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID, DYNAMIC_SPACE_TOOL_ID]);
		}
	});

	it('does not trust OAuth scopes without a verified identity (fail-open)', async () => {
		const result = await inspectTools({ token: oauthToken(['contribute-repos', 'jobs']) });
		expect(result.toolNames).toEqual(['hf_whoami', HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID, DYNAMIC_SPACE_TOOL_ID]);
	});

	it('gates classic read vs write PATs appropriately', async () => {
		const readResult = await inspectTools({
			token: 'hf_read_pat',
			user: makeUser({
				type: 'access_token',
				accessToken: { displayName: 'r', role: 'read', createdAt: '2026-01-01T00:00:00.000Z' },
			}),
		});
		expect(readResult.toolNames).toEqual(['hf_whoami', HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID, DYNAMIC_SPACE_TOOL_ID]);

		const writeResult = await inspectTools({
			token: 'hf_write_pat',
			user: makeUser({
				type: 'access_token',
				accessToken: { displayName: 'w', role: 'write', createdAt: '2026-01-01T00:00:00.000Z' },
			}),
		});
		expect(writeResult.toolNames).toEqual([
			'hf_whoami',
			CREATE_REPO_TOOL_ID,
			HUB_REPO_DETAILS_TOOL_ID,
			HF_FS_TOOL_ID,
			HF_FS_WRITE_TOOL_ID,
			HF_JOBS_TOOL_ID,
			HF_SANDBOX_TOOL_ID,
			HF_SANDBOX_EXEC_TOOL_ID,
			HF_SANDBOX_FS_TOOL_ID,
			DYNAMIC_SPACE_TOOL_ID,
		]);
	});

	it('gates fine-grained PATs on their specific permissions', async () => {
		const contentWriteOnly = await inspectTools({
			token: 'hf_fg_pat',
			user: makeUser({
				type: 'access_token',
				accessToken: {
					displayName: 'fg',
					role: 'fineGrained',
					createdAt: '2026-01-01T00:00:00.000Z',
					fineGrained: {
						scoped: [{ entity: { _id: 'm1', type: 'model' }, permissions: ['repo.content.write'] }],
					},
				},
			}),
		});
		expect(contentWriteOnly.toolNames).toEqual([
			'hf_whoami',
			HUB_REPO_DETAILS_TOOL_ID,
			HF_FS_TOOL_ID,
			HF_FS_WRITE_TOOL_ID,
			DYNAMIC_SPACE_TOOL_ID,
		]);
	});

	it('respects DISABLE_TOOLS for scope-enabled tools', async () => {
		process.env.DISABLE_TOOLS = CREATE_REPO_TOOL_ID;
		const result = await inspectTools({
			token: oauthToken(['contribute-repos']),
			user: makeUser({ type: 'oauth' }),
		});
		expect(result.toolNames).toEqual([
			'hf_whoami',
			HUB_REPO_DETAILS_TOOL_ID,
			HF_FS_TOOL_ID,
			HF_FS_WRITE_TOOL_ID,
			DYNAMIC_SPACE_TOOL_ID,
		]);
	});
});
