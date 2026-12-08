import { describe, it, expect } from 'vitest';
import { directionLabel } from '#lib/site/presenter.ts';
import { directionHeadsigns } from './directions';

describe('directionHeadsigns', () => {
	it('maps each direction_id to its FIRST non-empty headsign (the canonical short label)', () => {
		const map = directionHeadsigns([
			{ dir: 0, headsign: 'Est' },
			{ dir: 0, headsign: 'Est destination Station Snowdon' },
			{ dir: 1, headsign: 'Ouest' },
		]);
		expect(map).toEqual({ 0: 'Est', 1: 'Ouest' });
	});

	const pattern = (dir: number, headsign: string, stops = 2) => ({
		dir,
		headsign,
		stops: Array.from({ length: stops }, (_, seq) => ({ id: `${dir}-${seq}`, seq })),
	});

	it('passes over a short turn listed first, so two directions are not named alike', () => {
		const signs = directionHeadsigns([
			pattern(0, 'East - 5 Example Short Turn towards Midway', 40),
			pattern(0, 'East - 5 Example towards East Station', 50),
			pattern(0, 'East - 5B Example towards East Station', 8),
			pattern(1, 'West - 5 Example Short Turn towards Midway', 10),
			pattern(1, 'West - 5 Example towards West Station', 50),
		]);
		expect(signs).toEqual({
			0: 'East - 5 Example towards East Station',
			1: 'West - 5 Example towards West Station',
		});
		expect(directionLabel(1, signs, 'en')).toContain('towards West Station');
		expect(directionLabel(1, signs, 'fr')).toContain('towards West Station');
	});

	it.each([
		'Not In Service',
		'Sorry, Out Of Service',
		'Hors service',
		'Hors-service',
		'5S Example Short-Turn',
		'5S Example Short  Turn',
	])('never names a direction “%s” when it has another headsign', (exception) => {
		expect(directionHeadsigns([pattern(0, exception, 63), pattern(0, 'Bus Terminal')])).toEqual({
			0: 'Bus Terminal',
		});
		// Alone, it is still what the agency publishes.
		expect(directionHeadsigns([pattern(0, exception)])).toEqual({ 0: exception });
	});

	it('keeps the first headsign when a later branch is longer', () => {
		expect(
			directionHeadsigns([
				pattern(0, 'Main Terminus (East)', 30),
				pattern(0, 'Via the secondary school', 33),
				pattern(0, 'Not In Service', 63),
			]),
		).toEqual({ 0: 'Main Terminus (East)' });
	});

	it('skips empty / whitespace headsigns + null dirs, and is honest-empty for no data', () => {
		expect(
			directionHeadsigns([
				{ dir: 0, headsign: '   ' },
				{ dir: 1, headsign: null },
			]),
		).toEqual({});
		expect(directionHeadsigns(undefined)).toEqual({});
		expect(directionHeadsigns(null)).toEqual({});
		expect(directionHeadsigns([])).toEqual({});
	});

	it('labels a direction without a headsign by its last scheduled stop in either language', () => {
		const signs = directionHeadsigns(
			[
				{
					dir: 1,
					headsign: '   ',
					stops: [
						{ id: 'terminal', seq: 30 },
						{ id: 'first', name: 'Rosemont', seq: 10 },
					],
				},
				{ dir: 0, stops: [{ id: 'missing', seq: 1 }] },
			],
			new Map([['terminal', 'Station Côte-Vertu']]),
		);
		expect(directionLabel(1, signs, 'en')).toBe('Toward Station Côte-Vertu');
		expect(directionLabel(1, signs, 'fr')).toBe('Vers Station Côte-Vertu');
		expect(directionLabel(0, signs, 'en')).toBe('Unknown direction');
	});

	it('prefers a published headsign over any terminal inferred for the same direction', () => {
		const signs = directionHeadsigns(
			[
				{ dir: 1, stops: [{ id: 'terminal', name: 'Rosemont', seq: 2 }] },
				{ dir: 1, headsign: '  Station Laurier  ' },
				{ dir: 0, stops: [{ id: 'first', name: 'PLACE D’ORLÉANS B', seq: 1 }] },
			],
			new Map(),
		);
		expect(signs).toEqual({ 0: 'Place d’Orléans B', 1: 'Station Laurier' });
	});
});
