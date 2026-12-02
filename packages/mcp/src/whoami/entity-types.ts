export const RAW_FINE_GRAINED_ENTITY_TYPES = [
	'model',
	'dataset',
	'space',
	'bucket',
	'container',
	'kernel',
	'collection',
	'org',
	'user',
	'resource-group',
	'oauth-app',
] as const;

export type RawFineGrainedEntityType = (typeof RAW_FINE_GRAINED_ENTITY_TYPES)[number];

export const NORMALIZED_FINE_GRAINED_ENTITY_TYPES = [
	'model',
	'dataset',
	'space',
	'bucket',
	'container',
	'kernel',
	'collection',
	'org',
	'user',
	'resource_group',
	'oauth_app',
] as const;

export const APP_ENTITY_TYPES = ['model', 'dataset', 'space', 'bucket', 'container', 'kernel', 'org'] as const;

export type AppEntityType = (typeof APP_ENTITY_TYPES)[number];
