import { describe, expect, it } from 'vitest';
import { memoizeJsonSchemaConversion } from './schema-cache.js';

describe('memoizeJsonSchemaConversion closed object schemas', () => {
	it('sets additionalProperties: false on converted input object schemas', () => {
		const fakeSchema = {
			'~standard': {
				jsonSchema: {
					input: () => ({
						type: 'object',
						properties: {
							query: { type: 'string' },
							nested: { type: 'object', properties: { limit: { type: 'number' } } },
						},
					}),
				},
			},
		};

		memoizeJsonSchemaConversion(fakeSchema);
		const result = fakeSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) as Record<string, any>;
		expect(result.additionalProperties).toBe(false);
		expect(result.properties.nested.additionalProperties).toBe(false);
	});
});
