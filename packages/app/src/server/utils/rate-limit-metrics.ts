import type { HttpResponseCounts, RateLimitMetrics } from '../../shared/transport-metrics.js';
import { forward } from '../cluster/ipc.js';
import { observeFetchResponses } from './http-response-observer.js';

function empty(): HttpResponseCounts {
	return { responses: 0, http429: 0, http503: 0, last429At: null };
}

const counts: RateLimitMetrics = {
	mcp: empty(),
	whoami: empty(),
	hubApi: empty(),
	datasetViewer: empty(),
	other: empty(),
	logHubApi: empty(),
	logOther: empty(),
};

// Same bounded, batched worker -> supervisor path as other transport metrics.
export const recordHttpResponse = forward('metrics.httpResponse', (source: keyof RateLimitMetrics, status: number) => {
	const row = counts[source];
	row.responses++;
	if (status === 429) {
		row.http429++;
		row.last429At = new Date().toISOString();
	}
	if (status === 503) row.http503++;
});

export function observeUpstreamResponses(): () => void {
	return observeFetchResponses(recordHttpResponse);
}

export function getRateLimitMetrics(): RateLimitMetrics {
	return structuredClone(counts);
}
