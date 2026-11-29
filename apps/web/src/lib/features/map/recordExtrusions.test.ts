import { expect, it, vi } from 'vitest';
import { setRecordPerspective } from './mapCamera';
import { corridorProfiles, pointProfiles, speedExtrusionHeight } from './recordExtrusions';
import { indexCorridorPaths } from './corridorMap';
import { recordCorridors, type RecordMark } from './recordMap';
import { recordCorridorHeightFraction, recordCorridorHeightPixels } from './recordMarkSizes';

const a: [number, number] = [-73.6, 45.5];
const bend: [number, number] = [-73.59, 45.51];
const b: [number, number] = [-73.58, 45.5];
const c: [number, number] = [-73.57, 45.5];
const d: [number, number] = [-73.57, 45.51];
const e: [number, number] = [-73.6, 45.51];

function corridor(
	from: string,
	to: string,
	value: number,
	coordinates: [number, number][],
	lines: readonly string[] = ['1'],
): RecordMark {
	return {
		id: from + to,
		name: from + to,
		fromStop: from,
		toStop: to,
		direction: 0,
		lines,
		value,
		sample: 24,
		state: 3,
		geometry: { type: 'LineString', coordinates },
	};
}

it('keeps the GTFS bend, joins different readings across their shared stop, and tapers dead ends', () => {
	const marks = recordCorridors(
		[a, b, c].map(([lon, lat], index) => {
			const id = 'abc'[index]!;
			return { id, name: id, lon, lat };
		}),
		[],
		{
			measure: 'mean_time_lost',
			from_stop: ['a', 'b'],
			to_stop: ['b', 'c'],
			lines: [['1'], ['1']],
			sample: [24, 24],
			state: [3, 3],
			value: [12, 60],
			evidence: { days_not_measured: [] },
		},
		'',
		false,
		indexCorridorPaths({
			date: '2026-11-27',
			paths: [
				['1', 0, 'a', 'b', [a, a, bend, b]],
				['1', 0, 'b', 'c', [b, c]],
			],
		}),
	);
	const [first, second] = corridorProfiles(marks);
	// Dead-end tips gently taper down while the middle keeps the exact measured value.
	expect(first.stations[0]!.height).toBeCloseTo(3, 5);
	expect(Math.max(...first.stations.map(({ height }) => height))).toBeCloseTo(36, 5);
	expect(second.stations.at(-1)!.height).toBeCloseTo(15, 5);
	expect(Math.max(...second.stations.map(({ height }) => height))).toBeCloseTo(60, 5);
	expect(first.stations.at(-1)).toEqual(second.stations[0]);
	expect(first.stations.at(-1)?.height).toBe(36);
	expect(first.endJoined).toBe(true);
	expect(second.startJoined).toBe(true);
	expect(first.stations.some(({ height }) => height > 12 && height < 36)).toBe(true);
	expect(
		first.stations.some(
			({ left, right }) => (left[1] + right[1]) / 2 < first.stations[0]!.left[1] - 0.00002,
		),
	).toBe(true);
});

it('blends multi-branch arterial stops to a shared junction height without cliff step-offs', () => {
	const profiles = corridorProfiles([
		corridor('a', 'b', 100, [a, b], ['1', '2']),
		corridor('e', 'b', 80, [e, b], ['2']),
		corridor('b', 'c', 40, [b, c], ['1']),
		corridor('b', 'd', 20, [b, d], ['2']),
	]);
	const byId = new Map(profiles.map((profile) => [profile.id, profile]));
	// All four compatible corridors meeting at stop b blend to (100 + 80 + 40 + 20) / 4 = 60.
	expect(byId.get('ab')!.stations.at(-1)!.height).toBeCloseTo(60, 5);
	expect(byId.get('eb')!.stations.at(-1)!.height).toBeCloseTo(60, 5);
	expect(byId.get('bc')!.stations[0]!.height).toBeCloseTo(60, 5);
	expect(byId.get('bd')!.stations[0]!.height).toBeCloseTo(60, 5);
});

it('bevels sharp turns and clamps miter spikes on acute bends', () => {
	const corner: [number, number] = [-73.58, 45.5];
	const hairpinBack: [number, number] = [-73.599, 45.5005];
	const [sharp] = corridorProfiles([corridor('a', 'b', 90, [a, corner, hairpinBack])]);
	expect(sharp).toBeDefined();
	const mercatorWidth = (station: (typeof sharp.stations)[number]) =>
		Math.hypot(station.right[0] - station.left[0], station.right[1] - station.left[1]);
	const baseWidth = mercatorWidth(sharp.stations[0]!);
	// Bevel inserts two perpendicular stations at the hairpin so width never splays outward.
	for (const station of sharp.stations) {
		expect(mercatorWidth(station)).toBeLessThanOrEqual(baseWidth * 1.36);
	}
});

it('keeps opposite and unrelated lines separate, and leaves unshaped readings on the flat map', () => {
	const first = corridor('a', 'b', 20, [a, b]);
	const reverse = corridor('b', 'a', 65, [b, a]);
	const other = corridor('b', 'c', 40, [b, c], ['2']);
	const withoutShape = { ...corridor('c', 'd', 10_000, [c, a]), approximate: true };
	const profiles = corridorProfiles([first, reverse, other, withoutShape]);
	expect(profiles.map(({ id, startJoined, endJoined }) => [id, startJoined, endJoined])).toEqual([
		['ab', false, false],
		['ba', false, false],
		['bc', false, false],
	]);
	expect(profiles[0]!.stations[0]!.left).not.toEqual(profiles[1]!.stations.at(-1)?.left);
	// Interior peak height keeps each corridor's own reading even though dead ends taper.
	expect(profiles.map(({ stations }) => Math.max(...stations.map(({ height }) => height)))).toEqual(
		[20, 65, 40],
	);
});

it('joins equal readings flat across their shared stop', () => {
	const [first, second] = corridorProfiles([
		corridor('a', 'b', 30, [a, bend, b]),
		corridor('b', 'c', 30, [b, c]),
	]);
	expect(first!.stations.at(-1)).toEqual(second!.stations[0]);
	expect(first!.stations.at(-1)!.height).toBe(30);
	expect(second!.stations[0]!.height).toBe(30);
});

it('anchors 3D corridor height to real seconds, guards 0 s, and bounds roof pixels', () => {
	expect(recordCorridorHeightFraction(0)).toBe(0);
	expect(recordCorridorHeightFraction(-15)).toBe(0);
	expect(recordCorridorHeightFraction(Number.NaN)).toBe(0);
	// Calm 12 s corridor stays low rather than inflating to 100% ceiling height.
	expect(recordCorridorHeightFraction(12)).toBeLessThan(0.15);
	expect(recordCorridorHeightFraction(30)).toBeGreaterThan(0.22);
	expect(recordCorridorHeightFraction(30)).toBeLessThan(0.3);
	expect(recordCorridorHeightFraction(60)).toBeGreaterThan(0.44);
	expect(recordCorridorHeightFraction(60)).toBeLessThan(0.52);
	expect(recordCorridorHeightFraction(120)).toBeGreaterThan(0.7);
	expect(recordCorridorHeightFraction(120)).toBeLessThan(0.78);
	expect(recordCorridorHeightFraction(240)).toBeGreaterThan(0.88);
	expect(recordCorridorHeightFraction(1200)).toBeLessThan(1);

	const losses = [0, 1, 12, 30, 60, 120, 240, 600, 1200];
	const heights = losses.map((seconds) => recordCorridorHeightFraction(seconds));
	for (const [index, height] of heights.slice(1).entries())
		expect(height).toBeGreaterThan(heights[index]!);

	const zooms = [8, 10, 12, 13, 14.5, 16];
	const desktop = zooms.map((zoom) => recordCorridorHeightPixels(1440, 900, zoom));
	const phone = zooms.map((zoom) => recordCorridorHeightPixels(390, 844, zoom));
	expect(desktop[0]).toBe(22);
	expect(desktop.at(-1)).toBe(56);
	expect(phone[0]).toBe(19.5);
	expect(phone.at(-1)).toBe(39);
	expect(desktop).toEqual([...desktop].sort((a, b) => a - b));
	expect(phone).toEqual([...phone].sort((a, b) => a - b));
});

it('changes pitch without animating when reduced motion is on', () => {
	const map = { jumpTo: vi.fn(), easeTo: vi.fn() };
	setRecordPerspective(map, true, true);
	setRecordPerspective(map, false, true);
	expect(map.jumpTo.mock.calls.map(([options]) => options)).toEqual([{ pitch: 50 }, { pitch: 0 }]);
	expect(map.easeTo).not.toHaveBeenCalled();
});

it('joins consecutive multi-piece stretches by endpoint coordinate and raises slower speeds taller', () => {
	const mid: [number, number] = [-73.59, 45.5];
	const piece1: RecordMark = {
		id: '["a","b",2,1]',
		name: 'Alpha → Bravo',
		fromStop: 'a',
		toStop: 'b',
		value: 10,
		sample: 40,
		state: 3,
		piece: 1,
		pieces: 2,
		geometry: { type: 'LineString', coordinates: [a, mid] },
	};
	const piece2: RecordMark = {
		id: '["a","b",2,2]',
		name: 'Alpha → Bravo',
		fromStop: 'a',
		toStop: 'b',
		value: 35,
		sample: 40,
		state: 3,
		piece: 2,
		pieces: 2,
		geometry: { type: 'LineString', coordinates: [mid, b] },
	};
	const [first, second] = corridorProfiles([piece1, piece2], {
		heightValue: (mark) => speedExtrusionHeight(mark.value!),
	});
	expect(first?.endJoined).toBe(true);
	expect(second?.startJoined).toBe(true);
	expect(first?.stations.at(-1)).toEqual(second?.stations[0]);
	const peak1 = Math.max(...first!.stations.map(({ height }) => height));
	const peak2 = Math.max(...second!.stations.map(({ height }) => height));
	expect(peak1).toBeGreaterThan(peak2);
	expect(speedExtrusionHeight(10)).toBe(140);
	expect(speedExtrusionHeight(45)).toBe(4);
});

it('builds closed 8-sided 3D prisms for stops and extra waits', () => {
	const stopMarks: RecordMark[] = [
		{
			id: 'stop-high',
			stop: 'stop-high',
			name: 'Sherbrooke',
			value: 250,
			sample: 60,
			state: 3,
			geometry: { type: 'Point', coordinates: a },
		},
		{
			id: 'stop-zero',
			stop: 'stop-zero',
			name: 'Calm',
			value: 0,
			sample: 60,
			state: 3,
			geometry: { type: 'Point', coordinates: b },
		},
		{
			id: 'stop-unmeasured',
			stop: 'stop-unmeasured',
			name: 'Missing',
			value: null,
			sample: 2,
			state: 1,
			geometry: { type: 'Point', coordinates: c },
		},
	];
	const stopProfiles = pointProfiles(stopMarks, 'stops');
	expect(stopProfiles).toHaveLength(1);
	expect(stopProfiles[0]?.id).toBe('stop-high');
	expect(stopProfiles[0]?.stations).toHaveLength(4);
	expect(stopProfiles[0]?.startJoined).toBe(false);
	expect(stopProfiles[0]?.endJoined).toBe(false);
	expect(stopProfiles[0]?.stations.every(({ height }) => height === 120)).toBe(true);

	const waitProfiles = pointProfiles(
		[
			{
				id: 'wait-1',
				stop: 's1',
				name: 'Atwater',
				value: 75,
				sample: 30,
				state: 3,
				geometry: { type: 'Point', coordinates: a },
			},
		],
		'waits',
	);
	expect(waitProfiles).toHaveLength(1);
	expect(waitProfiles[0]?.stations[0]?.height).toBe(75);
});
