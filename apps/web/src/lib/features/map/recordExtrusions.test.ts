import { expect, it, vi } from 'vitest';
import { setRecordPerspective } from './mapCamera';
import { corridorProfiles } from './recordExtrusions';
import { indexCorridorPaths } from './corridorMap';
import { recordCorridors, type RecordMark } from './recordMap';
import { recordCorridorHeightFraction, recordCorridorHeightPixels } from './recordMarkSizes';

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
	expect(
		profiles.map(({ stations }) => [...new Set(stations.map(({ height }) => height))]),
	).toEqual([[20], [65], [40]]);
});

it('joins equal readings without inventing a slope', () => {
	const [first, second] = corridorProfiles([
		corridor('a', 'b', 30, [a, bend, b]),
		corridor('b', 'c', 30, [b, c]),
	]);
	expect(first.stations.at(-1)).toEqual(second.stations[0]);
	for (const profile of [first, second]) {
		expect(profile.stations.every(({ height }) => height === 30)).toBe(true);
	}
});

it('keeps heights ordered and limits the display at both viewport sizes', () => {
	const losses = [0, 1, 20, 60, 180, 238];
	const heights = losses.map((seconds) => recordCorridorHeightFraction(seconds, 238));
	expect(heights[0]).toBe(0);
	expect(heights.at(-1)).toBe(1);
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
