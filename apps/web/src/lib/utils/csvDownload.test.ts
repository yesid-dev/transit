import { describe, expect, it } from 'vitest';
import { csvCell, csvDataHref } from './csvDownload';

describe('csvCell', () => {
	it('keeps finite numbers numeric and blanks missing or non-finite values', () => {
		expect([0, -0, -1.25, null, undefined, NaN, Infinity].map(csvCell)).toEqual([
			'0',
			'0',
			'-1.25',
			'',
			'',
			'',
			'',
		]);
	});

	it('quotes strings and neutralizes spreadsheet formula prefixes', () => {
		expect(csvCell('Station, "Central"\nPlatform')).toBe('"Station, ""Central""\nPlatform"');
		for (const marker of ['=', '+', '-', '@']) {
			expect(csvCell('\u200b\u0000 \t' + marker + 'SUM(A1)')).toBe(
				'"\'\u200b\u0000 \t' + marker + 'SUM(A1)"',
			);
		}
		expect(csvCell('-2')).toBe('"\'-2"');
	});
});

describe('csvDataHref', () => {
	it('prepends UTF-8 BOM once and URL-encodes the CSV payload', () => {
		expect(csvDataHref('a,b\r\n1,2')).toBe(
			'data:text/csv;charset=utf-8,' + encodeURIComponent('\ufeffa,b\r\n1,2'),
		);
		expect(csvDataHref('\ufeffa,b')).toBe(
			'data:text/csv;charset=utf-8,' + encodeURIComponent('\ufeffa,b'),
		);
	});
});
