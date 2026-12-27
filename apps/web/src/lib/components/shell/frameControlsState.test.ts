import { describe, expect, it } from 'vitest';
import {
	frameControlsState,
	framePeriodSummary,
	recordStartNotice,
	recordEndNotice,
} from './frameControlsState.ts';

const today = '2026-11-22';
const clock = (recordThrough: string | null = null) => ({ today, recordThrough });
const state = (href: string) => frameControlsState(new URL(href, 'https://transit.test'), clock());

describe('frame control state', () => {
	it('keeps the controls rail off an error page at any path', () => {
		const url = new URL('/fr/vehicles?frameMode=live', 'https://transit.test');
		expect(frameControlsState(url, clock(), true)).toMatchObject({
			showRail: false,
			showViewHint: false,
		});
		expect(frameControlsState(url, clock())).toMatchObject({ showRail: true });
	});

	it('defaults a carried Record view on the map to stops and respects an explicit map layer', () => {
		expect(state('/map?frameMode=record&recordFrom=2026-11-17&recordTo=2026-11-21')).toMatchObject({
			mode: 'record',
			period: { from: '2026-11-17', to: '2026-11-21' },
		});
		expect(state('/map?frameMode=live&mapLayer=stops').mode).toBe('record');
		expect(state('/map?frameMode=record&mapLayer=live').mode).toBe('live');
		expect(state('/map?recordFrom=2026-11-17&recordTo=2026-11-21').mode).toBe('live');
	});

	it.each(['/', '/lines', '/lines/51', '/network', '/status', '/map', '/receipt'])(
		'keeps Yesterday selected and names the built day on %s',
		(path) => {
			const url = new URL(
				path + '?frameMode=record&period=yesterday&recordFrom=2026-11-26&recordTo=2026-11-26',
				'https://transit.test',
			);
			const late = { today: '2026-11-27', recordThrough: '2026-11-25' };
			const frame = frameControlsState(url, late);
			expect(frame.period).toEqual({ preset: 'yesterday', from: '2026-11-25', to: '2026-11-25' });
			expect(recordEndNotice(frame.afterRecord, 'en')).toBe(
				'26 November is not in the record yet. Showing 25 November.',
			);
			expect(recordEndNotice(frame.afterRecord, 'fr')).toBe(
				'Le 26 novembre ne figure pas encore au bilan. Affichage du 25 novembre.',
			);
			expect(
				frameControlsState(url, { ...late, recordThrough: '2026-11-26' }).afterRecord,
			).toBeNull();
		},
	);

	it.each(['/download?frameMode=record', '/?frameMode=live'])(
		'keeps the requested Yesterday dates at %s',
		(path) => {
			const url = new URL(
				path + '&period=yesterday&recordFrom=2026-11-21&recordTo=2026-11-21',
				'https://transit.test',
			);
			expect(frameControlsState(url, clock('2026-11-20'))).toMatchObject({
				afterRecord: null,
				period: { preset: 'yesterday', from: '2026-11-21', to: '2026-11-21' },
			});
		},
	);

	it('describes pinned dates and their inclusive duration in either language', () => {
		const { period } = state('/?period=7-days&recordFrom=2026-11-01&recordTo=2026-11-07');
		expect(framePeriodSummary(period, 'en')).toEqual({
			dates: '1 to 7 Nov 2026',
			duration: '7 days',
		});
		expect(framePeriodSummary(period, 'fr')).toEqual({
			dates: 'du 1er au 7 nov. 2026',
			duration: '7 jours',
		});
		expect(framePeriodSummary({ from: today, to: today, preset: null }, 'fr')?.duration).toBe(
			'1 jour',
		);
	});
	it.each([
		['en', 'The record starts 13 October 2026. Showing the last 7 complete days.'],
		['fr', 'Le bilan commence le 13 octobre 2026. Affichage des 7 derniers jours complets.'],
	] as const)('says once in %s when a link asks for dates before the record', (locale, text) => {
		const before = state('/lines/24?recordFrom=2026-09-01&recordTo=2026-09-07');
		expect(before.period).toMatchObject({ preset: '7-days', from: '2026-11-15', to: '2026-11-21' });
		expect(recordStartNotice(before.beforeRecord, locale)).toBe(text);
	});

	it.each([
		['en', 'The record starts 10 November 2026. Showing 10 to 20 Nov 2026.'],
		['fr', 'Le bilan commence le 10 novembre 2026. Dates affichées\u00a0: du 10 au 20 nov. 2026.'],
	] as const)('names in %s the days it shows when a link starts too early', (locale, text) => {
		const url = new URL(
			'/lines/24?recordFrom=2026-11-02&recordTo=2026-11-20',
			'https://transit.test',
		);
		const early = frameControlsState(url, { ...clock(), recordStart: '2026-11-10' });
		expect(early.period).toEqual({ from: '2026-11-10', to: '2026-11-20', preset: null });
		expect(recordStartNotice(early.beforeRecord, locale)).toBe(text);
	});

	it('names the city’s own first day and stays quiet otherwise', () => {
		const url = new URL('/stops?recordFrom=2026-10-20&recordTo=2026-10-26', 'https://transit.test');
		const city = frameControlsState(url, { ...clock(), recordStart: '2026-11-01' });
		expect(recordStartNotice(city.beforeRecord, 'en')).toMatch(
			/^The record starts 1 November 2026\./,
		);
		for (const href of [
			'/lines/24?recordFrom=2026-11-01&recordTo=2026-11-07',
			'/lines/24?recordFrom=2026-11-07&recordTo=2026-11-01',
			'/roadmap?recordFrom=2026-09-01&recordTo=2026-09-07',
			'/lines/24?frameMode=live&tab=detail&recordFrom=2026-09-01&recordTo=2026-09-07',
		])
			expect(state(href).beforeRecord).toBeNull();
	});

	it.each([
		['en', '26 November is not in the record yet. Showing 18 to 24 November.'],
		['fr', 'Le 26 novembre ne figure pas encore au bilan. Affichage du 18 au 24 novembre.'],
	] as const)(
		'names the requested and displayed dates in %s when a link is ahead of the record',
		(locale, text) => {
			const url = new URL('https://transit.test/receipt?recordFrom=2026-11-26&recordTo=2026-11-26');
			const lateClock = { today: '2026-11-26', recordThrough: '2026-11-24' };
			const frame = frameControlsState(url, lateClock);
			expect(frame.period).toMatchObject({ from: '2026-11-18', to: '2026-11-24' });
			expect(recordEndNotice(frame.afterRecord, locale)).toBe(text);
			url.search = '?period=yesterday&recordFrom=2026-11-25&recordTo=2026-11-25';
			const daily = frameControlsState(url, lateClock);
			expect(daily.period).toEqual({ preset: 'yesterday', from: '2026-11-24', to: '2026-11-24' });
			expect(recordEndNotice(daily.afterRecord, locale)).toBe(
				locale === 'en'
					? '25 November is not in the record yet. Showing 24 November.'
					: 'Le 25 novembre ne figure pas encore au bilan. Affichage du 24 novembre.',
			);
			url.pathname = '/roadmap';
			expect(frameControlsState(url, lateClock).afterRecord).toBeNull();
		},
	);

	it('resolves canonical, legacy, and custom hour cuts on the Record map', () => {
		expect(
			state('/map?frameMode=record&mapLayer=stops&day_type=weekday&time_band=morning'),
		).toMatchObject({
			showDayCut: true,
			showHourCut: true,
			day_type: 'weekday',
			time_band: 'morning',
			customHours: undefined,
		});
		expect(
			state('/map?frameMode=record&mapLayer=stops&dayType=weekend&timeOfDay=22-6'),
		).toMatchObject({
			day_type: 'weekend',
			time_band: undefined,
			customHours: [22, 6],
		});
		expect(
			state('/map?frameMode=record&mapLayer=stops&dayType=saturday&timeOfDay=evening'),
		).toMatchObject({
			day_type: undefined,
			legacyMapDayType: 'saturday',
			time_band: 'evening',
			customHours: undefined,
		});
	});

	it('hides the Mode slicer on single-mode cities or error pages and resolves route_type', () => {
		const multi = [3, 1];
		const single = [3];
		const withModes = (href: string, routeTypes: readonly number[]) =>
			frameControlsState(new URL(href, 'https://transit.test'), clock(), false, routeTypes);

		expect(withModes('/lines', []).showModeCut).toBe(false);
		expect(withModes('/lines', single).showModeCut).toBe(false);
		expect(withModes('/lines', multi).showModeCut).toBe(true);
		expect(
			frameControlsState(new URL('/lines', 'https://transit.test'), clock(), true, multi)
				.showModeCut,
		).toBe(false);

		// Resolves canonical route_type when valid for the city and drops unsupported or single-mode values.
		expect(withModes('/lines?route_type=1', multi).route_type).toBe(1);
		expect(withModes('/lines?route_type=1', single).route_type).toBeUndefined();
		expect(withModes('/lines?route_type=4', multi).route_type).toBeUndefined();
		expect(withModes('/map?frameMode=record&mapLayer=stops&vehicleType=3', multi).route_type).toBe(
			3,
		);
		expect(
			withModes('/map?frameMode=record&mapLayer=stops&route_type=1&vehicleType=3', multi)
				.route_type,
		).toBe(1);
	});
});
