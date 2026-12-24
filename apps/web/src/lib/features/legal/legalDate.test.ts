import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { LEGAL_EFFECTIVE_DATES, legalDocument } from './legal.copy';

// Register a new fingerprint with the date when either translation changes.
const reviewed = {
	privacy: {
		date: '2026-12-24',
		fingerprint: '4fff0a06e09b72cf7339d34afea1fdcc1caa184c41d42712c317281f1ba66866',
	},
	terms: {
		date: '2026-12-05',
		fingerprint: 'd7e9f607a1e4ef5c4d9f1e0fd7046b9538e5ad2c9e9544669cc0855608622b3c',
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
