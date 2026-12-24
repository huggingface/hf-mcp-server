import { describe, expect, it, vi } from 'vitest';
import { spaceInfo } from '@huggingface/hub';
import { HUB_REPO_DETAILS_TOOL_CONFIG, HubInspectTool } from './hub-inspect.js';

vi.mock('@huggingface/hub', () => ({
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
