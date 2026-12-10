import type { SkillsMetricsFilters, SkillsMetricsResponse } from '../../shared/skills-metrics.js';

export const DEFAULT_SKILLS_FILTERS: SkillsMetricsFilters = {
	window: '1h',
	client: '',
	method: 'all',
	outcome: 'all',
	profile: 'all',
};

/** True when any filter differs from the defaults (used for the "Clear filters" chip). */
export function hasActiveSkillsFilters(filters: SkillsMetricsFilters): boolean {
	return (
		filters.window !== DEFAULT_SKILLS_FILTERS.window ||
		filters.client !== '' ||
		filters.method !== 'all' ||
		filters.outcome !== 'all' ||
		(filters.profile ?? 'all') !== 'all'
	);
}

export function skillsMetricsUrl(filters: SkillsMetricsFilters): string {
	const params = new URLSearchParams({
		window: filters.window,
		client: filters.client.slice(0, 128),
		method: filters.method,
		outcome: filters.outcome,
	});
	// Omitted means 'all', keeping the default URL (and SWR cache key) unchanged.
	if (filters.profile && filters.profile !== 'all') params.set('profile', filters.profile);
	return `/api/skills-metrics?${params.toString()}`;
}

export async function skillsMetricsFetcher(url: string): Promise<SkillsMetricsResponse> {
	const response = await fetch(url);
	if (!response.ok) throw new Error(`Failed to fetch Skills metrics: ${response.status}`);
	return (await response.json()) as SkillsMetricsResponse;
}
