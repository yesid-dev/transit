import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { Vehicle } from '#lib/schemas/vehicles.ts';
import { isoUtc } from '#lib/schemas/types.ts';
import { FRAME_TIME_BANDS } from '#lib/site/frameState.ts';
import {
	MAP_READING_KEYS,
	MAP_TIME_BANDS,
	mapReadingHours,
	mapPanelReadingCount,
	matchMapVehicleReading,
	readMapReadingFilters,
	readMapRecordCuts,
	writeMapReadingFilters,
} from './mapReadings';

const reading: Vehicle = {
	id: 'vehicle-1',
	route: '24',
	direction_id: 0,
	lat: 45.5,
	lon: -73.6,
	status: 'on_time',
	reported_utc: isoUtc().parse('2026-11-27T04:15:00Z'),
	updated_utc: isoUtc().parse('2026-11-27T13:00:00Z'),
};

it('uses the same named hours as the Record engine', () => {
	expect(mapReadingHours('morning')).toEqual([5, 9]);
	expect(mapReadingHours('evening')).toEqual([19, 24]);

	const schedule = readFileSync(
		new URL('../../../../engine/src/transit_engine/schedule.py', import.meta.url),
		'utf8',
	);
	const periods = [
		...schedule.matchAll(/^ {4}Period\("(\w+)", (\d+), (\d+), "([^"]+)", "([^"]+)"\),\r?$/gmu),
	].map(([, id, from, to, en, fr]) => ({ id, from: Number(from), to: Number(to), en, fr }));
	expect(MAP_TIME_BANDS).toEqual(periods);
	expect(new Set<string>(FRAME_TIME_BANDS)).toEqual(new Set(periods.map(({ id }) => id)));
});

it('matches a live reading by published route type and direction', () => {
	const matches = matchMapVehicleReading({ vehicleType: 3, direction: 0 }, (id) =>
		id === '24' ? 3 : 1,
	);
	expect(matches(reading)).toBe(true);
	expect(matches({ ...reading, route: '1' })).toBe(false);
	expect(matches({ ...reading, direction_id: 1 })).toBe(false);
	// The vehicle's own type wins over its line's, and places a vehicle with no line.
	expect(matches({ ...reading, route: '1', route_type: 3 })).toBe(true);
	expect(matches({ ...reading, route_type: 1 })).toBe(false);
	expect(matches({ ...reading, route: null, route_type: 3 })).toBe(true);
	expect(matches({ ...reading, route: null })).toBe(false);
});

it('counts only the filter panel’s own readings, not the rail’s vehicle type', () => {
	expect(mapPanelReadingCount(undefined)).toBe(0);
	expect(mapPanelReadingCount({ vehicleType: 3 })).toBe(0);
	expect(mapPanelReadingCount({ vehicleType: 3, direction: 1 })).toBe(1);
});

it('writes the canonical route_type and reads the older vehicleType', () => {
	const params = new URLSearchParams();
	writeMapReadingFilters(params, { vehicleType: 3, direction: 1 });
	expect(params.toString()).toBe('route_type=3&mapDirection=1');
	expect(readMapReadingFilters(new URLSearchParams('vehicleType=3&mapDirection=1'))).toEqual({
		vehicleType: 3,
		direction: 1,
	});
	expect(readMapReadingFilters(params)).toEqual({ vehicleType: 3, direction: 1 });
	expect(
		readMapReadingFilters(new URLSearchParams('vehicleType=-1&mapDirection=2')),
	).toBeUndefined();
	expect(readMapReadingFilters(new URLSearchParams('route_type=1&mapDirection=0'))).toEqual({
		vehicleType: 1,
		direction: 0,
	});
	expect(readMapReadingFilters(new URLSearchParams('route_type=0&vehicleType=3'))).toEqual({
		vehicleType: 0,
		direction: undefined,
	});
	expect(MAP_READING_KEYS).toContain('route_type');
});

it('reads canonical frame cuts, legacy dayType/timeOfDay aliases, and custom hours for Record map queries', () => {
	expect(readMapRecordCuts(new URLSearchParams('day_type=weekday&time_band=morning'))).toEqual({
		dayType: 'weekday',
		timeBand: 'morning',
		hours: [5, 9],
	});
	expect(readMapRecordCuts(new URLSearchParams('dayType=weekend&timeOfDay=22-6'))).toEqual({
		dayType: 'weekend',
		customHours: [22, 6],
		hours: [22, 6],
	});
	expect(readMapRecordCuts(new URLSearchParams('dayType=saturday&timeOfDay=evening'))).toEqual({
		dayType: 'saturday',
		timeBand: 'evening',
		hours: [19, 24],
	});
	expect(readMapRecordCuts(new URLSearchParams('dayType=sunday'))).toEqual({
		dayType: 'sunday',
	});
	// Canonical params take precedence over legacy aliases.
	expect(
		readMapRecordCuts(
			new URLSearchParams('day_type=weekday&dayType=weekend&time_band=afternoon&timeOfDay=22-6'),
		),
	).toEqual({
		dayType: 'weekday',
		timeBand: 'afternoon',
		hours: [15, 19],
	});
	expect(readMapRecordCuts(new URLSearchParams('dayType=invalid&timeOfDay=7-7'))).toEqual({});
});
