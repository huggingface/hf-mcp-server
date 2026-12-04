import { createRepo } from '@huggingface/hub';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithProfile } from './network/fetch-profile.js';
import { CREATE_REPO_TOOL_CONFIG, CreateRepoTool, formatCreateRepoResult } from './create-repo.js';

vi.mock('@huggingface/hub', () => ({
	createRepo: vi.fn(),
}));

vi.mock('./network/fetch-profile.js', () => ({
	fetchWithProfile: vi.fn(),
	NETWORK_FETCH_PROFILES: {
		externalHttps: vi.fn(() => ({
			urlPolicy: { validate: vi.fn() },
			timeoutMs: 12_500,
			maxRedirects: 3,
			externalOnly: true,
		})),
	},
}));

describe('CreateRepoTool', () => {
	beforeEach(() => {
		vi.mocked(createRepo).mockReset();
		vi.mocked(createRepo).mockResolvedValue({
			repoUrl: 'https://huggingface.co/alice/example-model',
			id: '0123456789abcdef01234567',
		});
		vi.mocked(fetchWithProfile).mockReset();
	});

	it('describes the hf:// repo URI contract', () => {
		const config = CreateRepoTool.createToolConfig();

		expect(config.description).toContain('hf:// destination URI');
		expect(config.schema.shape.uri.description).toContain('hf://models|datasets|spaces|buckets/OWNER/NAME');
		expect(config.schema.shape.source_uri.description).toContain('hf://models|datasets|spaces/OWNER/NAME');
		expect(config.schema.shape.hardware.description).toContain('suggested_hardware in the README does NOT set');
		expect(config.schema.shape.hardware.description).toContain('PRO account');
	});

	it('creates a model repository from a destination URI', async () => {
		const result = await new CreateRepoTool('token').create({
			uri: 'hf://models/alice/example-model',
		});

		expect(createRepo).toHaveBeenCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/example-model', type: 'model' },
		});
		expect(result).toEqual({
			action: 'created',
			uri: 'hf://models/alice/example-model',
			url: 'https://huggingface.co/alice/example-model',
			repo: 'alice/example-model',
			repo_type: 'model',
			id: '0123456789abcdef01234567',
		});
		expect(CREATE_REPO_TOOL_CONFIG.outputSchema.parse(result)).toEqual(result);
	});

	it('creates a dataset repository', async () => {
		await new CreateRepoTool('token').create({
			uri: 'hf://datasets/alice/example-dataset',
			private: true,
		});

		expect(createRepo).toHaveBeenCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/example-dataset', type: 'dataset' },
			visibility: 'private',
		});
	});

	it('creates a bucket repository', async () => {
		vi.mocked(createRepo).mockResolvedValue({
			repoUrl: 'https://huggingface.co/buckets/alice/example-bucket',
			id: 'bucket-id',
		});

		const result = await new CreateRepoTool('token').create({
			uri: 'hf://buckets/alice/example-bucket',
			private: true,
		});

		expect(createRepo).toHaveBeenCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/example-bucket', type: 'bucket' },
			visibility: 'private',
		});
		expect(result).toMatchObject({
			action: 'created',
			uri: 'hf://buckets/alice/example-bucket',
			repo: 'alice/example-bucket',
			repo_type: 'bucket',
			id: 'bucket-id',
		});
	});

	it('creates a Space repository with sdk', async () => {
		vi.mocked(createRepo).mockResolvedValue({
			repoUrl: 'https://huggingface.co/spaces/alice/demo',
			id: 'abcdefabcdefabcdefabcdef',
		});

		await new CreateRepoTool('token').create({
			uri: 'hf://spaces/alice/demo',
			sdk: 'gradio',
		});

		expect(createRepo).toHaveBeenCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/demo', type: 'space' },
			sdk: 'gradio',
		});
	});

	it('creates a ZeroGPU Space with hardware and reports the Hub runtime', async () => {
		vi.mocked(createRepo).mockResolvedValue({
			repoUrl: 'https://huggingface.co/spaces/alice/demo',
			id: 'space-id',
		});
		vi.mocked(fetchWithProfile).mockResolvedValueOnce(
			runtimeResponse('alice/demo', { stage: 'BUILDING', hardware: { current: null, requested: 'zero-a10g' } })
		);

		const result = await new CreateRepoTool('token').create({
			uri: 'hf://spaces/alice/demo',
			sdk: 'gradio',
			hardware: 'zero-a10g',
			private: true,
		});

		expect(createRepo).toHaveBeenCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/demo', type: 'space' },
			visibility: 'private',
			sdk: 'gradio',
			hardware: 'zero-a10g',
		});
		expect(result).toEqual({
			action: 'created',
			uri: 'hf://spaces/alice/demo',
			url: 'https://huggingface.co/spaces/alice/demo',
			repo: 'alice/demo',
			repo_type: 'space',
			id: 'space-id',
			sdk: 'gradio',
			hardware: { requested: 'zero-a10g', stage: 'BUILDING', confirmed: true },
		});
		expect(vi.mocked(fetchWithProfile).mock.calls[0]?.[0]).toBe('https://huggingface.co/api/spaces/alice/demo/runtime');
		expect(CREATE_REPO_TOOL_CONFIG.outputSchema.parse(result)).toEqual(result);
	});

	it('defaults new ZeroGPU Spaces to the gradio sdk', async () => {
		const tool = new CreateRepoTool('token');

		const result = await tool.create({ uri: 'hf://spaces/alice/demo', hardware: 'zero-a10g' });
		expect(createRepo).toHaveBeenLastCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/demo', type: 'space' },
			sdk: 'gradio',
			hardware: 'zero-a10g',
		});
		expect(result.sdk).toBe('gradio');

		// an explicit sdk is left for the Hub to judge
		await tool.create({ uri: 'hf://spaces/alice/demo2', sdk: 'docker', hardware: 'zero-a10g' });
		expect(vi.mocked(createRepo).mock.lastCall?.[0]).toMatchObject({ sdk: 'docker', hardware: 'zero-a10g' });

		// other hardware keeps the hub library default
		await tool.create({ uri: 'hf://spaces/alice/demo3', hardware: 't4-small' });
		expect(vi.mocked(createRepo).mock.lastCall?.[0]).not.toHaveProperty('sdk');
	});

	it('still succeeds when the Space runtime cannot be read after creation', async () => {
		vi.mocked(createRepo).mockResolvedValue({
			repoUrl: 'https://huggingface.co/spaces/alice/demo',
			id: 'space-id',
		});
		vi.mocked(fetchWithProfile).mockRejectedValueOnce(new Error('network down'));

		const result = await new CreateRepoTool('token').create({
			uri: 'hf://spaces/alice/demo',
			hardware: 't4-small',
		});

		expect(result.hardware).toEqual({ requested: 't4-small', confirmed: false });
		expect(CREATE_REPO_TOOL_CONFIG.outputSchema.parse(result)).toEqual(result);
	});

	it('duplicates a model repository server-side using hf:// source and destination URIs', async () => {
		vi.mocked(fetchWithProfile).mockResolvedValue({
			response: jsonResponse({ url: 'https://huggingface.co/alice/gemma-copy', id: 'copy-id' }),
			finalUrl: new URL('https://huggingface.co/api/models/google/gemma-7b/duplicate'),
			redirectsFollowed: 0,
		});

		const result = await new CreateRepoTool('token').create({
			uri: 'hf://models/alice/gemma-copy',
			source_uri: 'hf://models/google/gemma-7b',
			private: false,
		});

		const call = vi.mocked(fetchWithProfile).mock.calls[0];
		expect(call?.[0]).toBe('https://huggingface.co/api/models/google/gemma-7b/duplicate');
		expect(call?.[2]?.requestInit).toMatchObject({
			method: 'POST',
			headers: {
				Accept: 'application/json',
				Authorization: 'Bearer token',
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({ repository: 'alice/gemma-copy', visibility: 'public' }),
		});
		expect(createRepo).not.toHaveBeenCalled();
		expect(result).toEqual({
			action: 'duplicated',
			uri: 'hf://models/alice/gemma-copy',
			url: 'https://huggingface.co/alice/gemma-copy',
			repo: 'alice/gemma-copy',
			repo_type: 'model',
			id: 'copy-id',
			source_uri: 'hf://models/google/gemma-7b',
			source_repo: 'google/gemma-7b',
		});
		expect(CREATE_REPO_TOOL_CONFIG.outputSchema.parse(result)).toEqual(result);
	});

	it('duplicates datasets and preserves source visibility when private is omitted', async () => {
		vi.mocked(fetchWithProfile).mockResolvedValue({
			response: jsonResponse({ url: 'https://huggingface.co/datasets/alice/gdpval-copy' }),
			finalUrl: new URL('https://huggingface.co/api/datasets/openai/gdpval/duplicate'),
			redirectsFollowed: 0,
		});

		await new CreateRepoTool('token').create({
			uri: 'hf://datasets/alice/gdpval-copy',
			source_uri: 'hf://datasets/openai/gdpval',
		});

		expect(vi.mocked(fetchWithProfile).mock.calls[0]?.[2]?.requestInit?.body).toBe(
			JSON.stringify({ repository: 'alice/gdpval-copy' })
		);
	});

	it('duplicates a Space onto requested hardware', async () => {
		vi.mocked(fetchWithProfile)
			.mockResolvedValueOnce({
				response: jsonResponse({ url: 'https://huggingface.co/spaces/alice/demo-copy' }),
				finalUrl: new URL('https://huggingface.co/api/spaces/source/demo/duplicate'),
				redirectsFollowed: 0,
			})
			.mockResolvedValueOnce(
				runtimeResponse('alice/demo-copy', {
					stage: 'RUNNING',
					hardware: { current: 'zero-a10g', requested: 'zero-a10g' },
				})
			);

		const result = await new CreateRepoTool('token').create({
			uri: 'hf://spaces/alice/demo-copy',
			source_uri: 'hf://spaces/source/demo',
			hardware: 'zero-a10g',
		});

		const call = vi.mocked(fetchWithProfile).mock.calls[0];
		expect(call?.[0]).toBe('https://huggingface.co/api/spaces/source/demo/duplicate');
		expect(call?.[2]?.requestInit?.body).toBe(JSON.stringify({ repository: 'alice/demo-copy', hardware: 'zero-a10g' }));
		expect(vi.mocked(fetchWithProfile).mock.calls[1]?.[0]).toBe(
			'https://huggingface.co/api/spaces/alice/demo-copy/runtime'
		);
		expect(result).toMatchObject({
			action: 'duplicated',
			hardware: { requested: 'zero-a10g', current: 'zero-a10g', stage: 'RUNNING', confirmed: true },
		});
		expect(CREATE_REPO_TOOL_CONFIG.outputSchema.parse(result)).toEqual(result);
	});

	it('includes the Hub error reason when duplication is rejected', async () => {
		vi.mocked(fetchWithProfile).mockResolvedValueOnce({
			response: new Response(JSON.stringify({ error: 'ZeroGPU Spaces are currently limited to 10 per user' }), {
				status: 400,
				headers: { 'content-type': 'application/json' },
			}),
			finalUrl: new URL('https://huggingface.co/api/spaces/source/demo/duplicate'),
			redirectsFollowed: 0,
		});

		await expect(
			new CreateRepoTool('token').create({
				uri: 'hf://spaces/alice/demo-copy',
				source_uri: 'hf://spaces/source/demo',
				hardware: 'zero-a10g',
			})
		).rejects.toThrow(
			'Duplicating source/demo to alice/demo-copy failed (400): ZeroGPU Spaces are currently limited to 10 per user'
		);
	});

	it('accepts sdk when duplicating a Space with the same sdk', async () => {
		vi.mocked(fetchWithProfile)
			.mockResolvedValueOnce({
				response: jsonResponse({ id: 'source/demo', sdk: 'gradio' }),
				finalUrl: new URL('https://huggingface.co/api/spaces/source/demo'),
				redirectsFollowed: 0,
			})
			.mockResolvedValueOnce({
				response: jsonResponse({ url: 'https://huggingface.co/spaces/alice/demo-copy' }),
				finalUrl: new URL('https://huggingface.co/api/spaces/source/demo/duplicate'),
				redirectsFollowed: 0,
			});

		const result = await new CreateRepoTool('token').create({
			uri: 'hf://spaces/alice/demo-copy',
			source_uri: 'hf://spaces/source/demo',
			sdk: 'gradio',
		});

		const calls = vi.mocked(fetchWithProfile).mock.calls;
		expect(calls[0]?.[0]).toBe('https://huggingface.co/api/spaces/source/demo');
		expect(calls[1]?.[0]).toBe('https://huggingface.co/api/spaces/source/demo/duplicate');
		expect(calls[1]?.[2]?.requestInit?.body).toBe(JSON.stringify({ repository: 'alice/demo-copy' }));
		expect(result).toMatchObject({ action: 'duplicated', repo: 'alice/demo-copy' });
	});

	it('rejects sdk when duplicating a Space with a different sdk', async () => {
		vi.mocked(fetchWithProfile).mockResolvedValueOnce({
			response: jsonResponse({ id: 'source/demo', sdk: 'docker' }),
			finalUrl: new URL('https://huggingface.co/api/spaces/source/demo'),
			redirectsFollowed: 0,
		});

		await expect(
			new CreateRepoTool('token').create({
				uri: 'hf://spaces/alice/demo-copy',
				source_uri: 'hf://spaces/source/demo',
				sdk: 'gradio',
			})
		).rejects.toThrow('sdk (gradio) does not match the source Space sdk (docker)');
		expect(fetchWithProfile).toHaveBeenCalledTimes(1);
	});

	it('passes hardware to the Hub without checking it', async () => {
		const tool = new CreateRepoTool('token');

		await tool.create({ uri: 'hf://spaces/alice/demo', hardware: 'future-gpu-x16' });
		expect(createRepo).toHaveBeenLastCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/demo', type: 'space' },
			hardware: 'future-gpu-x16',
		});
	});

	it('rejects hardware for non-Space repositories on create and duplicate', async () => {
		const tool = new CreateRepoTool('token');

		await expect(tool.create({ uri: 'hf://models/alice/model', hardware: 't4-small' })).rejects.toThrow(
			'hardware is only valid for Space repositories'
		);
		await expect(tool.create({ uri: 'hf://buckets/alice/bucket', hardware: 't4-small' })).rejects.toThrow(
			'hardware is only valid for Space repositories'
		);
		await expect(
			tool.create({
				uri: 'hf://datasets/alice/data-copy',
				source_uri: 'hf://datasets/source/data',
				hardware: 't4-small',
			})
		).rejects.toThrow('hardware is only valid for Space repositories');
		expect(createRepo).not.toHaveBeenCalled();
		expect(fetchWithProfile).not.toHaveBeenCalled();
	});

	it('sends visibility on create, bucket create, and duplicate', async () => {
		const tool = new CreateRepoTool('token');

		await tool.create({ uri: 'hf://spaces/alice/demo', visibility: 'protected' });
		expect(createRepo).toHaveBeenLastCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/demo', type: 'space' },
			visibility: 'protected',
		});

		await tool.create({ uri: 'hf://buckets/alice/bucket', visibility: 'public' });
		expect(createRepo).toHaveBeenLastCalledWith({
			accessToken: 'token',
			repo: { name: 'alice/bucket', type: 'bucket' },
			visibility: 'public',
		});

		vi.mocked(fetchWithProfile).mockResolvedValueOnce({
			response: jsonResponse({ url: 'https://huggingface.co/spaces/alice/demo-copy' }),
			finalUrl: new URL('https://huggingface.co/api/spaces/source/demo/duplicate'),
			redirectsFollowed: 0,
		});
		await tool.create({
			uri: 'hf://spaces/alice/demo-copy',
			source_uri: 'hf://spaces/source/demo',
			visibility: 'protected',
		});
		expect(vi.mocked(fetchWithProfile).mock.calls[0]?.[2]?.requestInit?.body).toBe(
			JSON.stringify({ repository: 'alice/demo-copy', visibility: 'protected' })
		);
	});

	it('omits visibility so the Hub applies the owner default', async () => {
		await new CreateRepoTool('token').create({ uri: 'hf://models/alice/m' });
		const call = vi.mocked(createRepo).mock.lastCall?.[0];
		expect(call).not.toHaveProperty('visibility');
		expect(call).not.toHaveProperty('private');
	});

	it('rejects conflicting or unsupported visibility before calling the Hub', async () => {
		const tool = new CreateRepoTool('token');

		await expect(tool.create({ uri: 'hf://models/alice/m', visibility: 'private', private: true })).rejects.toThrow(
			'Set either visibility or private, not both.'
		);
		await expect(tool.create({ uri: 'hf://models/alice/m', visibility: 'protected' })).rejects.toThrow(
			'visibility "protected" is only supported for Space repositories.'
		);
		await expect(
			tool.create({
				uri: 'hf://datasets/alice/data-copy',
				source_uri: 'hf://datasets/source/data',
				visibility: 'protected',
			})
		).rejects.toThrow('visibility "protected" is only supported for Space repositories.');
		expect(createRepo).not.toHaveBeenCalled();
		expect(fetchWithProfile).not.toHaveBeenCalled();
	});

	it('rejects invalid URI targets before calling the Hub', async () => {
		const tool = new CreateRepoTool('token');

		await expect(tool.create({ uri: 'alice/example-model' })).rejects.toThrow('URI must start with hf://');
		await expect(tool.create({ uri: 'hf://models/alice' })).rejects.toThrow(
			'uri must point to a repository, not a namespace'
		);
		await expect(tool.create({ uri: 'hf://models/alice/example-model/README.md' })).rejects.toThrow(
			'uri must point to a repository, not a file path'
		);
		await expect(tool.create({ uri: 'hf://models/alice/example-model@main' })).rejects.toThrow(
			'uri must point to a repository and must not include a revision'
		);
		await expect(tool.create({ uri: 'hf://datasets/alice/data', sdk: 'gradio' })).rejects.toThrow(
			'sdk is only valid for Space repositories'
		);
		expect(createRepo).not.toHaveBeenCalled();
		expect(fetchWithProfile).not.toHaveBeenCalled();
	});

	it('rejects invalid duplication requests before calling the Hub', async () => {
		const tool = new CreateRepoTool('token');

		await expect(
			tool.create({
				uri: 'hf://datasets/alice/gemma-copy',
				source_uri: 'hf://models/google/gemma-7b',
			})
		).rejects.toThrow('source_uri type (model) must match uri type (dataset)');
		await expect(
			tool.create({
				uri: 'hf://buckets/alice/bucket-copy',
				source_uri: 'hf://buckets/google/source-bucket',
			})
		).rejects.toThrow('Duplicating bucket repositories is not supported');
		await expect(
			tool.create({
				uri: 'hf://models/alice/model-copy',
				source_uri: 'hf://models/source/model',
				sdk: 'gradio',
			})
		).rejects.toThrow('sdk is only valid for Space repositories');
		expect(createRepo).not.toHaveBeenCalled();
		expect(fetchWithProfile).not.toHaveBeenCalled();
	});

	it('requires an auth token', async () => {
		await expect(
			new CreateRepoTool(undefined).create({
				uri: 'hf://models/alice/example-model',
			})
		).rejects.toThrow('Requires Authentication');
		expect(createRepo).not.toHaveBeenCalled();
		expect(fetchWithProfile).not.toHaveBeenCalled();
	});

	it('formats created and duplicated repository results', () => {
		expect(
			formatCreateRepoResult({
				action: 'created',
				uri: 'hf://models/alice/example-model',
				url: 'https://huggingface.co/alice/example-model',
				repo: 'alice/example-model',
				repo_type: 'model',
				id: '0123456789abcdef01234567',
			})
		).toBe(
			[
				'# create_repo created',
				'',
				'URI: `hf://models/alice/example-model`',
				'Repo: `alice/example-model`',
				'Type: `model`',
				'URL: https://huggingface.co/alice/example-model',
				'ID: `0123456789abcdef01234567`',
			].join('\n')
		);

		expect(
			formatCreateRepoResult({
				action: 'duplicated',
				uri: 'hf://models/alice/gemma-copy',
				url: 'https://huggingface.co/alice/gemma-copy',
				repo: 'alice/gemma-copy',
				repo_type: 'model',
				source_uri: 'hf://models/google/gemma-7b',
				source_repo: 'google/gemma-7b',
			})
		).toContain('Source: `hf://models/google/gemma-7b`');

		expect(
			formatCreateRepoResult({
				action: 'created',
				uri: 'hf://spaces/alice/demo',
				url: 'https://huggingface.co/spaces/alice/demo',
				repo: 'alice/demo',
				repo_type: 'space',
				hardware: { requested: 'zero-a10g', stage: 'BUILDING', confirmed: true },
			})
		).toContain(
			'Hardware requested: `zero-a10g`\nHardware current: none yet (Space is not running)\nStage: `BUILDING`'
		);

		expect(
			formatCreateRepoResult({
				action: 'created',
				uri: 'hf://spaces/alice/demo',
				url: 'https://huggingface.co/spaces/alice/demo',
				repo: 'alice/demo',
				repo_type: 'space',
				hardware: { requested: 't4-small', confirmed: false },
			})
		).toContain('Hardware requested: `t4-small` (not confirmed; the Space runtime could not be read)');
	});
});

function runtimeResponse(repoId: string, runtime: unknown) {
	return {
		response: jsonResponse(runtime),
		finalUrl: new URL(`https://huggingface.co/api/spaces/${repoId}/runtime`),
		redirectsFollowed: 0,
	};
}

function jsonResponse(value: unknown): Response {
	return new Response(JSON.stringify(value), {
		status: 200,
		statusText: 'OK',
		headers: { 'content-type': 'application/json' },
	});
}
