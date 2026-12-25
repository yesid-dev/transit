import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { LEGAL_EFFECTIVE_DATES, legalDocument, RENAMED_ON } from './legal.copy';

// Register a new fingerprint with the date when either translation changes.
const reviewed = {
	privacy: {
		date: RENAMED_ON,
		fingerprint: 'ff4c0afbed04471817b4ce3ddfcbdf4efd6880ad84ff78a821a5775af0e569df',
	},
	terms: {
		date: RENAMED_ON,
		fingerprint: '2105b0ff733595c7a8a8e25d3901bd3d9872f0d0324a98f452094a817653926d',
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
