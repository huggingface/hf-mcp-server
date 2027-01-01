import { describe, expect, it, vi } from 'vitest';
import { datasetInfo, HubApiError, modelInfo, spaceInfo } from '@huggingface/hub';
import { HUB_REPO_DETAILS_TOOL_CONFIG, HubInspectTool } from './hub-inspect.js';

vi.mock(import('@huggingface/hub'), async (importOriginal) => ({
	...(await importOriginal()),
	modelInfo: vi.fn(),
	datasetInfo: vi.fn(),
	spaceInfo: vi.fn(),
}));

describe('HUB_REPO_DETAILS_TOOL_CONFIG', () => {
	it('defaults to overview and accepts dataset viewer operations', () => {
		const parsed = HUB_REPO_DETAILS_TOOL_CONFIG.schema.parse({
			repo_ids: ['rajpurkar/squad'],
			repo_type: 'dataset',
			operations: ['dataset_structure', 'dataset_preview'],
			config: 'plain_text',
			split: 'train',
			offset: 0,
			limit: 5,
		});

		expect(HUB_REPO_DETAILS_TOOL_CONFIG.schema.shape).not.toHaveProperty('include_readme');
		expect(parsed).not.toHaveProperty('include_readme');
		expect(parsed.operations).toEqual(['dataset_structure', 'dataset_preview']);
	});

	it('does not expose a redundant readme operation', () => {
		expect(() =>
			HUB_REPO_DETAILS_TOOL_CONFIG.schema.parse({
				repo_ids: ['rajpurkar/squad'],
				operations: ['readme'],
			})
		).toThrow();
	});

	it('passes accessToken and formats runtime for private Spaces', async () => {
		vi.mocked(spaceInfo<'subdomain' | 'runtime'>).mockResolvedValueOnce({
			id: '65f000000000000000000001',
			name: 'org/private-site',
			private: true,
			sdk: 'gradio',
			likes: 0,
			updatedAt: new Date('2026-12-10T12:00:00Z'),
			subdomain: 'org-private-site',
			runtime: { stage: 'RUNNING', hardware: { current: 'cpu-basic', requested: 'cpu-basic' } },
		});

		const result = await new HubInspectTool('hf_test_token').inspect({
			repo_ids: ['org/private-site'],
			repo_type: 'space',
		});

		expect(spaceInfo).toHaveBeenCalledWith(
			expect.objectContaining({ name: 'org/private-site', accessToken: 'hf_test_token' })
		);
		expect(typeof vi.mocked(spaceInfo).mock.calls[0]?.[0].fetch).toBe('function');
		expect(result.formatted).toContain('- **Visibility:** Private/Protected');
		expect(result.formatted).toContain('- **Runtime Stage:** RUNNING');
		expect(result.formatted).toContain('- **Hardware:** cpu-basic');
		expect(result.formatted).toContain('- **App URL:** https://org-private-site.hf.space');
	});

	it('uses the static app domain for public static Spaces', async () => {
		vi.mocked(spaceInfo<'subdomain' | 'runtime'>).mockResolvedValueOnce({
			id: '65f000000000000000000002',
			name: 'org/site',
			private: false,
			sdk: 'static',
			likes: 0,
			updatedAt: new Date('2026-12-10T12:00:00Z'),
			subdomain: 'org-site',
			runtime: { stage: 'RUNNING', hardware: { current: null, requested: null } },
		});

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/site'], repo_type: 'space' });

		expect(result.formatted).toContain('- **App URL:** https://org-site.static.hf.space');
		expect(result.formatted).not.toContain('**Visibility:**');
		expect(result.formatted).not.toContain('**Hardware:**');
	});
});

describe('HubInspectTool auto-detection', () => {
	it.each(['model', 'dataset', 'space'])('reports a %s timeout rather than a missing repo', async (type) => {
		const timeout = new DOMException('Deadline exceeded', 'TimeoutError');
		const missing = new Error('Repository not found');
		vi.mocked(modelInfo).mockRejectedValueOnce(type === 'model' ? timeout : missing);
		vi.mocked(datasetInfo).mockRejectedValueOnce(type === 'dataset' ? timeout : missing);
		vi.mocked(spaceInfo).mockRejectedValueOnce(type === 'space' ? timeout : missing);

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/repo'] });

		expect(result.resultsShared).toBe(0);
		expect(result.formatted).toContain('timed out');
		expect(result.formatted).not.toContain('Could not find repo');
	});

	it('keeps a match when another lookup times out', async () => {
		vi.mocked(modelInfo).mockRejectedValueOnce(new DOMException('Deadline exceeded', 'TimeoutError'));
		vi.mocked(datasetInfo).mockRejectedValueOnce(new Error('Repository not found'));
		vi.mocked(spaceInfo<never>).mockResolvedValueOnce({
			id: '65f000000000000000000003',
			name: 'org/site',
			private: false,
			sdk: 'static',
			likes: 0,
			updatedAt: new Date('2026-12-10T12:00:00Z'),
		});

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/site'] });

		expect(result.resultsShared).toBe(1);
		expect(result.formatted).toContain('**Type: Space**');
	});

	it('reports a failed lookup rather than a missing repo', async () => {
		const limited = (kind: string) =>
			new HubApiError(`https://huggingface.co/api/${kind}/org/repo`, 429, undefined, 'Too Many Requests');
		vi.mocked(modelInfo).mockRejectedValueOnce(limited('models'));
		vi.mocked(datasetInfo).mockRejectedValueOnce(limited('datasets'));
		vi.mocked(spaceInfo).mockRejectedValueOnce(limited('spaces'));

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/repo'] });

		expect(result.resultsShared).toBe(0);
		expect(result.formatted).toContain("Could not look up repo 'org/repo'");
		expect(result.formatted).toContain('Too Many Requests');
		expect(result.formatted).not.toContain('Could not find repo');
	});

	it('reports a server error even when the other lookups miss', async () => {
		const missing = new HubApiError(
			'https://huggingface.co/api/models/org/repo',
			404,
			undefined,
			'Repository not found'
		);
		vi.mocked(modelInfo).mockRejectedValueOnce(missing);
		vi.mocked(datasetInfo).mockRejectedValueOnce(new Error('Repository not found'));
		vi.mocked(spaceInfo).mockRejectedValueOnce(
			new HubApiError('https://huggingface.co/api/spaces/org/repo', 500, undefined, 'Internal Error')
		);

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/repo'] });

		expect(result.formatted).toContain("Could not look up repo 'org/repo': Internal Error");
	});

	it('does not call a 401 a lookup failure, since the Hub also answers 401 for a missing repo', async () => {
		const denied = (kind: string) =>
			new HubApiError(`https://huggingface.co/api/${kind}/org/repo`, 401, undefined, 'Invalid username or password.');
		vi.mocked(modelInfo).mockRejectedValueOnce(denied('models'));
		vi.mocked(datasetInfo).mockRejectedValueOnce(denied('datasets'));
		vi.mocked(spaceInfo).mockRejectedValueOnce(denied('spaces'));

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/repo'] });

		expect(result.formatted).toContain(
			"Could not find repo 'org/repo' as model, dataset, or space, or it is private and needs a token with access to it."
		);
		expect(result.formatted).not.toContain('Could not look up');
	});

	it('still reports not found when all three lookups miss', async () => {
		const missing = new Error('Repository not found');
		vi.mocked(modelInfo).mockRejectedValueOnce(missing);
		vi.mocked(datasetInfo).mockRejectedValueOnce(missing);
		vi.mocked(spaceInfo).mockRejectedValueOnce(missing);

		const result = await new HubInspectTool().inspect({ repo_ids: ['org/repo'] });

		expect(result.formatted).toContain("Could not find repo 'org/repo'");
	});
});
