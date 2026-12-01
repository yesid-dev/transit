import { describe, expect, it } from 'vitest';
import {
	classifyFrameRoute,
	isDataIndependentRoute,
	isLegalRoute,
	isReadingRoute,
	isReportPrintPath,
	routeNeedsRecordSourceDate,
	routeNeedsSchedule,
	routeUsesLiveSnapshots,
} from './routes.ts';

describe('site route classification', () => {
	it('skips schedule loads on static, legal, methodology, search, download, trip, and status routes', () => {
		for (const suffix of [
			'/privacy',
			'/terms',
			'/accessibility',
			'/roadmap',
			'/metrics',
			'/metrics/archive',
			'/status',
			'/search',
			'/download',
			'/trip/[id]',
		]) {
			expect(routeNeedsSchedule(`/[[lang=locale]]${suffix}`)).toBe(false);
		}
		for (const suffix of [
			'',
			'/lines',
			'/lines/[id]',
			'/stops',
			'/stop/[id]',
			'/network',
			'/map',
		]) {
			expect(routeNeedsSchedule(`/[[lang=locale]]${suffix}`)).toBe(true);
		}
	});

	it('keeps STO record source dates on record-data routes including /status but skips static and methodology routes', () => {
		expect(routeNeedsRecordSourceDate('/[[lang=locale]]/status')).toBe(true);
		expect(routeNeedsRecordSourceDate('/[[lang=locale]]/network')).toBe(true);
		for (const suffix of [
			'/privacy',
			'/terms',
			'/accessibility',
			'/roadmap',
			'/metrics',
			'/metrics/archive',
		]) {
			expect(routeNeedsRecordSourceDate(`/[[lang=locale]]${suffix}`)).toBe(false);
		}
	});

	it('separates legal routes from the roadmap product page and classifies print/reading paths', () => {
		expect(isLegalRoute('/privacy')).toBe(true);
		expect(isLegalRoute('/terms')).toBe(true);
		expect(isLegalRoute('/accessibility')).toBe(true);
		expect(isLegalRoute('/roadmap')).toBe(false);
		expect(isDataIndependentRoute('/roadmap')).toBe(true);
		expect(isDataIndependentRoute('/download')).toBe(true);
		expect(isDataIndependentRoute('/network')).toBe(false);
		expect(isReadingRoute('/metrics')).toBe(true);
		expect(isReportPrintPath('/fr/network')).toBe(true);
		expect(isReportPrintPath('/lines')).toBe(false);
		expect(classifyFrameRoute('/fr/lines/24')).toMatchObject({
			path: '/lines/24',
			line: true,
			multiDayCutPath: true,
			usesFrameRecord: true,
		});
		expect(
			routeUsesLiveSnapshots(
				'/[[lang=locale]]/vehicles',
				new URL('https://transit.test/vehicles?frameMode=live'),
			),
		).toBe(true);
		expect(
			routeUsesLiveSnapshots('/[[lang=locale]]/vehicles', new URL('https://transit.test/vehicles')),
		).toBe(false);
	});
});
