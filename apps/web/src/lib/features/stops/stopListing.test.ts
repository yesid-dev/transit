import { expect, it } from 'vitest';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { listStops, stopReading, stopRowState } from './stopListing.ts';

const schedule: ScheduleEdition = {
	date: '2026-11-10',
	routes: [{ id: 'L51', short: '51', long: 'Édouard-Montpetit', type: 3 }],
	stops: Array.from({ length: 25 }, (_, index) => ({
		id: `stop-${index + 1}`,
		name: `Laurier ${index + 1}`,
		code: String(52847 + index),
		lat: 45.5,
		lon: -73.6,
		routes: ['L51'],
	})),
	route_directions: {
		L51: [
			{
				dir: 0,
				stops: [
					{ id: 'retired', seq: 1 },
					{ id: 'stop-23', seq: 2 },
				],
			},
		],
	},
};

it.each(['en', 'fr'] as const)(
	'pages the current timetable and filters by name, code or line in %s',
	(locale) => {
		const first = listStops(schedule, new URLSearchParams(), locale);
		expect(first.total).toBe(25);
		expect(first.rows).toHaveLength(20);
		expect(first.rows[0]?.id).toBe('stop-1');
		expect(listStops(schedule, new URLSearchParams('shown=25'), locale).rows.at(-1)?.id).toBe(
			'stop-25',
		);
		expect(
			listStops(schedule, new URLSearchParams('q=52847'), locale).rows.map(({ id }) => id),
		).toEqual(['stop-1']);
		expect(listStops(schedule, new URLSearchParams('q=Edouard'), locale).total).toBe(25);
		const line = listStops(schedule, new URLSearchParams('route=L51'), locale);
		expect(line.total).toBe(25);
		expect(line.rows[0]?.id).toBe('stop-23');
		expect(listStops(schedule, new URLSearchParams('q=retired'), locale).total).toBe(0);
	},
);

it.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'] as const)(
	'handles a route filter naming an inherited Object property (%s) without throwing',
	(protoKey) => {
		const listed = listStops(schedule, new URLSearchParams({ route: protoKey }), 'en');
		expect(listed.total).toBe(0);
		expect(listed.rows).toEqual([]);
	},
);

it('shows a reported count and its minimum without an on-time share for a small sample', () => {
	expect(
		stopReading(
			{
				state: 'too_few_to_judge',
				key: { stop: '1' },
				value: { on_time: 0 },
				evidence: { counts: { classified: 3, on_time: 0 } },
				state_text: { en: '', fr: '' },
			},
			{ info: [{ id: 'on_time', minimum_sample: 30 }] },
		),
	).toEqual({ state: 'too_few_to_judge', share: null, events: 3, onTime: null, minimum: 30 });
});

it.each([
	['unknown', null],
	['measured', 0],
] as const)('gives a zero count only when it was measured (%s)', (state, events) => {
	expect(
		stopReading({
			state,
			key: { stop: '1' },
			value: { on_time: null },
			evidence: { counts: { classified: 0, on_time: 0 } },
			state_text: { en: '', fr: '' },
		}).events,
	).toBe(events);
});

it('filters listed stops and line options by route_type when set', () => {
	const multiMode: ScheduleEdition = {
		date: '2026-11-10',
		routes: [
			{ id: 'L51', short: '51', long: 'Bus Line', type: 3 },
			{ id: 'M1', short: '1', long: 'Green Line', type: 1 },
		],
		stops: [
			{ id: 'bus-1', name: 'Bus Stop', code: '1001', lat: 45.5, lon: -73.6, routes: ['L51'] },
			{ id: 'metro-1', name: 'Metro Station', code: '2001', lat: 45.5, lon: -73.6, routes: ['M1'] },
			{
				id: 'hub-1',
				name: 'Transfer Hub',
				code: '3001',
				lat: 45.5,
				lon: -73.6,
				routes: ['L51', 'M1'],
			},
		],
	};

	const metro = listStops(multiMode, new URLSearchParams('route_type=1'), 'en');
	expect(metro.count).toBe(2);
	expect(metro.total).toBe(2);
	expect(metro.rows.map((row) => row.id)).toEqual(['metro-1', 'hub-1']);
	expect(metro.lines.map((line) => line.id)).toEqual(['M1']);

	const bus = listStops(multiMode, new URLSearchParams('route_type=3'), 'fr');
	expect(bus.count).toBe(2);
	expect(bus.rows.map((row) => row.id)).toEqual(['bus-1', 'hub-1']);
	expect(bus.lines.map((line) => line.id)).toEqual(['L51']);

	// Single-mode city ignores an unavailable route_type from a bookmarked link.
	const singleMode: ScheduleEdition = {
		...multiMode,
		routes: [{ id: 'L51', short: '51', long: 'Bus Line', type: 3 }],
		stops: [multiMode.stops[0]!],
	};
	const ignored = listStops(singleMode, new URLSearchParams('route_type=1'), 'en');
	expect(ignored.count).toBe(1);
	expect(ignored.rows.map((row) => row.id)).toEqual(['bus-1']);
});

it.each([
	['en', 'No recorded stop arrival on these dates.'],
	['fr', 'Aucun passage enregistré à ces dates.'],
] as const)(
	'marks a stop absent from a measured answer as Not measured with its %s reason',
	(locale, reason) => {
		expect(
			stopRowState(stopReading(undefined), {
				scheduleOnly: false,
				outcomeKind: 'measured',
				locale,
			}),
		).toEqual({ state: 'not_measured', reason });
	},
);

it.each(['en', 'fr'] as const)(
	'marks a stop whose lines are declared without live data as No live data in %s',
	(locale) => {
		expect(
			stopRowState(stopReading(undefined), {
				scheduleOnly: true,
				outcomeKind: 'measured',
				locale,
			}),
		).toEqual({ state: 'no_live_data', reason: null });
	},
);

it('keeps explicit answer gaps and cell states instead of falling back to Unknown', () => {
	expect(
		stopRowState(stopReading(undefined), {
			scheduleOnly: false,
			outcomeKind: 'no_record_yet',
			locale: 'en',
		}),
	).toEqual({ state: 'not_measured', reason: null });
	expect(
		stopRowState(stopReading(undefined), {
			scheduleOnly: false,
			outcomeKind: 'not_published',
			locale: 'en',
		}),
	).toEqual({ state: 'not_published', reason: null });
	expect(
		stopRowState(
			stopReading({
				state: 'too_few_to_judge',
				key: { stop: '1' },
				value: { on_time: null },
				evidence: { counts: { classified: 3 }, coverage_reason: 'insufficient_coverage' },
				state_text: { en: 'Too few to judge', fr: 'Trop peu de données pour conclure' },
			}),
			{
				scheduleOnly: false,
				outcomeKind: 'measured',
				locale: 'en',
				cell: {
					state: 'too_few_to_judge',
					key: { stop: '1' },
					value: { on_time: null },
					evidence: { counts: { classified: 3 }, coverage_reason: 'insufficient_coverage' },
					state_text: { en: 'Too few to judge', fr: 'Trop peu de données pour conclure' },
				},
			},
		),
	).toEqual({ state: 'too_few_to_judge', reason: null });
	expect(
		stopRowState(
			stopReading({
				state: 'not_measured',
				key: { stop: '1' },
				value: { on_time: null },
				evidence: { counts: { classified: 0 }, coverage_reason: 'insufficient_coverage' },
				state_text: { en: 'Not measured', fr: 'Non mesuré' },
			}),
			{
				scheduleOnly: false,
				outcomeKind: 'measured',
				locale: 'fr',
				cell: {
					state: 'not_measured',
					key: { stop: '1' },
					value: { on_time: null },
					evidence: { counts: { classified: 0 }, coverage_reason: 'insufficient_coverage' },
					state_text: { en: 'Not measured', fr: 'Non mesuré' },
				},
			},
		),
	).toEqual({ state: 'not_measured', reason: 'Trop peu observé.' });
});
