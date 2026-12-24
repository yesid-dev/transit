import { expect, it } from 'vitest';
import { routePaths } from './lineRoute.svelte.ts';

// One degree is a hundred pixels here, so the points below are easy to read.
const project = ({ lon, lat }: { lon: number; lat: number }) => [lon * 100, lat * 100] as const;
const shape = (...coordinates: number[][]) => ({
	dir: 0,
	shape: { type: 'LineString', coordinates },
});

it('draws each way a line runs once, without the points too close to see', () => {
	const north = shape([1, 1], [1.001, 1], [1.002, 1.001], [1.01, 1], [1.5, 2], [1.501, 2]);
	expect(routePaths([north, north, shape([2, 2], [3, 3])], project)).toEqual([
		'M100.0 100.0L101.0 100.0L150.0 200.0L150.1 200.0',
		'M200.0 200.0L300.0 300.0',
	]);
});

it('draws nothing for a line without published shapes', () => {
	expect(routePaths([], project)).toEqual([]);
	expect(routePaths([{ dir: 0, shape: null }, shape(), shape([1, 1])], project)).toEqual([]);
});
