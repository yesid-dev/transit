import { describe, expect, it } from 'vitest';
import { recordCitation } from '#lib/site/presenter.ts';
import { pinnedRecordUrl } from './recordScreen.ts';

describe('pinnedRecordUrl', () => {
	it('pins provider and strips preset to exact recordFrom/recordTo dates', () => {
		const url = pinnedRecordUrl('https://transit.test/lines/24?preset=7d&dir=0#delay', {
			city: 'stm',
			period: { from: '2026-11-01', to: '2026-11-07', preset: '7-days' },
			clearHash: true,
		});
		expect(url.searchParams.get('provider')).toBe('stm');
		expect(url.searchParams.get('frameMode')).toBe('record');
		expect(url.searchParams.get('recordFrom')).toBe('2026-11-01');
		expect(url.searchParams.get('recordTo')).toBe('2026-11-07');
		expect(url.searchParams.get('dir')).toBe('0');
		expect(url.hash).toBe('');
	});

	it('supports pathnameOnly, deleteParams, and setParams', () => {
		const url = pinnedRecordUrl('https://transit.test/receipt?date=2026-11-05&extra=1', {
			city: 'octranspo',
			period: { from: '2026-11-05', to: '2026-11-05' },
			deleteParams: ['date'],
			setParams: { day: '2026-11-05' },
		});
		expect(url.searchParams.has('date')).toBe(false);
		expect(url.searchParams.get('day')).toBe('2026-11-05');
		expect(url.searchParams.get('extra')).toBe('1');

		const clean = pinnedRecordUrl('https://transit.test/status?foo=bar', {
			pathnameOnly: true,
			city: 'stm',
			period: { from: '2026-11-01', to: '2026-11-07' },
		});
		expect(clean.searchParams.has('foo')).toBe(false);
		expect(clean.searchParams.get('provider')).toBe('stm');
	});
});

describe('recordCitation', () => {
	it('formats section citations with the shared Transit · prefix', () => {
		expect(
			recordCitation({
				subject: 'Lines',
				section: 'On-time performance',
				period: { from: '2026-11-01', to: '2026-11-07' },
				details: ['Days measured (7).'],
				href: 'https://transit.test/lines',
				locale: 'en',
			}),
		).toBe(
			'transitstats.ca · Lines. On-time performance. 1 to 7 Nov 2026. Days measured (7). https://transit.test/lines',
		);
	});
});
