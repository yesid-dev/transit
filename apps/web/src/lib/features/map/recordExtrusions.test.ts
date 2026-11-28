import { expect, it, vi } from 'vitest';
import { setRecordPerspective } from './mapCamera';
import { corridorHeightReference, corridorProfiles } from './recordExtrusions';
import { indexCorridorPaths } from './corridorMap';
import { recordCorridors, type RecordMark } from './recordMap';

const a: [number, number] = [-73.6, 45.5];
const bend: [number, number] = [-73.59, 45.51];
const b: [number, number] = [-73.58, 45.5];
const c: [number, number] = [-73.57, 45.5];

function corridor(
	from: string,
	to: string,
	value: number,
	coordinates: [number, number][],
): RecordMark {
	return {
		id: from + to,
		name: from + to,
		fromStop: from,
		toStop: to,
		direction: 0,
		lines: ['1'],
		value,
		sample: 24,
		state: 3,
		geometry: { type: 'LineString', coordinates },
	};
}

it('keeps the GTFS bend and joins different readings across their shared stop', () => {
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
	expect(first.stations[0].height).toBe(12);
	expect(second.stations.at(-1)?.height).toBe(60);
	expect(first.stations.at(-1)).toEqual(second.stations[0]);
	expect(first.stations.at(-1)?.height).toBe(36);
	expect(first.endJoined).toBe(true);
	expect(second.startJoined).toBe(true);
	expect(first.stations.some(({ height }) => height > 12 && height < 36)).toBe(true);
	expect(
		first.stations.some(
			({ left, right }) => (left[1] + right[1]) / 2 < first.stations[0].left[1] - 0.00002,
		),
	).toBe(true);
});

it('keeps opposite and unrelated lines separate, and leaves unshaped readings on the flat map', () => {
	const first = corridor('a', 'b', 20, [a, b]);
	const reverse = corridor('b', 'a', 65, [b, a]);
	const other = { ...corridor('b', 'c', 40, [b, c]), lines: ['2'] };
	const withoutShape = { ...corridor('c', 'd', 10_000, [c, a]), approximate: true };
	const profiles = corridorProfiles([first, reverse, other, withoutShape]);
	expect(profiles.map(({ id, startJoined, endJoined }) => [id, startJoined, endJoined])).toEqual([
		['ab', false, false],
		['ba', false, false],
		['bc', false, false],
	]);
	expect(profiles[0].stations[0].left).not.toEqual(profiles[1].stations.at(-1)?.left);
	expect(corridorHeightReference([first, reverse, other, withoutShape])).toBe(65);
});

it('changes pitch without animating when reduced motion is on', () => {
	const map = { jumpTo: vi.fn(), easeTo: vi.fn() };
	setRecordPerspective(map, true, true);
	setRecordPerspective(map, false, true);
	expect(map.jumpTo.mock.calls.map(([options]) => options)).toEqual([{ pitch: 50 }, { pitch: 0 }]);
	expect(map.easeTo).not.toHaveBeenCalled();
});
