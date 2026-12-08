import { describe, expect, it } from 'vitest';
import { vehicleHeadsign } from './vehicleHeadsign.ts';

const pattern = (dir: number, headsign: string | null, stops: string[]) => ({
	dir,
	headsign,
	stops: stops.map((id, index) => ({ id, seq: index + 1 })),
});

const line = [
	pattern(0, 'East - 5 Example Short Turn towards Midway', ['A', 'B', 'M']),
	pattern(0, 'East - 5 Example towards Harbour Station', ['A', 'B', 'M', 'H']),
	pattern(1, 'West - 5 Example towards Hill Loop', ['H', 'M', 'B', 'A']),
];

describe('vehicleHeadsign', () => {
	it('names nothing when a short turn listed first shares the next stop with the full route', () => {
		expect(vehicleHeadsign(line, 0, 'B')).toBeNull();
	});

	it('names the branch when only one pattern passes the next stop', () => {
		expect(vehicleHeadsign(line, 0, 'H')).toBe('East - 5 Example towards Harbour Station');
		expect(vehicleHeadsign(line, 1, 'B')).toBe('West - 5 Example towards Hill Loop');
	});

	it('names the branch when every pattern through the next stop agrees', () => {
		const twins = [pattern(0, 'Harbour', ['A', 'B']), pattern(0, 'Harbour', ['C', 'B'])];
		expect(vehicleHeadsign(twins, 0, 'B')).toBe('Harbour');
	});

	it('falls back to the direction only when all of its patterns agree', () => {
		expect(vehicleHeadsign(line, 1, 'Z')).toBe('West - 5 Example towards Hill Loop');
		expect(vehicleHeadsign(line, 1, null)).toBe('West - 5 Example towards Hill Loop');
		expect(vehicleHeadsign(line, 0, 'Z')).toBeNull();
	});

	it('names nothing when a pattern without a headsign shares the pool with a named one', () => {
		const mixed = [pattern(0, null, ['A', 'B']), pattern(0, 'Harbour', ['A', 'B', 'H'])];
		expect(vehicleHeadsign(mixed, 0, 'B')).toBeNull();
		expect(vehicleHeadsign(mixed, 0, 'Z')).toBeNull();
		expect(
			vehicleHeadsign([pattern(0, '   ', ['A']), pattern(0, 'Harbour', ['A'])], 0, 'A'),
		).toBeNull();
		expect(vehicleHeadsign(mixed, 0, 'H')).toBe('Harbour');
	});

	it('names agreeing patterns on the direction fallback too', () => {
		const twins = [pattern(0, 'Harbour', ['A', 'B']), pattern(0, 'Harbour', ['C', 'B'])];
		expect(vehicleHeadsign(twins, 0, 'Z')).toBe('Harbour');
		expect(vehicleHeadsign(twins, 0, null)).toBe('Harbour');
	});

	it('names nothing without a direction or published headsigns', () => {
		expect(vehicleHeadsign(line, null, 'B')).toBeNull();
		expect(vehicleHeadsign([pattern(0, ' ', ['A'])], 0, 'A')).toBeNull();
		expect(vehicleHeadsign(undefined, 0, 'A')).toBeNull();
	});
});
