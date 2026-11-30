import {
	ALL_BUILTIN_TOOL_IDS,
	TOOL_ID_GROUPS,
	HUB_REPO_DETAILS_TOOL_ID,
	HF_FS_TOOL_ID,
	HF_FS_WRITE_TOOL_ID,
	HF_JOBS_TOOL_ID,
	DYNAMIC_SPACE_TOOL_ID,
	CREATE_REPO_TOOL_ID,
} from '@llmindset/hf-mcp';
import type { AppSettings } from './settings.js';
import { GRADIO_IMAGE_FILTER_FLAG } from './behavior-flags.js';

export const BOUQUETS: Record<string, AppSettings> = {
	hf_api: {
		builtInTools: [...TOOL_ID_GROUPS.hf_api],
	},
	spaces: {
		builtInTools: [...TOOL_ID_GROUPS.spaces],
	},
	search: {
		builtInTools: [...TOOL_ID_GROUPS.search],
	},
	docs: {
		builtInTools: [...TOOL_ID_GROUPS.docs],
	},
	files: {
		builtInTools: [HF_FS_TOOL_ID],
	},
	skills: {
		builtInTools: [HUB_REPO_DETAILS_TOOL_ID, HF_FS_TOOL_ID, HF_JOBS_TOOL_ID],
	},
	research: {
		builtInTools: [HF_FS_WRITE_TOOL_ID, ...TOOL_ID_GROUPS.sandbox, CREATE_REPO_TOOL_ID, HUB_REPO_DETAILS_TOOL_ID],
	},
	intern: {
		builtInTools: [
			HF_FS_WRITE_TOOL_ID,
			...TOOL_ID_GROUPS.sandbox,
			CREATE_REPO_TOOL_ID,
			HUB_REPO_DETAILS_TOOL_ID,
			HF_JOBS_TOOL_ID,
		],
	},
	openai: {
		builtInTools: [
			HF_FS_TOOL_ID,
			HUB_REPO_DETAILS_TOOL_ID,
			CREATE_REPO_TOOL_ID,
			DYNAMIC_SPACE_TOOL_ID,
			HF_JOBS_TOOL_ID,
			...TOOL_ID_GROUPS.sandbox,
		],
	},
	all: {
		builtInTools: [...ALL_BUILTIN_TOOL_IDS],
	},
	hub_repo_details: {
		builtInTools: [HUB_REPO_DETAILS_TOOL_ID],
	},
	no_gradio_images: {
		builtInTools: [GRADIO_IMAGE_FILTER_FLAG],
	},
	jobs: {
		builtInTools: [HF_JOBS_TOOL_ID],
	},
	sandbox: {
		builtInTools: [...TOOL_ID_GROUPS.sandbox],
	},
	write: {
		builtInTools: [CREATE_REPO_TOOL_ID, HF_FS_WRITE_TOOL_ID],
	},
	dynamic_space: {
		builtInTools: [DYNAMIC_SPACE_TOOL_ID],
	},
	proxy: {
		builtInTools: [],
	},
};
