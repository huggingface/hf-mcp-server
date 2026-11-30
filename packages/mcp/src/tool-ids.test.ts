import { describe, expect, it } from 'vitest';
import {
	ALL_BUILTIN_TOOL_IDS,
	CREATE_REPO_TOOL_ID,
	DYNAMIC_SPACE_TOOL_ID,
	HF_FS_TOOL_ID,
	HF_JOBS_TOOL_ID,
	HF_SANDBOX_EXEC_TOOL_ID,
	HF_SANDBOX_FS_TOOL_ID,
	HF_SANDBOX_TOOL_ID,
	HUB_REPO_DETAILS_TOOL_ID,
	REPO_SEARCH_TOOL_ID,
} from './tool-ids.js';
import { HF_FS_WRITE_TOOL_ID } from './hf-fs-write.js';

describe('built-in tool IDs', () => {
	it('uses the canonical create_repo tool ID', () => {
		expect(CREATE_REPO_TOOL_ID).toBe('create_repo');
	});

	it('contains the supported core tool surface including graduated sandbox tools', () => {
		expect(ALL_BUILTIN_TOOL_IDS).toEqual(
			expect.arrayContaining([
				CREATE_REPO_TOOL_ID,
				HUB_REPO_DETAILS_TOOL_ID,
				HF_FS_TOOL_ID,
				HF_FS_WRITE_TOOL_ID,
				HF_JOBS_TOOL_ID,
				HF_SANDBOX_TOOL_ID,
				HF_SANDBOX_EXEC_TOOL_ID,
				HF_SANDBOX_FS_TOOL_ID,
				DYNAMIC_SPACE_TOOL_ID,
			])
		);
		expect(ALL_BUILTIN_TOOL_IDS).not.toContain(REPO_SEARCH_TOOL_ID);
	});

	it('does not contain retired or deprecated tool IDs', () => {
		for (const retiredToolId of [
			REPO_SEARCH_TOOL_ID,
			'model_search',
			'dataset_search',
			'model_details',
			'dataset_details',
			'paper_search',
			'hf_doc_search',
			'hf_doc_fetch',
			'space_search',
			'duplicate_space',
			'space_info',
			'space_files',
			'use_space',
		]) {
			expect(ALL_BUILTIN_TOOL_IDS).not.toContain(retiredToolId);
		}
	});
});
