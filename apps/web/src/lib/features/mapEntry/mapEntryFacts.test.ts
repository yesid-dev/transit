import { describe, expect, it } from 'vitest';
import { recordStops } from '../map/recordMap.ts';
import { MAP_RECORD_STATE, type MapRecordAnswer } from '../map/recordMapAnswer.ts';
import { compareRecordMarks, findLeaderMark, valueText } from '../map/mapRecordPresentation.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { RecordMeasure, RecordSeries } from '#lib/server/engine.ts';
import {
	furthestBehindFact,
	lateArrivalsFact,
	lateVehiclesFact,
	latestStop,
	latestStopFact,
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
		expect(said(lateVehiclesFact(network, locale))).toBe(words);
	});

	it.each([
		['no reading has arrived', null],
		['no vehicle is reporting', reading({ reporting: 0, late: 0, unknown: 0 })],
		['every delay is unknown', reading({ reporting: 35, late: 0, unknown: 35 })],
	] as const)('says nothing when %s', (_, network) => {
		expect(lateVehiclesFact(network, 'en')).toBeNull();
	});

	it('speaks as soon as one delay is known', () => {
		const network = reading({ reporting: 36, late: 0, unknown: 35 });
		expect(said(lateVehiclesFact(network, 'en'))).toBe('No vehicle late now');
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
	const marks = recordStops(stops, answer, () => false).sort((a, b) =>
		compareRecordMarks(a, b, false),
	);
	const leader = findLeaderMark(marks);
	return { stop: leader?.stop, figure: valueText(leader?.value ?? 0, 'stops', locale) };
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

	it('says what the share counts, in both languages', () => {
		const share = punctuality(587, 1000);
		expect(said(lateArrivalsFact(share, 'en'))).toBe('58.7% of arrivals here were late');
		expect(said(lateArrivalsFact(share, 'fr'))).toBe('58,7 % des passages ici étaient en retard');
	});

	it('keeps the figure when a low-coverage day is left out', () => {
		const excluded = { days_excluded_low_coverage: ['2026-11-13'] };
		expect(said(lateArrivalsFact(punctuality(587, 1000, excluded), 'en'))).toBe(
			'58.7% of arrivals here were late',
		);
		const none = { days_excluded_low_coverage: [] };
		expect(said(lateArrivalsFact(punctuality(587, 1000, none), 'en'))).toBe(
			'58.7% of arrivals here were late',
		);
	});

	it('says nothing unless the share is measured', () => {
		expect(lateArrivalsFact(null, 'en')).toBeNull();
		expect(lateArrivalsFact(punctuality(5, 10, {}, 'too_few_to_judge'), 'en')).toBeNull();
		const excluded = { days_excluded_low_coverage: ['2026-11-13'] };
		expect(lateArrivalsFact(punctuality(5, 10, excluded, 'not_measured'), 'en')).toBeNull();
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

describe('latestStop', () => {
	type Cell = { stop: string; direction: number; late: number; classified: number };
	const byStop = (cells: Cell[], evidence = {}, scheduled = 1) =>
		({
			form: 'series',
			info: [{ minimum_sample: 30, minimum_coverage: 0.25 }],
			evidence,
			cells: cells.map(({ stop, direction, late, classified }) => ({
				key: { direction, stop_sequence: 1, stop },
				// The Engine judges each way alone; the map judges the stop, so this state isn't read.
				state: classified < 30 ? 'too_few_to_judge' : 'measured',
				value: {},
				evidence: { counts: { late, classified, scheduled: classified * scheduled } },
			})),
		}) as unknown as RecordSeries;
	const cells = [
		{ stop: 'A', direction: 0, late: 30, classified: 300 },
		// Pooled, 45 of 220; each way alone reads lower or higher.
		{ stop: 'B', direction: 0, late: 5, classified: 20 },
		{ stop: 'B', direction: 1, late: 40, classified: 200 },
		{ stop: 'C', direction: 0, late: 20, classified: 29 },
	];
	const gone = { stop: 'gone', direction: 0, late: 90, classified: 100 };

	it('is the stop the Record map leads with, at the same figure', () => {
		const stops = mapStops('C', 'A', 'B');
		const answer = mapAnswer([
			{ stop: 'A', late: 30, classified: 300 },
			{ stop: 'B', late: 45, classified: 220 },
		]);
		const latest = latestStop(byStop(cells), stops);
		for (const locale of ['en', 'fr'] as const) {
			const leader = mapLeader(answer, stops, locale);
			expect(leader.stop).toBe('B');
			expect(latest?.stop.id).toBe(leader.stop);
			expect(latestStopFact(latest, locale)?.number).toBe(leader.figure);
		}
		expect(said(latestStopFact(latest, 'en'))).toBe('Most late arrivals: 20.5% at Stop B');
		expect(said(latestStopFact(latest, 'fr'))).toBe('Le plus de retards : 20,5 % à Stop B');
	});

	it('names nobody when the map may lead with a stop the line no longer serves', () => {
		const stops = mapStops('C', 'A', 'B');
		const city = [...stops, ...mapStops('gone')];
		const answer = mapAnswer([
			{ stop: 'B', late: 45, classified: 220 },
			{ stop: 'gone', late: 90, classified: 100 },
		]);
		expect(mapLeader(answer, city, 'en').stop).toBe('gone');
		expect(latestStop(byStop([...cells, gone]), stops)).toBeNull();
		// A tie with it is no surer; below the leader it changes nothing.
		const level = { ...gone, late: 2050, classified: 10_000 };
		expect(latestStop(byStop([...cells, level]), stops)).toBeNull();
		expect(latestStop(byStop([...cells, { ...gone, late: 1 }]), stops)?.stop.id).toBe('B');
	});

	it('settles a tie as the map does, by the timetable’s order', () => {
		const tied = [
			{ stop: 'A', direction: 0, late: 40, classified: 200 },
			{ stop: 'B', direction: 0, late: 2001, classified: 10_000 },
		];
		for (const stops of [mapStops('A', 'B'), mapStops('B', 'A')])
			expect(latestStop(byStop(tied), stops)?.stop.id).toBe(
				mapLeader(mapAnswer(tied), stops, 'en').stop,
			);
	});

	it('keeps the figure when a low-coverage day is left out', () => {
		const stops = mapStops('A', 'B', 'C');
		const excluded = { days_excluded_low_coverage: ['2026-11-13'] };
		const latest = latestStop(byStop(cells, excluded), stops);
		expect(latest?.stop.id).toBe('B');
		expect(latest?.late).toBe(205);
		expect(said(latestStopFact(latest, 'en'))).toBe('Most late arrivals: 20.5% at Stop B');
	});

	it('is nobody without a late arrival or enough of them', () => {
		const stops = mapStops('A', 'B', 'C');
		expect(latestStop(null, stops)).toBeNull();
		expect(latestStopFact(null, 'en')).toBeNull();
		expect(latestStop(byStop([{ ...cells[0]!, late: 0 }]), stops)).toBeNull();
		expect(latestStop(byStop([cells[3]!]), stops)).toBeNull();
		expect(latestStop(byStop(cells, {}, 5), stops)).toBeNull();
	});
});

describe('furthestBehindFact', () => {
	const row = (status: 'late' | 'on_time' | 'unknown', delay: number | null, stop?: string) => ({
		status,
		delay,
		...(stop ? { nextStop: { name: stop } } : {}),
	});

	it('names the latest vehicle’s delay and next stop, only when one is late', () => {
		const rows = [row('on_time', 290, 'A'), row('late', 330, 'B'), row('late', 508, 'C')];
		expect(said(furthestBehindFact(rows, 'en'))).toBe('Furthest behind: 8.5 min, next stop C');
		expect(said(furthestBehindFact(rows, 'fr'))).toBe('Plus en retard : 8,5 min, prochain arrêt C');
		expect(said(furthestBehindFact([row('late', 508)], 'en'))).toBe('Furthest behind: 8.5 min');
		expect(furthestBehindFact([row('on_time', 290, 'A'), row('unknown', null)], 'en')).toBeNull();
		expect(furthestBehindFact([], 'en')).toBeNull();
	});
});
