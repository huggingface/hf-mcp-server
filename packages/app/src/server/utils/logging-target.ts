export interface LoggingTarget {
	type: 'dataset' | 'bucket';
	name: string;
}

/** Choose one destination for every stream, including logs forwarded by cluster workers. */
export function getLoggingTarget(): LoggingTarget | undefined {
	const bucket = process.env.LOGGING_BUCKET_ID?.trim();
	if (bucket) return { type: 'bucket', name: bucket };

	const dataset = process.env.LOGGING_DATASET_ID?.trim();
	return dataset ? { type: 'dataset', name: dataset } : undefined;
}
