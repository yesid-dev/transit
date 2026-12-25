import { expect, it } from 'vitest';
import { MAP_RECORD_STATE, mapRecordAnswer } from './recordMapAnswer';
import { recordLayerAnswer } from './recordLayerAnswer';
import { indexCorridorPaths } from './corridorMap';
import {
	highestWaitsByStop,
	overviewCorridors,
	recordColours,
	recordCorridorWidths,
	recordCorridors,
	recordFeatures,
	recordLayerMarks,
	recordMapGapNotes,
	recordMapSampleText,
	recordRampStep,
	recordStopRadii,
	recordPeekReading,
	recordStops,
	type RecordMark,
} from './recordMap';

const stops = [
	{ id: 'A', name: 'Alpha', lat: 45.5, lon: -73.6 },
	{ id: 'B', name: 'Bravo', lat: 45.5, lon: -73.59 },
	{ id: 'C', name: 'Charlie', lat: 45.5, lon: -73.58 },
	{ id: 'D', name: 'Delta', lat: 45.5, lon: -73.57 },
];
const evidence = { days_not_measured: [] };

it('dates each run of low-coverage days after the days without readings', () => {
	const gaps = {
		days_not_measured: ['2026-11-20'],
		days_not_measured_reasons: { '2026-11-20': 'no_raw_captures' },
		days_excluded_low_coverage: ['2026-11-13', '2026-11-12', '2026-11-16'],
	};
	expect(recordMapGapNotes(gaps, 'en')).toEqual([
		'transitstats.ca has no saved live readings for 20 November 2026.',
		'12 to 13 November 2026: 2 days excluded (under 25% of scheduled stops observed).',
		'16 November 2026: 1 day excluded (under 25% of scheduled stops observed).',
	]);
	expect(recordMapGapNotes(gaps, 'fr').slice(1)).toEqual([
		'Du 12 au 13 novembre 2026\u00a0: 2 jours exclus (moins de 25\u00a0% des passages prévus observés).',
		'16 novembre 2026\u00a0: 1 jour exclu (moins de 25\u00a0% des passages prévus observés).',
	]);
	// An older engine never names excluded days.
	expect(recordMapGapNotes(evidence, 'en')).toEqual([]);
});

it('keeps separate waits for each line and direction and draws the longest wait per stop', () => {
	const raw = {
		measure: 'excess_wait_time',
		minimum_sample: 20,
		line: ['24', '24', '50', '50'],
		direction: [0, 1, 0, 1],
		stop: ['A', 'A', 'A', 'B'],
		value: [0, -3, 46, null],
		sample: [30, 30, 21, 0],
		state: ['measured', 'measured', 'measured', 'no_frequent_periods'],
		low_coverage: [false, false, true, false],
		evidence,
	};
	const marks = recordLayerMarks(stops, recordLayerAnswer.parse(raw));
	expect(marks.map(({ id, value }) => [id, value])).toEqual([
		['["24",0,"A"]', 0],
		['["24",1,"A"]', -3],
		['["50",0,"A"]', 46],
		['["50",1,"B"]', null],
	]);
	expect(highestWaitsByStop(marks).map(({ value }) => value)).toEqual([46, null]);
	expect(marks[2]?.lowCoverage).toBe(true);
	expect(marks[3]?.readingState).toBe('no_frequent_periods');
	expect(recordLayerAnswer.safeParse({ ...raw, direction: [0] }).success).toBe(false);
	expect(recordLayerAnswer.safeParse({ ...raw, value: [0, -3, 46, 0] }).success).toBe(false);
});

it('keeps the 300 measured corridors with the most time lost in a dense overview', () => {
	const marks = Array.from(
		{ length: 1000 },
		(_, value): RecordMark => ({
			id: String(value),
			name: String(value),
			value,
			sample: 30,
			state: 3,
			geometry: {
				type: 'LineString',
				coordinates: [
					[-73.6, 45.5],
					[-73.59, 45.5],
				],
			},
		}),
	);
	expect(overviewCorridors(marks).map(({ value }) => value)).toEqual(
		Array.from({ length: 300 }, (_, index) => 999 - index),
	);
	expect(marks[0]?.value).toBe(0);
	const sparse = marks.slice(0, 4);
	expect(overviewCorridors(sparse)).toBe(sparse);
});

it.each([
	['en', false, 'Low coverage · 110 observed runs', 'No comparable runs observed'],
	['fr', false, 'Faible couverture · 110 parcours observés', 'Aucun parcours comparable observé'],
	['en', true, 'Low coverage · 110 classified stop arrivals', 'No classified stop arrivals'],
	['fr', true, 'Faible couverture · 110 passages classés', 'Aucun passage classé'],
] as const)(
	'explains unmeasured selections in %s with stops=%s',
	(locale, stops, positive, zero) => {
		expect(recordMapSampleText({ state: 0, sample: 110 }, stops, locale)).toBe(positive);
		expect(recordMapSampleText({ state: 0, sample: 0 }, stops, locale)).toBe(zero);
		expect(recordMapSampleText({ state: 0, sample: null }, stops, locale)).toBeNull();
	},
);

it('joins stop readings to the schedule and preserves measured zero and missing values', () => {
	const answer = mapRecordAnswer.parse({
		measure: 'late',
		stop: ['A', 'B'],
		state: [3, 1],
		value: [0, null],
		sample: [40, 10],
		evidence,
	});
	const marks = recordStops(stops, answer, (stop) => stop.id === 'D');
	expect(marks.map(({ name, state, value, sample }) => [name, state, value, sample])).toEqual([
		['Alpha', 3, 0, 40],
		['Bravo', 1, null, 10],
		['Charlie', 0, null, null],
		['Delta', 2, null, null],
	]);
	expect(mapRecordAnswer.safeParse({ ...answer, value: [0, 0] }).success).toBe(false);
	expect(mapRecordAnswer.safeParse({ ...answer, sample: [40] }).success).toBe(false);
});

it('uses a shape between adjacent stops, and a straight segment when a shape is absent', () => {
	const answer = mapRecordAnswer.parse({
		measure: 'mean_time_lost',
		direction: [0, 1],
		from_stop: ['A', 'B'],
		to_stop: ['B', 'A'],
		state: [3, 1],
		value: [-8, null],
		sample: [25, 2],
		evidence,
	});
	const directions = [
		{
			dir: 0,
			stops: [
				{ id: 'A', seq: 0 },
				{ id: 'B', seq: 1 },
				{ id: 'C', seq: 2 },
			],
			shape: {
				type: 'LineString',
				coordinates: [
					[-73.6, 45.5],
					[-73.595, 45.501],
					[-73.59, 45.5],
				],
			},
		},
	];
	const marks = recordCorridors(stops, directions, answer, '', false);
	expect(
		marks.find((mark) => mark.state === MAP_RECORD_STATE.measured)?.geometry.coordinates,
	).toContainEqual([-73.595, 45.501]);
	expect(
		marks.find((mark) => mark.state === MAP_RECORD_STATE.tooFew)?.geometry.coordinates,
	).toEqual([
		[-73.59, 45.5],
		[-73.6, 45.5],
	]);
	expect(marks.find((mark) => mark.state === MAP_RECORD_STATE.notMeasured)?.name).toBe(
		'Bravo → Charlie',
	);
	expect(recordCorridors(stops, directions, null, '1', true)).toEqual([]);
});

it('keeps reversed network stop pairs and their serving lines distinct', () => {
	const answer = mapRecordAnswer.parse({
		measure: 'mean_time_lost',
		from_stop: ['A', 'B', 'B', 'C'],
		to_stop: ['B', 'A', 'C', 'D'],
		lines: [['1', '2'], ['2'], ['1'], ['3']],
		state: [3, 1, 0, 2],
		value: [8, null, null, null],
		sample: [40, 6, 0, 0],
		evidence,
	});
	const marks = recordCorridors(stops, [], answer, '', false);
	expect(recordCorridors(stops, [], answer, '0', false)).toEqual(marks);
	expect(
		marks.map(({ name, lines, state, value, sample }) => [name, lines, state, value, sample]),
	).toEqual([
		['Bravo → Charlie', ['1'], 0, null, 0],
		['Bravo → Alpha', ['2'], 1, null, 6],
		['Charlie → Delta', ['3'], 2, null, 0],
		['Alpha → Bravo', ['1', '2'], 3, 8, 40],
	]);
	expect(marks[1]?.geometry.coordinates).toEqual([
		[-73.59, 45.5],
		[-73.6, 45.5],
	]);
	expect(marks[3]?.geometry.coordinates).toEqual([
		[-73.6, 45.5],
		[-73.59, 45.5],
	]);
	expect(mapRecordAnswer.safeParse({ ...answer, lines: [['1']] }).success).toBe(false);
});

it('assigns ordered steps to measured values and keeps absence outside the ramp', () => {
	expect([
		recordRampStep(0, null, true),
		recordRampStep(1, null, true),
		recordRampStep(2, null, true),
	]).toEqual([null, null, null]);
	expect([0, 100, 150, 200, 250].map((value) => recordRampStep(3, value, true))).toEqual([
		0, 1, 2, 3, 4,
	]);
	expect([-1, 0, 0.5, 30, 60, 120].map((value) => recordRampStep(3, value, false))).toEqual([
		0, 0, 1, 2, 3, 4,
	]);
});

it('uses the same neutral ink for all unmeasured states and increasing sizes for measured values', () => {
	const answer = mapRecordAnswer.parse({
		measure: 'late',
		stop: ['A', 'B', 'C', 'D'],
		state: [0, 1, 2, 3],
		sample: [0, 2, 0, 200],
		value: [null, null, null, 200],
		evidence,
	});
	const marks = recordStops(stops, answer, () => false);
	expect(
		recordFeatures(marks, recordColours, true, '#949494').features.map(({ properties }) => [
			properties.step,
			properties.state,
			properties.colour,
		]),
	).toEqual([
		[null, 0, '#949494'],
		[null, 1, '#949494'],
		[null, 2, '#949494'],
		[3, 3, recordColours[3]],
	]);
	for (const sizes of [
		recordStopRadii.network,
		recordStopRadii.waitsNetwork,
		recordStopRadii.detail,
		recordCorridorWidths.network,
		recordCorridorWidths.detail,
	]) {
		expect(sizes.slice(1).every((size, index) => size > sizes[index]!)).toBe(true);
	}
});

it('uses Stops display names in both stop and corridor readings', () => {
	const locations = [
		{ ...stops[0]!, name: "PLACE D'ORLÉANS B" },
		{ ...stops[1]!, name: 'TRIM 1A' },
	];
	expect(recordStops(locations, null, () => false).map(({ name }) => name)).toEqual([
		'Place d’Orléans B',
		'Trim 1A',
	]);
	const answer = mapRecordAnswer.parse({
		measure: 'mean_time_lost',
		from_stop: ['A'],
		to_stop: ['B'],
		state: [3],
		sample: [40],
		value: [42],
		evidence,
	});
	expect(recordCorridors(locations, [], answer, '', false)[0]).toMatchObject({
		fromName: 'Place d’Orléans B',
		toName: 'Trim 1A',
		name: 'Place d’Orléans B → Trim 1A',
		value: 42,
	});
});

it('says the worst reading in view in the foot bar for every Record layer', () => {
	expect(recordPeekReading('stops', '57.1%', 'en')).toBe('Worst stop in view: 57.1% late');
	expect(recordPeekReading('stops', '57,1\u00a0%', 'fr')).toBe(
		'Pire arrêt en vue\u00a0: 57,1\u00a0% en retard',
	);
	expect(recordPeekReading('clear-run', '4.6 min', 'en')).toBe('Worst in view: 4.6 min lost');
	expect(recordPeekReading('corridors', '4,6 min', 'fr')).toBe(
		'Pire en vue\u00a0: 4,6 min perdues',
	);
	expect(recordPeekReading('waits', '5.6 min', 'en')).toBe('Longest extra wait in view: 5.6 min');
	expect(recordPeekReading('waits', '5,6 min', 'fr')).toBe(
		'Plus longue attente en plus\u00a0: 5,6 min',
	);
	expect(recordPeekReading('clear-run', '4.6 min', 'en', true)).toBe('Worst: 4.6 min lost');
	expect(recordPeekReading('waits', '5,6 min', 'fr', true)).toBe('Attente en plus\u00a0: 5,6 min');
});

it('keeps overview stop and wait radii legible from far zooms and full circles from zoom 12', () => {
	expect(recordStopRadii.overview.every((radius, i) => radius < recordStopRadii.network[i]!)).toBe(
		true,
	);
	expect(Math.min(...recordStopRadii.overview)).toBeGreaterThanOrEqual(2.25);
	expect(Math.max(...recordStopRadii.overview)).toBeLessThanOrEqual(3.5);
	expect(Math.min(...recordStopRadii.waitsNetwork)).toBeGreaterThanOrEqual(2.25);
	expect(Math.max(...recordStopRadii.waitsNetwork)).toBeLessThanOrEqual(3.5);
});

it('maps stretch_time_lost and stretch_clear_run_speed pieces along a sliced street path', () => {
	const raw = {
		measure: 'stretch_time_lost' as const,
		minimum_sample: 20,
		from_stop: ['A', 'A', 'B'],
		to_stop: ['B', 'B', 'C'],
		pieces: [2, 2, 1],
		piece: [1, 2, 1],
		length_m: [100, 100, 150],
		from_lat: [45.5, 45.5, 45.5],
		from_lon: [-73.6, -73.595, -73.59],
		to_lat: [45.5, 45.5, 45.5],
		to_lon: [-73.595, -73.59, -73.58],
		passes: [42, 35, 8],
		clear_run_seconds: [9, 10, null],
		median_seconds: [18, 22, null],
		time_lost_seconds: [9, 12, null],
		total_time_lost_seconds: [378, 420, null],
		clear_run_speed_kmh: [36, 30, null],
		value: [9, 12, null],
		state: ['measured', 'measured', 'too_few_to_judge'] as const,
		evidence,
	};
	const paths = indexCorridorPaths({
		date: '2026-11-21',
		paths: [
			[
				'24',
				0,
				'A',
				'B',
				[
					[-73.6, 45.5],
					[-73.595, 45.5],
					[-73.59, 45.5],
				],
			],
		],
	});
	const marks = recordLayerMarks(stops, recordLayerAnswer.parse(raw), undefined, paths, {
		line: '24',
		direction: '0',
	});
	expect(marks).toHaveLength(3);
	expect(marks[0]).toMatchObject({
		id: '["A","B",2,1]',
		name: 'Alpha → Bravo',
		line: '24',
		direction: 0,
		value: 9,
		sample: 42,
		clearRunSeconds: 9,
		medianSeconds: 18,
		timeLostSeconds: 9,
		totalTimeLostSeconds: 378,
		clearRunSpeedKmh: 36,
		typicalSpeedKmh: 20,
		lengthM: 100,
		piece: 1,
		pieces: 2,
	});
	expect(marks[0]?.geometry.coordinates).toEqual([
		[-73.6, 45.5],
		[-73.595, 45.5],
	]);
	expect(marks[1]?.geometry.coordinates).toEqual([
		[-73.595, 45.5],
		[-73.59, 45.5],
	]);
	expect(marks[2]?.geometry.coordinates).toEqual([
		[-73.59, 45.5],
		[-73.58, 45.5],
	]);
	expect(marks[0]?.approximate).toBeUndefined();
	expect(marks[2]?.approximate).toBe(true);
	expect(marks[2]?.state).toBe(1);
	expect(marks[2]?.readingState).toBe('too_few_to_judge');
});

it('scores lower speeds as worse steps, ranks slowest bottlenecks first, and formats speed peek', () => {
	expect([8, 12, 17.9, 18, 25, 35, 45].map((kmh) => recordRampStep(3, kmh, 'speed'))).toEqual([
		4, 3, 3, 2, 1, 0, 0,
	]);
	expect(recordRampStep(1, null, 'speed')).toBeNull();
	const marks = Array.from(
		{ length: 305 },
		(_, index): RecordMark => ({
			id: String(index),
			name: String(index),
			value: 5 + index * 0.2,
			sample: 30,
			state: 3,
			geometry: {
				type: 'LineString',
				coordinates: [
					[-73.6, 45.5],
					[-73.59, 45.5],
				],
			},
		}),
	);
	const slowest = overviewCorridors(marks, true);
	expect(slowest).toHaveLength(300);
	expect(slowest[0]?.id).toBe('0');
	expect(slowest.at(-1)?.id).toBe('299');
	expect(recordPeekReading('speed', '11\u00a0km/h', 'en')).toBe('Slowest in view: 11\u00a0km/h');
	expect(recordPeekReading('speed', '11\u00a0km/h', 'fr')).toBe(
		'Plus lent en vue\u00a0: 11\u00a0km/h',
	);
});
