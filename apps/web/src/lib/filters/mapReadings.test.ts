import { expect, it } from 'vitest';
import type { Vehicle } from '#lib/v1/schemas/vehicles.ts';
import { isoUtc } from '#lib/v1/schemas/types.ts';
import {
	mapReadingHours,
	matchMapVehicleReading,
	readMapReadingFilters,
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
});

it('matches a live reading by published route type, direction and local reporting hour', () => {
	const matches = matchMapVehicleReading(
		{ vehicleType: 3, direction: 0, timeOfDay: '22-6' },
		(id) => (id === '24' ? 3 : 1),
		'America/Toronto',
	);
	expect(matches(reading)).toBe(true);
	expect(matches({ ...reading, route: '1' })).toBe(false);
	expect(matches({ ...reading, direction_id: 1 })).toBe(false);
	expect(matches({ ...reading, reported_utc: isoUtc().parse('2026-11-27T11:00:00Z') })).toBe(false);
});

it('round-trips dayType in URL params and filters live vehicles by local service weekday', () => {
	const params = new URLSearchParams();
	writeMapReadingFilters(params, { dayType: 'weekend' });
	expect(params.get('dayType')).toBe('weekend');
	expect(readMapReadingFilters(params)).toEqual({ dayType: 'weekend' });
	expect(readMapReadingFilters(new URLSearchParams('dayType=saturday'))).toEqual({
		dayType: 'saturday',
	});
	expect(readMapReadingFilters(new URLSearchParams('dayType=sunday'))).toEqual({
		dayType: 'sunday',
	});
	expect(readMapReadingFilters(new URLSearchParams('dayType=invalid'))).toBeUndefined();

	// 2026-11-28 is a Saturday in America/Toronto; 2026-11-29 is Sunday; 2026-11-27 is Friday.
	const weekendMatch = matchMapVehicleReading({ dayType: 'weekend' }, () => 3, 'America/Toronto');
	expect(weekendMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-28T15:00:00Z') })).toBe(
		true,
	);
	expect(weekendMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-29T15:00:00Z') })).toBe(
		true,
	);
	expect(weekendMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-27T15:00:00Z') })).toBe(
		false,
	);

	const weekdayMatch = matchMapVehicleReading({ dayType: 'weekday' }, () => 3, 'America/Toronto');
	expect(weekdayMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-27T15:00:00Z') })).toBe(
		true,
	);
	expect(weekdayMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-28T15:00:00Z') })).toBe(
		false,
	);

	const saturdayMatch = matchMapVehicleReading({ dayType: 'saturday' }, () => 3, 'America/Toronto');
	expect(saturdayMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-28T15:00:00Z') })).toBe(
		true,
	);
	expect(saturdayMatch({ ...reading, reported_utc: isoUtc().parse('2026-11-29T15:00:00Z') })).toBe(
		false,
	);
});
