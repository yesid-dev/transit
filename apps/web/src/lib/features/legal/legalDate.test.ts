import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { LEGAL_EFFECTIVE_DATES, legalDocument, RENAMED_ON } from './legal.copy';

// Register a new fingerprint with the date when either translation changes.
const reviewed = {
	privacy: {
		date: RENAMED_ON,
		fingerprint: '1958fca21b4c28975006229fdf182caf4c6451757efa9719e9df40f4dc112260',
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
