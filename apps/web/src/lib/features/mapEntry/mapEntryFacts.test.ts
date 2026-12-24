import { describe, expect, it } from 'vitest';
import { recordStops } from '../map/recordMap.ts';
import { MAP_RECORD_STATE, type MapRecordAnswer } from '../map/recordMapAnswer.ts';
import { createMapRecordPresentation, findLeaderMark } from '../map/mapRecordPresentation.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { RecordMeasure } from '#lib/server/engine.ts';
import {
	lateArrivalsFact,
	lateVehiclesFact,
	nextVehicleFact,
	type MapEntryFact,
} from './mapEntryFacts.ts';

const reading = (counts: { reporting?: number; late?: number; unknown?: number } = {}) => ({
	vehicles_in_service: counts.reporting ?? 100,
	status_dist: { early: 1, on_time: 50, late: counts.late ?? 14, unknown: counts.unknown ?? 35 },
});
const said = (fact: MapEntryFact | null) =>
	fact &&
	[fact.lead, fact.number, fact.words]
		.filter(Boolean)
		.join(' ')
		.replace(/\s/gu, ' ')
		.replace(' ,', ',');

describe('lateVehiclesFact', () => {
	it.each([
		['en', 14, '14 vehicles late now'],
		['en', 1, '1 vehicle late now'],
		['en', 0, 'No vehicle late now'],
		['en', 1234, '1,234 vehicles late now'],
		['fr', 14, '14 véhicules en retard'],
		['fr', 1, '1 véhicule en retard'],
		['fr', 0, 'Aucun véhicule en retard'],
		['fr', 1234, '1 234 véhicules en retard'],
	] as const)('counts the late vehicles (%s, %i)', (locale, late, words) => {
		const network = reading({ reporting: 2000, late });
		expect(said(lateVehiclesFact(network, { locale, unavailable: false }))).toBe(words);
	});

	it.each([
		['no reading has arrived', null, false],
		['the city has no positions for the vehicle type', reading(), true],
		['no vehicle is reporting', reading({ reporting: 0, late: 0, unknown: 0 }), false],
		['every delay is unknown', reading({ reporting: 35, late: 0, unknown: 35 }), false],
	] as const)('says nothing when %s', (_, network, unavailable) => {
		expect(lateVehiclesFact(network, { locale: 'en', unavailable })).toBeNull();
	});

	it('speaks as soon as one delay is known', () => {
		const network = reading({ reporting: 36, late: 0, unknown: 35 });
		expect(said(lateVehiclesFact(network, { locale: 'en', unavailable: false }))).toBe(
			'No vehicle late now',
		);
	});
});

/** The map's own answer for a stop, from the Engine's counts: thousandths, a half to the even side. */
const mapAnswer = (rows: { stop: string; late: number; classified: number }[]) =>
	({
		measure: 'late',
		stop: rows.map(({ stop }) => stop),
		value: rows.map(({ late, classified }) => {
			const scaled = (late / classified) * 1000;
			return scaled % 1 === 0.5 ? 2 * Math.round(scaled / 2) : Math.round(scaled);
		}),
		sample: rows.map(({ classified }) => classified),
		state: rows.map(() => MAP_RECORD_STATE.measured),
		evidence: { days_not_measured: [] },
	}) as unknown as MapRecordAnswer;
const mapStops = (...ids: string[]) =>
	ids.map((id, index) => ({ id, name: `Stop ${id}`, lat: 45.5, lon: -73.6 + index / 100 }));

/** What the Record map says first for these stops: its leader, and the figure beside it. */
function mapLeader(answer: MapRecordAnswer, stops: ReturnType<typeof mapStops>, locale: Locale) {
	const marks = recordStops(stops, answer, () => false).sort(
		(a, b) => (b.value ?? -1) - (a.value ?? -1),
	);
	const leader = findLeaderMark(marks);
	const presentation = createMapRecordPresentation({
		layer: 'stops',
		line: '',
		city: 'fixture_city',
		period: null,
		url: new URL('https://transit.test/map'),
		locale,
		display: { lineName: (id) => ({ label: id }), directionLabel: () => '' },
	});
	return { stop: leader?.stop, figure: presentation.answer(leader).headline };
}

describe('lateArrivalsFact', () => {
	const punctuality = (late: number, classified: number, evidence = {}, state = 'measured') =>
		({
			form: 'measure',
			state,
			value: { late: late / classified },
			evidence: { counts: { late, classified }, ...evidence },
		}) as unknown as RecordMeasure;

	it.each([
		['en', '58.7% of arrivals here were late'],
		['fr', '58,7 % des passages ici étaient en retard'],
	] as const)('says the stop’s late share (%s)', (locale, words) => {
		expect(said(lateArrivalsFact(punctuality(587, 1000), locale))).toBe(words);
	});

	it.each([
		[587, 1000],
		[1, 16],
		[3, 16],
		[1, 3000],
		[0, 40],
		[40, 40],
		[1234, 9876],
	])('gives the figure the map gives (%i of %i)', (late, classified) => {
		for (const locale of ['en', 'fr'] as const) {
			const answer = mapAnswer([{ stop: 'S1', late, classified }]);
			expect(lateArrivalsFact(punctuality(late, classified), locale)?.number).toBe(
				mapLeader(answer, mapStops('S1'), locale).figure,
			);
		}
	});

	it('says nothing unless the share is measured with every day counted', () => {
		expect(lateArrivalsFact(null, 'en')).toBeNull();
		expect(lateArrivalsFact(punctuality(5, 10, {}, 'too_few_to_judge'), 'en')).toBeNull();
		const excluded = { days_excluded_low_coverage: ['2026-11-13'] };
		expect(lateArrivalsFact(punctuality(587, 1000, excluded), 'en')).toBeNull();
		const none = { days_excluded_low_coverage: [] };
		expect(lateArrivalsFact(punctuality(587, 1000, none), 'en')).not.toBeNull();
	});
});

describe('nextVehicleFact', () => {
	const now = Date.parse('2026-11-25T13:12:00Z');
	const next = (line: string | null, seconds: number) => ({
		line,
		predictedAt: now + seconds * 1000,
	});
	const lineNumber = (id: string) => id.replace('route-', '');

	it.each([
		['en', 541, 'Next: line 69 in 10 min'],
		['en', 0, 'Next: line 69 now'],
		['fr', 541, 'Prochain véhicule : ligne 69 dans 10 min'],
		['fr', 0, 'Prochain véhicule : ligne 69 maintenant'],
	] as const)('counts whole minutes as the page does (%s, %i s)', (locale, seconds, words) => {
		expect(said(nextVehicleFact(next('route-69', seconds), { now, locale, lineNumber }))).toBe(
			words,
		);
	});

	it('says nothing without a prediction or without its line', () => {
		expect(nextVehicleFact(undefined, { now, locale: 'en', lineNumber })).toBeNull();
		expect(nextVehicleFact(next(null, 541), { now, locale: 'en', lineNumber })).toBeNull();
	});
});
