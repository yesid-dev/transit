import type { Vehicle } from '#lib/schemas/vehicles.ts';
import { parseFrameTimeBand } from '#lib/site/frameState.ts';

export const MAP_TIME_BANDS = [
	{ id: 'overnight', from: 0, to: 5, en: 'Overnight', fr: 'Nuit' },
	{ id: 'morning', from: 5, to: 9, en: 'Morning', fr: 'Matin' },
	{ id: 'midday', from: 9, to: 15, en: 'Midday', fr: 'Milieu de journée' },
	{ id: 'afternoon', from: 15, to: 19, en: 'Afternoon', fr: 'Après-midi' },
	{ id: 'evening', from: 19, to: 24, en: 'Evening', fr: 'Soirée' },
] as const;

export const MAP_DAY_TYPES = [
	{ id: 'weekday', en: 'Weekdays', fr: 'Semaine' },
	{ id: 'weekend', en: 'Weekends', fr: 'Fins de semaine' },
] as const;

export const ALL_MAP_DAY_TYPES = ['weekday', 'weekend', 'saturday', 'sunday'] as const;

export type MapTimeBand = (typeof MAP_TIME_BANDS)[number]['id'];
export type MapTimeChoice = MapTimeBand | `${number}-${number}`;
export type MapDayType = (typeof ALL_MAP_DAY_TYPES)[number];

export interface MapReadingFilters {
	readonly vehicleType?: number;
	readonly direction?: 0 | 1;
}

export interface MapRecordCuts {
	readonly dayType?: MapDayType;
	readonly timeBand?: MapTimeBand;
	readonly customHours?: readonly [number, number];
	readonly hours?: readonly [number, number];
}

export const MAP_READING_KEYS = ['vehicleType', 'mapDirection', 'route_type'] as const;

export function readMapDayType(value: string | null): MapDayType | undefined {
	return ALL_MAP_DAY_TYPES.find((item) => item === value);
}

export function readMapTimeBand(value: string | null): MapTimeBand | undefined {
	return MAP_TIME_BANDS.find((item) => item.id === value)?.id;
}

export function readMapVehicleType(value: string | null): number | undefined {
	if (value === null || !/^\d{1,4}$/u.test(value)) return undefined;
	const type = Number(value);
	return type <= 1702 ? type : undefined;
}

export function readMapHours(
	from: string | null,
	to: string | null,
): readonly [number, number] | undefined {
	if (from === null || to === null || !/^\d{1,2}$/u.test(from) || !/^\d{1,2}$/u.test(to))
		return undefined;
	const start = Number(from);
	const end = Number(to);
	return start < 24 && end <= 24 && start !== end ? [start, end] : undefined;
}

export function readMapCustomHours(value: string | null): readonly [number, number] | undefined {
	if (!value) return undefined;
	const [from, to, extra] = value.split('-');
	return extra === undefined ? readMapHours(from ?? null, to ?? null) : undefined;
}

export function mapReadingHours(
	timeOfDay: MapTimeChoice | undefined,
): readonly [number, number] | undefined {
	const band = MAP_TIME_BANDS.find((item) => item.id === timeOfDay);
	if (band) return [band.from, band.to];
	return readMapCustomHours(timeOfDay ?? null);
}

export function readMapRecordCuts(params: URLSearchParams): MapRecordCuts {
	const dayType = readMapDayType(params.get('day_type')) ?? readMapDayType(params.get('dayType'));
	const timeBand = parseFrameTimeBand(params) ?? readMapTimeBand(params.get('timeOfDay'));
	const customHours = timeBand ? undefined : readMapCustomHours(params.get('timeOfDay'));
	const hours = timeBand ? mapReadingHours(timeBand) : customHours;
	return {
		...(dayType ? { dayType } : {}),
		...(timeBand ? { timeBand } : {}),
		...(customHours ? { customHours } : {}),
		...(hours ? { hours } : {}),
	};
}

export function hasMapReadingFilters(filters?: MapReadingFilters): boolean {
	return filters?.vehicleType !== undefined || filters?.direction !== undefined;
}

export function readMapReadingFilters(params: URLSearchParams): MapReadingFilters | undefined {
	const vehicleType =
		readMapVehicleType(params.get('route_type')) ?? readMapVehicleType(params.get('vehicleType'));
	const rawDirection = params.get('mapDirection');
	const direction = rawDirection === '0' ? 0 : rawDirection === '1' ? 1 : undefined;
	const filters: MapReadingFilters = { vehicleType, direction };
	return hasMapReadingFilters(filters) ? filters : undefined;
}

/** Writes the canonical `route_type` (the rail's Mode); `vehicleType` is only read, from older links. */
export function writeMapReadingFilters(params: URLSearchParams, filters?: MapReadingFilters): void {
	if (filters?.vehicleType !== undefined) params.set('route_type', String(filters.vehicleType));
	if (filters?.direction !== undefined) params.set('mapDirection', String(filters.direction));
}

/** Readings chosen in the map's filter panel; the vehicle type belongs to the rail's Mode card. */
export function mapPanelReadingCount(filters?: MapReadingFilters): number {
	return Number(filters?.direction !== undefined);
}

export function matchMapVehicleReading(
	filters: MapReadingFilters,
	routeType: (id: string) => number | null | undefined,
): (vehicle: Vehicle) => boolean {
	return (vehicle) => {
		if (
			filters.vehicleType !== undefined &&
			(vehicle.route_type ?? (vehicle.route ? routeType(vehicle.route) : undefined)) !==
				filters.vehicleType
		)
			return false;
		if (filters.direction !== undefined && vehicle.direction_id !== filters.direction) return false;
		return true;
	};
}
