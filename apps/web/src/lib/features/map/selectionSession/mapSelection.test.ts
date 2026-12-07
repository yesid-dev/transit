import { describe, expect, it } from 'vitest';
import { buildLiveIndex } from '#lib/live/index.ts';
import type { Alert, IsoUtc, RouteFile, StopIndexEntry, Vehicle } from '#lib/schemas/index.ts';
import { resolveMapSelection, sameNullableSelection, sameSelection } from './mapSelection';
import { defined } from '../../../../tests/defined.ts';

const utc = (value: string) => value as IsoUtc;

const vehicles: Vehicle[] = [
	{
		id: 'veh-1',
		lat: 45.5,
		lon: -73.6,
		status: 'late',
		updated_utc: utc('2026-06-15T00:00:00Z'),
		route: '24',
		trip: 'trip-24-a',
		next_stop: 'stop-2',
		bearing: 90,
		delay_min: 4,
		occupancy: 'standing',
	},
	{
		id: 'veh-2',
		lat: 45.51,
		lon: -73.61,
		status: 'on_time',
		updated_utc: utc('2026-06-15T00:00:00Z'),
		route: '24',
		trip: 'trip-24-b',
		next_stop: 'stop-2',
		bearing: null,
		delay_min: 0,
		occupancy: 'many_seats',
	},
];

const stops: StopIndexEntry[] = [
	{ id: 'stop-1', name: 'Sherbrooke / Saint-Denis', code: '52618', lat: 45.51, lon: -73.57 },
	{ id: 'stop-2', name: 'Mont-Royal / Saint-Laurent', code: '53110', lat: 45.52, lon: -73.58 },
	{ id: 'stop-3', name: 'Van Horne / Rockland', code: '57191', lat: 45.53, lon: -73.59 },
];

const alerts: Alert[] = [
	{
		id: 'route-alert',
		severity: 'high',
		header_key: 'Detour on route 24',
		header_text: 'Detour on route 24',
		routes: ['24'],
		stops: [],
	},
	{
		id: 'stop-alert',
		severity: 'watch',
		header_key: 'Stop moved',
		header_text: 'Stop moved',
		routes: [],
		stops: ['stop-1', 'stop-2'],
	},
];
const routes: RouteFile[] = [
	{
		generated_utc: utc('2026-06-15T00:00:00Z'),
		id: '24',
		long: 'Sherbrooke',
		directions: [
			{
				dir: 0,
				headsign: 'East',
				shape: null,
				stops: [
					{ id: 'stop-1', seq: 1, name: 'Sherbrooke / Saint-Denis' },
					{ id: 'stop-2', seq: 2, name: 'Mont-Royal / Saint-Laurent' },
					{ id: 'stop-3', seq: 3, name: 'Van Horne / Rockland' },
				],
			},
			{
				dir: 1,
				headsign: 'West',
				shape: null,
				stops: [
					{ id: 'stop-3', seq: 1, name: 'Van Horne / Rockland' },
					{ id: 'stop-2', seq: 2, name: 'Mont-Royal / Saint-Laurent' },
					{ id: 'stop-1', seq: 3, name: 'Sherbrooke / Saint-Denis' },
				],
			},
		],
	},
];
const routeWithVariants: RouteFile = {
	generated_utc: utc('2026-06-15T00:00:00Z'),
	id: '24',
	long: 'Sherbrooke',
	directions: [
		{
			dir: 0,
			headsign: 'Ouest',
			shape: null,
			stops: [
				{ id: '52819', seq: 1, name: 'Montgomery / Sherbrooke' },
				{ id: '51243', seq: 47, name: 'Station Villa-Maria (Décarie / de Monkland)' },
			],
		},
		{
			dir: 0,
			headsign: 'Ouest destination Station Sherbrooke',
			shape: null,
			stops: [
				{ id: '52819', seq: 1, name: 'Montgomery / Sherbrooke' },
				{ id: '52508', seq: 13, name: 'Station Sherbrooke (Édicule Est )' },
			],
		},
		{
			dir: 1,
			headsign: 'Est',
			shape: null,
			stops: [
				{ id: '51241', seq: 1, name: 'Station Villa-Maria' },
				{ id: '52819', seq: 47, name: 'Montgomery / Sherbrooke' },
			],
		},
	],
};
const index = buildLiveIndex({
	vehicles: { generated_utc: utc('2026-06-15T00:00:00Z'), vehicles },
	trips: {
		generated_utc: utc('2026-06-15T00:00:00Z'),
		trips: {
			'trip-24-a': {
				status: 'late',
				route: '24',
				delay_min: 4,
				stops: [
					{ stop: 'stop-2', eta_utc: utc('2026-06-15T00:06:00Z'), delay_min: 4 },
					{ stop: 'stop-3', eta_utc: utc('2026-06-15T00:16:00Z'), delay_min: 5 },
				],
			},
		},
	},
	stopDepartures: {
		generated_utc: utc('2026-06-15T00:00:00Z'),
		stops: {
			'stop-1': [
				{ route: '24', trip: 'trip-24-a', eta_utc: utc('2026-06-15T00:06:00Z'), delay_min: 4 },
				{ route: '55', trip: 'trip-55-a', eta_utc: utc('2026-06-15T00:16:00Z'), delay_min: 0 },
			],
		},
	},
});

describe('resolveMapSelection', () => {
	it.each([null, undefined, ''])(
		'treats missing next_stop %s as unknown while retaining trip ETAs',
		(next_stop) => {
			const changedIndex = {
				...index,
				byVehicleId: new Map(index.byVehicleId).set('veh-1', {
					...defined(vehicles[0]),
					next_stop,
				}),
			};
			const detail = resolveMapSelection(
				{ kind: 'vehicle', id: 'veh-1' },
				{
					index: changedIndex,
					stops,
					alerts,
					routes,
				},
			);
			expect(detail).toMatchObject({
				kind: 'vehicle',
				nextStop: null,
				nextStopAbsence: 'not-reported',
			});
			if (detail?.kind !== 'vehicle') throw new Error('expected vehicle detail');
			expect(detail.nextStops.map((stop) => [stop.id, stop.etaUtc])).toEqual([
				['stop-2', '2026-06-15T00:06:00Z'],
				['stop-3', '2026-06-15T00:16:00Z'],
			]);
		},
	);

	it('returns full vehicle state with trip and route/next-stop alerts', () => {
		const detail = resolveMapSelection(
			{ kind: 'vehicle', id: 'veh-1' },
			{ index, stops, alerts, routes },
		);

		expect(detail).toMatchObject({
			kind: 'vehicle',
			id: 'veh-1',
			title: 'Route 24',
			vehicle: { status: 'late', occupancy: 'standing', delay_min: 4 },
			trip: { route: '24', delay_min: 4 },
			route: { id: '24', long: 'Sherbrooke' },
			routeDirection: { dir: 0, headsign: 'East' },
			routeDirectionVariant: { dir: 0, headsign: 'East' },
			nextStop: { id: 'stop-2', name: 'Mont-Royal / Saint-Laurent' },
		});
		if (detail?.kind !== 'vehicle') throw new Error('expected vehicle detail');
		expect(detail.pastStops.map((stop) => stop.id)).toEqual(['stop-1']);
		expect(detail.nextStops.map((stop) => stop.id)).toEqual(['stop-2', 'stop-3']);
		expect(detail?.alerts?.map((alert) => alert.id)).toEqual(['route-alert', 'stop-alert']);
	});

	it('preserves unknown alert availability instead of turning it into a healthy empty list', () => {
		const unknown = resolveMapSelection({ kind: 'vehicle', id: 'veh-1' }, { index, stops, routes });
		const knownEmpty = resolveMapSelection(
			{ kind: 'vehicle', id: 'veh-1' },
			{ index, stops, routes, alerts: [] },
		);

		expect(unknown?.alerts).toBeNull();
		expect(knownEmpty?.alerts).toEqual([]);
	});

	it('keeps the stable route variant key when a vehicle sits on a duplicate direction id', () => {
		const duplicateIndex = buildLiveIndex({
			vehicles: {
				generated_utc: utc('2026-06-15T00:00:00Z'),
				vehicles: [
					{
						id: 'dup-vehicle',
						lat: 45.5,
						lon: -73.6,
						status: 'on_time',
						updated_utc: utc('2026-06-15T00:00:00Z'),
						route: '24',
						trip: 'dup-trip',
						next_stop: '52508',
						bearing: 90,
						delay_min: 0,
						occupancy: 'many_seats',
					},
				],
			},
			trips: {
				generated_utc: utc('2026-06-15T00:00:00Z'),
				trips: {
					'dup-trip': {
						status: 'on_time',
						route: '24',
						delay_min: 0,
						stops: [
							{ stop: '52819', eta_utc: utc('2026-06-15T00:06:00Z'), delay_min: 0 },
							{ stop: '52508', eta_utc: utc('2026-06-15T00:16:00Z'), delay_min: 0 },
						],
					},
				},
			},
			stopDepartures: { generated_utc: utc('2026-06-15T00:00:00Z'), stops: {} },
		});
		const routeDetail = resolveMapSelection(
			{ kind: 'route', id: '24' },
			{ index: duplicateIndex, stops, alerts, routes: [routeWithVariants] },
		);
		expect(routeDetail?.kind).toBe('route');
		if (routeDetail?.kind !== 'route') throw new Error('expected route detail');

		const vehicleDetail = resolveMapSelection(
			{ kind: 'vehicle', id: 'dup-vehicle' },
			{ index: duplicateIndex, stops, alerts, routes: [routeWithVariants] },
		);
		expect(vehicleDetail?.kind).toBe('vehicle');
		if (vehicleDetail?.kind !== 'vehicle') throw new Error('expected vehicle detail');

		expect(vehicleDetail.routeDirectionVariant?.key).toBe(routeDetail.directions[1]?.variantKey);
		expect(vehicleDetail.routeDirectionVariant?.label).toBe(
			'toward Station Sherbrooke (Édicule Est )',
		);
	});

	it('returns stop detail with live departures, approaching vehicles, and stop alerts', () => {
		const detail = resolveMapSelection({ kind: 'stop', id: 'stop-1' }, { index, stops, alerts });
		expect(detail?.kind).toBe('stop');
		if (detail?.kind !== 'stop') throw new Error('expected stop detail');

		expect(detail).toMatchObject({
			kind: 'stop',
			id: 'stop-1',
			title: 'Sherbrooke / Saint-Denis',
			stop: { code: '52618' },
		});
		expect(detail.departures).toHaveLength(2);
		expect(detail.vehicles.map((vehicle) => vehicle.id)).toEqual([]);
		expect(detail.alerts?.map((alert) => alert.id)).toEqual(['stop-alert']);
	});

	it('returns route detail with selected direction, live vehicles, and route alerts', () => {
		const detail = resolveMapSelection(
			{ kind: 'route', id: '24', direction: 0 },
			{ index, stops, alerts, routes },
		);

		expect(detail).toMatchObject({
			kind: 'route',
			id: '24',
			title: 'Route 24',
			route: { long: 'Sherbrooke' },
			direction: { dir: 0, headsign: 'East' },
		});
		if (detail?.kind !== 'route') throw new Error('expected route detail');
		expect(detail?.alerts?.map((alert) => alert.id)).toEqual(['route-alert']);
		expect(detail?.vehicles.map((vehicle) => vehicle.id)).toEqual(['veh-1', 'veh-2']);
		expect(detail.directions).toHaveLength(1);
		expect(detail.directions[0]?.stops.map((stop) => stop.id)).toEqual([
			'stop-1',
			'stop-2',
			'stop-3',
		]);
	});

	it('distinguishes duplicate route direction variants with rider-facing terminal labels', () => {
		const detail = resolveMapSelection(
			{ kind: 'route', id: '24' },
			{ index, stops, alerts, routes: [routeWithVariants] },
		);
		expect(detail?.kind).toBe('route');
		if (detail?.kind !== 'route') throw new Error('expected route detail');

		const directionSummaries = detail.directions.map((direction) => ({
			variantKey: (direction as { variantKey?: string }).variantKey,
			label: (direction as { label?: string }).label,
			headsign: direction.headsign,
		}));

		expect(new Set(directionSummaries.map((direction) => direction.variantKey)).size).toBe(3);
		expect(directionSummaries.map((direction) => direction.label)).toEqual([
			'toward Station Villa-Maria (Décarie / de Monkland)',
			'toward Station Sherbrooke (Édicule Est )',
			'toward Montgomery / Sherbrooke',
		]);

		const selected = resolveMapSelection(
			{ kind: 'route', id: '24', variantKey: defined(directionSummaries[1]).variantKey } as never,
			{ index, stops, alerts, routes: [routeWithVariants] },
		);
		expect(selected?.kind).toBe('route');
		if (selected?.kind !== 'route') throw new Error('expected selected route detail');

		expect(selected.directions).toHaveLength(1);
		expect((selected.directions[0] as { variantKey?: string }).variantKey).toBe(
			defined(directionSummaries[1]).variantKey,
		);
		expect(selected.directions[0]?.stops.map((stop) => stop.id)).toEqual(['52819', '52508']);
	});

	it.each([
		['en', ['West', 'East', 'North', 'South']],
		['fr', ['Ouest', 'Est', 'Nord', 'Sud']],
	] as const)('localizes bare cardinal direction labels in %s', (locale, expected) => {
		const routeWithBareCardinals: RouteFile = {
			generated_utc: utc('2026-06-15T00:00:00Z'),
			id: '999',
			long: 'Cardinal test',
			directions: [
				{ dir: 0, headsign: 'Ouest', shape: null, stops: [] },
				{ dir: 1, headsign: 'Est', shape: null, stops: [] },
				{ dir: 2, headsign: 'Nord', shape: null, stops: [] },
				{ dir: 3, headsign: 'Sud', shape: null, stops: [] },
			],
		};

		const detail = resolveMapSelection(
			{ kind: 'route', id: '999' },
			{ index, stops, alerts, routes: [routeWithBareCardinals], locale },
		);

		expect(detail?.kind).toBe('route');
		if (detail?.kind !== 'route') throw new Error('expected route detail');
		expect(detail.directions.map((direction) => [direction.label, direction.headsign])).toEqual(
			expected.map((label) => [label, label]),
		);
	});

	it('localizes synthesized terminal labels without changing direction identity or stop names', () => {
		const selection = { kind: 'route', id: '24' } as const;
		const english = resolveMapSelection(selection, { index, stops, routes, locale: 'en' });
		const french = resolveMapSelection(selection, { index, stops, routes, locale: 'fr' });
		if (english?.kind !== 'route' || french?.kind !== 'route')
			throw new Error('expected route details');
		expect(french.directions.map((d) => d.label)).toEqual([
			'vers Van Horne / Rockland',
			'vers Sherbrooke / Saint-Denis',
		]);
		expect(french.directions.map((d) => [d.variantKey, d.stops, d.labelInferred])).toEqual(
			english.directions.map((d) => [d.variantKey, d.stops, d.labelInferred]),
		);
	});

	it('preserves optional display label on a resolved vehicle selection while keeping id unchanged', () => {
		const labelledIndex = {
			...index,
			byVehicleId: new Map(index.byVehicleId).set('veh-1', { ...vehicles[0]!, label: '2204' }),
		};
		const detail = resolveMapSelection(
			{ kind: 'vehicle', id: 'veh-1' },
			{ index: labelledIndex, stops, alerts, routes },
		);
		expect(detail).toMatchObject({
			kind: 'vehicle',
			id: 'veh-1',
			vehicle: { id: 'veh-1', label: '2204' },
		});
	});
});

describe('sameSelection / sameNullableSelection', () => {
	it('same kind+id are equal (point entities)', () => {
		expect(sameSelection({ kind: 'vehicle', id: 'a' }, { kind: 'vehicle', id: 'a' })).toBe(true);
		expect(sameSelection({ kind: 'stop', id: 's1' }, { kind: 'stop', id: 's1' })).toBe(true);
	});
	it('different kind or id are not equal', () => {
		expect(sameSelection({ kind: 'vehicle', id: 'a' }, { kind: 'stop', id: 'a' })).toBe(false);
		expect(sameSelection({ kind: 'vehicle', id: 'a' }, { kind: 'vehicle', id: 'b' })).toBe(false);
	});
	it('routes compare direction + variant', () => {
		expect(sameSelection({ kind: 'route', id: '24' }, { kind: 'route', id: '24' })).toBe(true);
		expect(
			sameSelection(
				{ kind: 'route', id: '24', direction: 0 },
				{ kind: 'route', id: '24', direction: 1 },
			),
		).toBe(false);
		expect(
			sameSelection(
				{ kind: 'route', id: '24', variantKey: 'a' },
				{ kind: 'route', id: '24', variantKey: 'b' },
			),
		).toBe(false);
	});
	it('treats missing direction/variant as null (equal)', () => {
		expect(
			sameSelection({ kind: 'route', id: '24', direction: null }, { kind: 'route', id: '24' }),
		).toBe(true);
	});
	it('sameNullableSelection: two nulls equal, one null not', () => {
		expect(sameNullableSelection(null, null)).toBe(true);
		expect(sameNullableSelection({ kind: 'vehicle', id: 'a' }, null)).toBe(false);
		expect(sameNullableSelection(null, { kind: 'vehicle', id: 'a' })).toBe(false);
		expect(sameNullableSelection({ kind: 'vehicle', id: 'a' }, { kind: 'vehicle', id: 'a' })).toBe(
			true,
		);
	});
});
