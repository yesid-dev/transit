import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { LEGAL_EFFECTIVE_DATES, legalDocument, RENAMED_ON } from './legal.copy';

// Register a new fingerprint with the date when either translation changes.
const reviewed = {
	privacy: {
		date: RENAMED_ON,
		fingerprint: '2a6bc347f17cc986a34c40c8b59be3f920a7f0a08fdc009ae05cccb42c2409b4',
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
