import { describe, expect, it } from 'vitest';
import {
	captureNetwork,
	captureTrips,
	captureVehicles,
	routeTypeMap,
	vehicleRouteType,
} from './captureProjection';
import {
	captureDisplayState,
	captureSnapshotSchema,
	captureTripScopeSchema,
	feedState,
	type CaptureFeed,
} from './captureSnapshot';

const captured = '2026-11-23T16:30:00Z';
const now = Date.parse(captured);
const health = {
	captured_at: captured,
	source_at: captured,
	fresh_for_seconds: 60,
	source_lag_seconds: 0,
	read_failed: false,
};

function position(id: string, route: string, delay: number, routeType?: number) {
	return {
		id,
		vehicle_id: id,
		trip_id: `trip-${id}`,
		start_date: null,
		start_time: null,
		route_id: route,
		direction_id: null,
		latitude: 45,
		longitude: -73,
		bearing: null,
		speed_mps: null,
		stop_id: null,
		stop_sequence: null,
		status: 1,
		occupancy: 0,
		occupancy_percentage: null,
		observed_at: captured,
		delay,
		...(routeType === undefined ? {} : { route_type: routeType }),
	};
}

const silent = (trip: string, route: string, routeType?: number) => ({
	trip_id: trip,
	route_id: route,
	direction_id: 0,
	departure: { service_seconds: 43200, local_time: '12:00' },
	silent_since: null,
	silent_for_seconds: 600,
	...(routeType === undefined ? {} : { route_type: routeType }),
});

// Two buses (one late) and one light-rail train, with per-type trip totals.
const typed = captureSnapshotSchema.parse({
	version: 2,
	city: 'demo',
	published_at: captured,
	stable_vehicle_ids: true,
	feeds: {
		positions: { ...health, family: 'vehicle_positions' },
		predictions: { ...health, family: 'trip_updates' },
	},
	vehicle_positions: [
		position('b1', '24', 0, 3),
		position('b2', '51', 600, 3),
		position('t1', 'L1', 0, 0),
	],
	alerts: null,
	scheduled_now: 9,
	non_responding: 3,
	cancelled_now: 1,
	non_responding_by_route: [
		{ route_id: '24', count: 2 },
		{ route_id: 'L1', count: 1 },
	],
	silent_trips: [silent('s1', '24', 3), silent('s2', '24', 3), silent('s3', 'L1', 0)],
	by_route_type: {
		'0': { scheduled_now: 2, non_responding: 1, cancelled_now: 0 },
		'3': { scheduled_now: 7, non_responding: 2, cancelled_now: 1 },
	},
});

it('carries each vehicle type through the vehicle projection', () => {
	expect(
		captureVehicles(typed, now).vehicles.map(({ id, route_type }) => [id, route_type]),
	).toEqual([
		['b1', 3],
		['b2', 3],
		['t1', 0],
	]);
});

it('reads one vehicle type: its vehicles, delays and trip totals', () => {
	const bus = captureNetwork(typed, now, undefined, { routeType: 3 });
	expect(bus.vehicles_in_service).toBe(2);
	expect(bus.status_dist).toEqual({ on_time: 1, early: 0, late: 1, unknown: 0 });
	expect(bus.on_time_pct).toBe(50);
	expect(bus.delay_p90_min).toBe(9);
	expect([bus.scheduled_now, bus.non_responding, bus.cancelled_now]).toEqual([7, 2, 1]);
	expect(bus.non_responding_by_route).toEqual([{ route_id: '24', count: 2 }]);
	expect(bus.silent_trips?.map(({ trip_id }) => trip_id)).toEqual(['s1', 's2']);

	const rail = captureNetwork(typed, now, undefined, { routeType: 0 });
	expect(rail.vehicles_in_service).toBe(1);
	expect([rail.scheduled_now, rail.non_responding]).toEqual([2, 1]);
	expect(rail.non_responding_by_route).toEqual([{ route_id: 'L1', count: 1 }]);

	// A type with no trip under way reads zero rather than the city's totals.
	const ferry = captureNetwork(typed, now, undefined, { routeType: 4 });
	expect([ferry.vehicles_in_service, ferry.scheduled_now, ferry.non_responding]).toEqual([0, 0, 0]);
	expect(ferry.coverage_pct).toBeNull();
	expect(ferry.silent_trips).toEqual([]);

	// Without a type, the city's totals are unchanged.
	expect(captureNetwork(typed, now)).toMatchObject({ vehicles_in_service: 3, scheduled_now: 9 });
});

it('places an older capture by line and leaves its per-type trip totals unknown', () => {
	const older = captureSnapshotSchema.parse({
		...typed,
		vehicle_positions: [
			position('b1', '24', 0),
			position('b2', '51', 600),
			position('t1', 'L1', 0),
		],
		silent_trips: [silent('s1', '24'), silent('s3', 'L1')],
		by_route_type: undefined,
	});
	const lines = routeTypeMap([
		{ id: '24', type: 3 },
		{ id: '51', type: 3 },
		{ id: 'L1', type: 0 },
	]);
	const bus = captureNetwork(older, now, undefined, { routeType: 3, routeTypesById: lines });
	expect(bus.vehicles_in_service).toBe(2);
	expect(bus.scheduled_now).toBeNull();
	expect(bus.non_responding).toBeNull();
	expect(bus.silent_trips).toBeNull();
	expect(vehicleRouteType({ route: 'L1' }, lines)).toBe(0);
	expect(vehicleRouteType({ route: 'L1', route_type: 3 }, lines)).toBe(3);
	expect(vehicleRouteType({ route: null }, lines)).toBeNull();
});

describe('captureProjection gating matches the earlier capture states', () => {
	const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
	const cases: {
		name: string;
		overrides: Partial<CaptureFeed>;
		old: ReturnType<typeof feedState>;
		isLive: boolean;
	}[] = [
		{
			name: 'captured in the future',
			overrides: { captured_at: ago(-600), source_at: ago(-600) },
			old: 'unknown',
			isLive: false,
		},
		{
			name: 'late',
			overrides: { captured_at: ago(900), source_at: ago(900) },
			old: 'stale',
			isLive: false,
		},
		{
			name: 'late and unread',
			overrides: { captured_at: ago(900), source_at: ago(900), read_failed: true },
			old: 'stale',
			isLive: false,
		},
		{
			name: 'current but unread',
			overrides: { read_failed: true },
			old: 'refresh_unavailable',
			isLive: false,
		},
		{ name: 'current', overrides: {}, old: 'live', isLive: true },
	];

	it.each(cases)(
		'gates usable delays and network silent totals on $name feeds',
		({ overrides, old, isLive }) => {
			const snapshot = captureSnapshotSchema.parse({
				...typed,
				feeds: {
					positions: { ...typed.feeds.positions!, expected_every_seconds: 30 },
					predictions: { ...typed.feeds.predictions!, ...overrides },
				},
			});
			expect(feedState(snapshot.feeds.predictions, now)).toBe(old);
			expect(
				captureDisplayState(snapshot.feeds.predictions, now, snapshot.published_at) === 'live',
			).toBe(isLive);

			const vehicles = captureVehicles(snapshot, now);
			expect(vehicles.vehicles[0]?.delay_min).toBe(isLive ? 0 : null);

			const network = captureNetwork(snapshot, now, vehicles);
			expect(network.scheduled_now).toBe(isLive ? 9 : null);
			expect(network.non_responding).toBe(isLive ? 3 : null);

			const tripReport = captureTripScopeSchema.parse({
				version: 2,
				city: 'demo',
				feed: { ...typed.feeds.predictions!, ...overrides },
				trip_updates: [
					{
						trip_id: 't1',
						route_id: '24',
						direction_id: 0,
						start_date: null,
						start_time: '12:00:00',
						relationship: 0,
						delay: 180,
						stops: [
							{
								stop_id: 'S1',
								sequence: 1,
								arrival: null,
								departure: Math.floor((now + 300_000) / 1000),
								arrival_delay: null,
								departure_delay: 180,
								relationship: 0,
							},
						],
					},
				],
			});
			expect(captureTrips(tripReport, now).trips.t1?.delay_min).toBe(isLive ? 3 : null);
		},
	);
});

it('keeps room-on-board codes past the five levels and the share, instead of dropping them', () => {
	const occupied = (id: string, occupancy: number | null, occupancy_percentage: number | null) => ({
		...position(id, '24', 0, 3),
		occupancy,
		occupancy_percentage,
	});
	const vehicles = captureVehicles(
		captureSnapshotSchema.parse({
			...typed,
			vehicle_positions: [
				occupied('full', 5, null),
				occupied('closed', 6, null),
				occupied('nodata', 7, null),
				occupied('unboardable', 8, null),
				occupied('share', null, 64),
			],
		}),
		now,
	).vehicles.map(({ id, occupancy, occupancy_state, occupancy_percentage }) => [
		id,
		occupancy,
		occupancy_state,
		occupancy_percentage,
	]);
	expect(vehicles).toEqual([
		['full', 'full', null, null],
		['closed', null, 'not_accepting', null],
		['nodata', null, 'no_data', null],
		['unboardable', null, 'not_boardable', null],
		['share', null, null, 64],
	]);
});
