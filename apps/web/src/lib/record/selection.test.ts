import { describe, expect, it } from 'vitest';
import {
	addIsoDays,
	blocksHref,
	defaultScheduleDiffDates,
	fleetSupplyHref,
	isValidScheduleId,
	readBlocksSelection,
	readFleetSupplySelection,
	readScheduleDiffSelection,
	routeChoiceOptions,
	scheduleDiffHref,
	stepIsoDate,
	strictIsoDate,
} from './selection';

describe('strictIsoDate', () => {
	it('accepts real ISO calendar dates and rejects malformed or rolled-over values', () => {
		expect(strictIsoDate('2026-02-28')).toBe(true);
		expect(strictIsoDate('2026-06-18')).toBe(true);
		expect(strictIsoDate('2024-02-29')).toBe(true);
		expect(strictIsoDate('2026-02-29')).toBe(false);
		expect(strictIsoDate('2026-02-30')).toBe(false);
		expect(strictIsoDate('2026-13-01')).toBe(false);
		expect(strictIsoDate('0000-01-01')).toBe(false);
		expect(strictIsoDate('2026-1-1')).toBe(false);
		expect(strictIsoDate('2026-6-1')).toBe(false);
		expect(strictIsoDate('2026/06/18')).toBe(false);
		expect(strictIsoDate('not-a-date')).toBe(false);
		expect(strictIsoDate('')).toBe(false);
		expect(strictIsoDate(null)).toBe(false);
		expect(strictIsoDate(undefined)).toBe(false);
	});
});

describe('addIsoDays and stepIsoDate', () => {
	it('shifts real calendar dates across month and year boundaries', () => {
		expect(addIsoDays('2026-02-28', 1)).toBe('2026-03-01');
		expect(addIsoDays('2024-02-28', 1)).toBe('2024-02-29');
		expect(addIsoDays('2026-01-01', -1)).toBe('2025-12-31');
		expect(addIsoDays('2026-11-26', -28)).toBe('2026-10-29');
		expect(addIsoDays('2026-11-15', 0)).toBe('2026-11-15');
	});

	it('rejects malformed dates and non-integer shifts', () => {
		expect(() => addIsoDays('2026-02-29', 1)).toThrow(RangeError);
		expect(() => addIsoDays('2026-02-28', 1.5)).toThrow(RangeError);
	});

	it('steps within optional min/max bounds and returns null outside them or on invalid input', () => {
		expect(stepIsoDate('2026-11-26', -1, { min: '2026-11-25' })).toBe('2026-11-25');
		expect(stepIsoDate('2026-11-25', -1, { min: '2026-11-25' })).toBeNull();
		expect(stepIsoDate('2026-11-25', 1, { max: '2026-11-26' })).toBe('2026-11-26');
		expect(stepIsoDate('2026-11-26', 1, { max: '2026-11-26' })).toBeNull();
		expect(stepIsoDate('2026-02-30', 1)).toBeNull();
		expect(stepIsoDate(null, -1)).toBeNull();
	});
});

describe('Fleet supply selection', () => {
	it('reads date and step with safe defaults and writes canonical URLs', () => {
		expect(
			readFleetSupplySelection(new URLSearchParams(), { record_through: '2026-11-26' }),
		).toEqual({
			date: '2026-11-26',
			step: 60,
		});
		expect(
			readFleetSupplySelection(new URLSearchParams({ date: '2026-11-20', step: '15' }), {
				record_through: '2026-11-26',
			}),
		).toEqual({ date: '2026-11-20', step: 15 });
		expect(
			readFleetSupplySelection(new URLSearchParams({ date: 'bad', step: '30' }), {
				record_through: '2026-11-26',
			}),
		).toEqual({ date: '2026-11-26', step: 60 });

		expect(
			fleetSupplyHref({ date: '2026-11-26', step: 60 }, { locale: 'en', city: 'fixture-city' }),
		).toBe('/fleet-supply?provider=fixture-city&date=2026-11-26');
		expect(
			fleetSupplyHref({ date: '2026-11-26', step: '15' }, { locale: 'fr', city: 'fixture-city' }),
		).toBe('/fr/fleet-supply?provider=fixture-city&date=2026-11-26&step=15');
	});
});

describe('Blocks selection', () => {
	it('reads block, vehicle and line selectors with validation and writes canonical URLs', () => {
		expect(isValidScheduleId('BLK-1')).toBe(true);
		expect(isValidScheduleId('bad\tid')).toBe(false);
		expect(isValidScheduleId('   ')).toBe(false);

		expect(
			readBlocksSelection(new URLSearchParams({ block: 'BLK-1' }), {
				record_through: '2026-11-26',
			}),
		).toEqual({
			date: '2026-11-26',
			mode: 'block',
			block: 'BLK-1',
			vehicle: null,
			line: null,
			invalidSelector: false,
		});
		expect(
			readBlocksSelection(new URLSearchParams({ date: '2026-11-20', vehicle: '4401' }), {
				record_through: '2026-11-26',
			}),
		).toEqual({
			date: '2026-11-20',
			mode: 'vehicle',
			block: null,
			vehicle: '4401',
			line: null,
			invalidSelector: false,
		});
		expect(
			readBlocksSelection(new URLSearchParams({ line: '88' }), { record_through: '2026-11-26' }),
		).toEqual({
			date: '2026-11-26',
			mode: 'line',
			block: null,
			vehicle: null,
			line: '88',
			invalidSelector: false,
		});
		expect(
			readBlocksSelection(new URLSearchParams({ vehicle: 'bad\tid' }), {
				record_through: '2026-11-26',
			}).invalidSelector,
		).toBe(true);

		const ctx = { locale: 'en' as const, city: 'fixture-city' };
		expect(blocksHref({ date: '2026-11-26', block: 'BLK-1', vehicle: '4401' }, ctx)).toBe(
			'/blocks?provider=fixture-city&date=2026-11-26&block=BLK-1',
		);
		expect(blocksHref({ date: '2026-11-26', vehicle: '4401' }, ctx)).toBe(
			'/blocks?provider=fixture-city&date=2026-11-26&vehicle=4401',
		);
		expect(
			blocksHref({ date: '2026-11-26', line: '88' }, { locale: 'fr', city: 'fixture-city' }),
		).toBe('/fr/blocks?provider=fixture-city&date=2026-11-26&line=88');
		expect(blocksHref({ date: '2026-11-26' }, ctx)).toBe(
			'/blocks?provider=fixture-city&date=2026-11-26',
		);
	});
});

describe('Schedule changes selection', () => {
	it('picks default comparison dates from available history', () => {
		expect(
			defaultScheduleDiffDates({ record_from: '2026-09-01', record_through: '2026-11-26' }),
		).toEqual({ before: '2026-10-29', after: '2026-11-26' });
		expect(
			defaultScheduleDiffDates({ record_from: '2026-11-15', record_through: '2026-11-26' }),
		).toEqual({ before: '2026-11-19', after: '2026-11-26' });
		expect(
			defaultScheduleDiffDates({ record_from: '2026-11-25', record_through: '2026-11-26' }),
		).toEqual({ before: '2026-11-25', after: '2026-11-26' });
		expect(
			defaultScheduleDiffDates({ record_from: '2026-11-26', record_through: '2026-11-26' }),
		).toBeNull();
		expect(defaultScheduleDiffDates(undefined)).toBeNull();
	});

	it('reads dates, line and direction and writes canonical URLs', () => {
		expect(
			readScheduleDiffSelection(
				new URLSearchParams({ before: '2026-10-01', after: '2026-11-01', direction: '0' }),
				{ record_from: '2026-09-01', record_through: '2026-11-26' },
			),
		).toEqual({
			before: '2026-10-01',
			after: '2026-11-01',
			line: null,
			direction: null,
		});

		expect(
			readScheduleDiffSelection(
				new URLSearchParams({
					before: '2026-10-01',
					after: '2026-11-01',
					line: '88',
					direction: '1',
				}),
				{ record_from: '2026-09-01', record_through: '2026-11-26' },
			),
		).toEqual({
			before: '2026-10-01',
			after: '2026-11-01',
			line: '88',
			direction: '1',
		});

		for (const invalidLine of ['bad\tid', 'a'.repeat(257)]) {
			expect(
				readScheduleDiffSelection(
					new URLSearchParams({
						before: '2026-10-01',
						after: '2026-11-01',
						line: invalidLine,
						direction: '1',
					}),
					{ record_from: '2026-09-01', record_through: '2026-11-26' },
				),
			).toEqual({
				before: '2026-10-01',
				after: '2026-11-01',
				line: null,
				direction: null,
			});
		}

		const ctx = { locale: 'en' as const, city: 'fixture-city' };
		expect(
			scheduleDiffHref({ before: '2026-10-29', after: '2026-11-26', direction: '1' }, ctx),
		).toBe('/schedule-changes?provider=fixture-city&before=2026-10-29&after=2026-11-26');
		expect(
			scheduleDiffHref(
				{ before: '2026-10-29', after: '2026-11-26', line: '88', direction: 'all' },
				ctx,
			),
		).toBe('/schedule-changes?provider=fixture-city&before=2026-10-29&after=2026-11-26&line=88');
		expect(
			scheduleDiffHref(
				{ before: '2026-10-29', after: '2026-11-26', line: '88', direction: '0' },
				{ locale: 'fr', city: 'fixture-city' },
			),
		).toBe(
			'/fr/schedule-changes?provider=fixture-city&before=2026-10-29&after=2026-11-26&line=88&direction=0',
		);
	});
});

describe('routeChoiceOptions', () => {
	it('builds searchable combobox options and omits duplicated code names', () => {
		expect(
			routeChoiceOptions(
				[
					{ id: 'R51', short: '51', long: 'Édouard-Montpetit' },
					{ id: 'R88', short: '88', long: '88' },
					{ id: 'R99', short: null, long: null },
				],
				(name) => name,
				'fr',
			),
		).toEqual([
			{
				value: 'R51',
				label: '51 Édouard-Montpetit',
				glyph: '51',
				search: 'r51 51 edouard montpetit',
			},
			{ value: 'R88', label: '88', glyph: '88', search: 'r88 88 88' },
			{ value: 'R99', label: 'R99', glyph: 'R99', search: 'r99 r99' },
		]);
	});
});
