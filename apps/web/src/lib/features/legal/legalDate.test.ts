import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { LEGAL_EFFECTIVE_DATES, legalDocument, RENAMED_ON } from './legal.copy';

// Register a new fingerprint with the date when either translation changes.
const reviewed = {
	privacy: {
		date: RENAMED_ON,
		fingerprint: 'f3c03fb8a9384b6d77bb7fc75d3fa8c7dd249c56b5a99aa0c363dfa9dd2243ec',
	},
	terms: {
		date: RENAMED_ON,
		fingerprint: 'b55d29fc0a00890edee188ecfd6aa56e342997109e0bd27921c3aec88f28bb3b',
	},
} as const;

it.each(['privacy', 'terms'] as const)('%s copy matches its last reviewed date', (kind) => {
	const copy = (['en', 'fr'] as const).map((locale) => {
		const { effectiveDate: _date, ...document } = legalDocument(locale, kind);
		return document;
	});
	const fingerprint = createHash('sha256').update(JSON.stringify(copy)).digest('hex');
	expect({ date: LEGAL_EFFECTIVE_DATES[kind], fingerprint }).toEqual(reviewed[kind]);
});
