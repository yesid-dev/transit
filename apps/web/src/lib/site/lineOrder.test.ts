import { describe, expect, it } from 'vitest';
import { compareLineLabels, uniqueLineLabels } from './lineOrder.ts';

describe('natural line order', () => {
	it.each(['en', 'fr'] as const)('orders numeric labels like numbers in %s', (locale) => {
		expect(['1', '11', '13', '15', '6', '2', '10'].toSorted(compareLineLabels(locale))).toEqual([
			'1',
			'2',
			'6',
			'10',
			'11',
			'13',
			'15',
		]);
	});

	it.each(['en', 'fr'] as const)('orders alphabetic labels in locale order in %s', (locale) => {
		expect(['Orange', 'Green', 'Blue', 'Yellow'].toSorted(compareLineLabels(locale))).toEqual([
			'Blue',
			'Green',
			'Orange',
			'Yellow',
		]);
	});

	it.each(['en', 'fr'] as const)('orders mixed numeric and letter labels in %s', (locale) => {
		expect(
			['105', '51B', '51A', '51', '2A', '10A', 'A2', 'A10'].toSorted(compareLineLabels(locale)),
		).toEqual(['2A', '10A', '51', '51A', '51B', '105', 'A2', 'A10']);
	});

	it.each(['en', 'fr'] as const)('returns zero for equal labels in %s', (locale) => {
		const compare = compareLineLabels(locale);
		expect(compare('51', '51')).toBe(0);
		expect(compare('51A', '51a')).toBe(0);
		expect(compare('Green', 'Green')).toBe(0);
		expect(compare('', '')).toBe(0);
	});

	it.each(['en', 'fr'] as const)(
		'deduplicates and orders stop line labels without mutating the input in %s',
		(locale) => {
			const input = ['105', '51A', '51', '51', '6', '1', '11'];
			const snapshot = [...input];
			expect(uniqueLineLabels(input, locale)).toEqual(['1', '6', '11', '51', '51A', '105']);
			expect(input).toEqual(snapshot);
		},
	);
});
