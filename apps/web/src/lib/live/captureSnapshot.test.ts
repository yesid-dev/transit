import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
	captureDepartures,
	captureNetwork,
	captureTrips,
	captureVehicles,
} from './captureProjection';
import { parseCityId } from '#lib/engine/cityId.ts';
import { selectLivePulse } from '#lib/features/home/homePulse.ts';
import { tripIdSchema, vehicleIdSchema } from '#lib/schemas/types.ts';
import {
	captureDisplayState,
	captureSourceStale,
	captureSnapshotSchema,
	captureTripScopeSchema,
	feedState,
	fetchCaptureSnapshot,
	fetchCaptureTripScope,
	CaptureScopeRefreshing,
} from './captureSnapshot';
import { configureV1Runtime } from './runtime';
import { defined } from '../../tests/defined.ts';

const env = vi.hoisted(() => ({ browser: true }));
vi.mock('$app/env', () => env);

const DEMO = parseCityId('demo');
const TRIP_1 = tripIdSchema().parse('trip-1');
const captured = '2026-11-23T16:30:00Z';
const now = Date.parse(captured);
const health = {
	captured_at: captured,
	source_at: captured,
	fresh_for_seconds: 60,
	source_lag_seconds: 0,
	read_failed: false,
};
const snapshot = captureSnapshotSchema.parse({
	version: 2,
	city: 'demo',
	published_at: captured,
	stable_vehicle_ids: true,
	feeds: {
		positions: { ...health, family: 'vehicle_positions' },
		predictions: { ...health, family: 'trip_updates' },
	},
	vehicle_positions: [
		{
			id: 'report',
			vehicle_id: '40001',
			trip_id: 'trip-1',
			start_date: null,
			start_time: null,
			route_id: '24',
			direction_id: null,
			latitude: 45,
			longitude: -73,
			bearing: null,
			speed_mps: null,
			stop_id: 'stop-1',
			stop_sequence: 1,
			status: 1,
			occupancy: 0,
			occupancy_percentage: null,
			observed_at: captured,
			delay: 0,
		},
	],
	alerts: null,
});
const scoped = captureTripScopeSchema.parse({
	version: 2,
	city: 'demo',
	feed: { ...health, family: 'trip_updates' },
	trip_updates: [
		{
			trip_id: 'trip-1',
			route_id: '24',
			direction_id: null,
			start_date: null,
			start_time: null,
			relationship: 0,
			delay: 0,
			stops: [
				{
					stop_id: 'stop-1',
					sequence: 1,
					arrival: null,
					departure: now / 1000 + 300,
					arrival_delay: null,
					departure_delay: 0,
					relationship: 0,
				},
			],
		},
	],
});

describe('capture-backed Live projection', () => {
	it('retains optional timetable values in live trip scopes', () => {
		const trip = defined(scoped.trip_updates[0], 'the trip report');
		const update = {
			...trip,
			trip_headsign: 'Terminus Est',
			stops: [
				{
					...trip.stops[0],
					scheduled_arrival: null,
					scheduled_departure: now / 1000 + 300,
				},
			],
		};
		expect(
			captureTripScopeSchema.parse({ ...scoped, trip_updates: [update] }).trip_updates,
		).toEqual([update]);
		expect(captureTripScopeSchema.parse(scoped)).toEqual(scoped);
	});

	it('reads when the source was last asked and how it failed, and works without either', () => {
		const attempted = new Date(now - 20_000).toISOString();
		const feed = { ...scoped.feed, attempted_at: attempted, attempt_failure: 'source_unreadable' };
		expect(captureTripScopeSchema.parse({ ...scoped, feed }).feed).toMatchObject({
			attempted_at: attempted,
			attempt_failure: 'source_unreadable',
		});
		const unknown = captureTripScopeSchema.parse({
			...scoped,
			feed: { ...scoped.feed, attempted_at: 'not a time', attempt_failure: 'something_new' },
		}).feed;
		expect(unknown.attempted_at).toBeUndefined();
		expect(unknown.attempt_failure).toBeUndefined();
		expect(captureTripScopeSchema.parse(scoped).feed.attempt_failure).toBeUndefined();
	});

	it('carries the timetable first departure to the trip, and none from an older publication', () => {
		const trip = defined(scoped.trip_updates[0], 'the trip report');
		const start = now / 1000 - 600;
		const update = { ...trip, scheduled_start: start, scheduled_origin: 'stop-0' };
		const parsed = captureTripScopeSchema.parse({ ...scoped, trip_updates: [update] });
		expect(captureTrips(parsed, now).trips[trip.trip_id]?.first_departure).toEqual({
			stop: 'stop-0',
			departure: start,
		});
		expect(
			defined(captureTrips(scoped, now).trips[trip.trip_id], 'the older trip').first_departure,
		).toBeUndefined();
	});

	it('forwards optional vehicle display label from live snapshots and omits it when absent', () => {
		const [base] = snapshot.vehicle_positions!;
		const labelled = captureSnapshotSchema.parse({
			...snapshot,
			vehicle_positions: [{ ...base!, vehicle_id: 'veh-uuid-1', label: '2204' }, base!],
		});
		const projected = captureVehicles(labelled, now).vehicles;
		expect(projected[0]).toMatchObject({ id: 'veh-uuid-1', label: '2204' });
		expect(projected[1]?.id).toBe('40001');
		expect('label' in (projected[1] ?? {})).toBe(false);
	});

	it('projects optional silent rows and evidence while the prior reader drops added facts', () => {
		const current = {
			...snapshot,
			scheduled_now: 20,
			non_responding: 1,
			feeds: {
				...snapshot.feeds,
				positions: {
					...defined(snapshot.feeds.positions),
					expected_every_seconds: 20,
					bytes: 1280,
				},
			},
			schedule: { captured_at: null, effective_date: '2026-11-23', bytes: 123456 },
			silent_trips: [
				{
					trip_id: 'silent',
					route_id: '24',
					direction_id: 0,
					departure: { service_seconds: 90000, local_time: '01:00' },
					silent_since: null,
					silent_for_seconds: 900,
				},
			],
		};
		const previousReader = captureSnapshotSchema
			.omit({ schedule: true, silent_trips: true })
			.extend({
				feeds: z.record(
					z.string(),
					captureTripScopeSchema.shape.feed.omit({
						expected_every_seconds: true,
						bytes: true,
					}),
				),
			});
		const { schedule, silent_trips, ...previous } = current;
		expect(previousReader.parse(current)).toEqual({ ...previous, feeds: snapshot.feeds });
		const measured = captureNetwork(captureSnapshotSchema.parse(current), now);
		expect(measured).toMatchObject({ silent_trips, schedule });
		expect(measured.captureFeed).toMatchObject({ expected_every_seconds: 20, bytes: 1280 });
		expect(captureNetwork(previousReader.parse(current), now)).toMatchObject({
			silent_trips: null,
			schedule: null,
			non_responding: 1,
		});
		expect(captureNetwork(current, now + 60_000)).toMatchObject({ silent_trips: null, schedule });
		expect(
			captureNetwork({ ...current, silent_trips: [], non_responding: 0 }, now).silent_trips,
		).toEqual([]);
	});

	it('accepts both publisher versions and preserves the measured pair, including zero', () => {
		const current = {
			...snapshot,
			scheduled_now: 1306,
			non_responding: 0,
			non_responding_by_route: [],
			cancelled_now: 2,
		};
		const previousReader = captureSnapshotSchema.pick({
			version: true,
			city: true,
			published_at: true,
			stable_vehicle_ids: true,
			feeds: true,
			vehicle_positions: true,
			alerts: true,
		});
		expect(previousReader.parse(current)).toEqual(snapshot);
		const old = captureNetwork(captureSnapshotSchema.parse(snapshot), now);
		expect(old).toMatchObject({ non_responding: null, scheduled_now: null });
		const measured = captureNetwork(captureSnapshotSchema.parse(current), now);
		expect(measured).toMatchObject({
			scheduled_now: 1306,
			non_responding: 0,
			non_responding_by_route: [],
			cancelled_now: 2,
		});
		expect(selectLivePulse(measured, 'en')?.silentReading).toEqual({
			value: '0',
			detail: 'of 1,306 trips scheduled now',
		});
		expect(selectLivePulse(old, 'en')?.silentReading).toBeUndefined();
		expect(captureNetwork({ ...current, scheduled_now: null }, now).non_responding).toBeNull();
		expect(captureNetwork(current, now + 60_000).scheduled_now).toBeNull();
	});

	it('keeps no capture, unsupported capabilities and stale capture separate', () => {
		const feed = defined(snapshot.feeds.positions, 'the positions feed');
		expect(feedState(undefined, now)).toBe('not_tracked');
		expect(feedState({ ...feed, captured_at: null }, now)).toBe('no_live_data');
		expect(feedState(feed, now + 59_999)).toBe('live');
		expect(feedState(feed, now + 60_000)).toBe('stale');
	});

	it('judges a vehicle capture when published, and the publication when received', () => {
		const vehicles = {
			family: 'vehicle_positions' as const,
			captured_at: captured,
			source_at: captured,
			fresh_for_seconds: 60,
			source_lag_seconds: 0,
			read_failed: false,
			expected_every_seconds: 20,
		};
		const at = (seconds: number) => new Date(now + seconds * 1_000).toISOString();
		// A skipped capture, then a publication that waited its round: 30 s + 25 s, both normal.
		expect(captureDisplayState(vehicles, now + 70_000, at(30))).toBe('live');
		// Without the publication time the same 70 s reads as three missed captures.
		expect(captureDisplayState(vehicles, now + 70_000)).toBe('stale');
		// Three captures missed before publication, or a publication three rounds old, is late.
		expect(captureDisplayState(vehicles, now + 65_000, at(61))).toBe('stale');
		expect(captureDisplayState(vehicles, now + 72_000, at(10))).toBe('stale');
		expect(captureDisplayState(vehicles, now + 20_000, at(-10))).toBe('unknown');

		// An upstream source timestamp frozen past three captures plus declared lag is stale even on a fresh capture.
		const lagged = { ...vehicles, source_lag_seconds: 60 };
		expect(captureSourceStale({ ...lagged, source_at: at(-120) })).toBe(false);
		expect(captureDisplayState({ ...lagged, source_at: at(-120) }, now + 10_000, at(5))).toBe(
			'live',
		);
		expect(captureSourceStale({ ...lagged, source_at: at(-121) })).toBe(true);
		expect(captureDisplayState({ ...lagged, source_at: at(-121) }, now + 10_000, at(5))).toBe(
			'stale',
		);
		expect(captureSourceStale({ ...vehicles, source_at: at(-61) })).toBe(true);
		expect(captureDisplayState({ ...vehicles, source_at: at(-61) }, now + 10_000, at(5))).toBe(
			'stale',
		);
		expect(captureSourceStale({ ...vehicles, source_at: null })).toBe(false);
		expect(captureDisplayState({ ...vehicles, source_at: null }, now + 10_000, at(5))).toBe('live');
		expect(captureDisplayState({ ...vehicles, source_at: at(20) }, now + 10_000, at(5))).toBe(
			'unknown',
		);
	});

	it('uses reported zero values and leaves an unsupported schedule denominator unknown', () => {
		const vehicles = captureVehicles(snapshot, now);
		expect(vehicles.vehicles[0]).toMatchObject({
			id: '40001',
			status: 'on_time',
			occupancy: 'empty',
			delay_min: 0,
		});
		expect(captureNetwork(snapshot, now)).toMatchObject({
			vehicles_in_service: 1,
			on_time_pct: 100,
			non_responding: null,
		});
		expect(
			captureNetwork(snapshot, now).delay_histogram?.find(({ lo_min }) => lo_min === 0),
		).toEqual({
			lo_min: 0,
			hi_min: 2,
			count: 1,
		});
		expect(captureDepartures(scoped, now).stops?.['stop-1']).toEqual([
			{
				route: '24',
				trip: 'trip-1',
				eta_utc: '2026-11-23T16:35:00.000Z',
				delay_min: 0,
				status: 'on_time',
			},
		]);
	});

	it('classifies vehicles and stop predictions before rounding and excludes unknown delays', () => {
		const vehicle = defined(snapshot.vehicle_positions?.[0], 'a vehicle');
		const positions = [300, 301, -61, null].map((delay, index) => ({
			...vehicle,
			id: vehicleIdSchema().parse(String(index)),
			vehicle_id: vehicleIdSchema().parse(String(index)),
			delay,
		}));
		expect(captureNetwork({ ...snapshot, vehicle_positions: positions }, now)).toMatchObject({
			on_time_pct: 33,
			status_dist: { early: 1, on_time: 1, late: 1, unknown: 1 },
		});
		const report = defined(scoped.trip_updates[0], 'the trip report');
		const stop = defined(report.stops[0], 'the first stop');
		for (const [delay, status] of [
			[300, 'on_time'],
			[301, 'late'],
		] as const) {
			const result = captureDepartures(
				{
					...scoped,
					trip_updates: [{ ...report, stops: [{ ...stop, departure_delay: delay }] }],
				},
				now,
			);
			expect(result.stops?.['stop-1']?.[0]).toMatchObject({ delay_min: 5, status });
		}
	});

	it('uses inclusive schedule bands for the selected stop and clears stale delay', () => {
		for (const [delay, status] of [
			[-61, 'early'],
			[-60, 'on_time'],
			[300, 'on_time'],
			[301, 'late'],
		] as const) {
			const report = defined(scoped.trip_updates[0], 'the trip report');
			const next = {
				...scoped,
				trip_updates: [
					{
						...report,
						delay,
						stops: [{ ...defined(report.stops[0]), departure_delay: delay }],
					},
				],
			};
			expect(captureTrips(next, now).trips['trip-1']).toMatchObject({
				status,
				stops: [{ status }],
			});
			expect(captureTrips(next, now + 60_000).trips['trip-1']).toMatchObject({
				status: 'unknown',
				delay_min: null,
				stops: [{ status: 'unknown', delay_min: null }],
			});
		}
	});

	it('distinguishes an ETag race from a missing scoped report', async () => {
		const scope = { kind: 'trip', id: TRIP_1 } as const;
		const refreshing = async () =>
			Response.json(
				{ state: 'refreshing' },
				{
					status: 503,
					headers: { 'retry-after': '1' },
				},
			);
		await expect(fetchCaptureTripScope(DEMO, scope, undefined, refreshing)).rejects.toMatchObject({
			constructor: CaptureScopeRefreshing,
			retryAfterMs: 1000,
		});
		// A zero wait is an ordinary failure, never a loop that asks again at once.
		const at0 = async () =>
			Response.json({ state: 'refreshing' }, { status: 503, headers: { 'retry-after': '0' } });
		await expect(fetchCaptureTripScope(DEMO, scope, undefined, at0)).rejects.toThrow('unavailable');
		const missing = async () => new Response(null, { status: 404 });
		await expect(fetchCaptureTripScope(DEMO, scope, undefined, missing)).rejects.toThrow(
			'unavailable',
		);
	});

	it.each(['600', 'Fri, 01 Jan 2100 00:00:00 GMT', '3000000'])(
		'waits at most a minute before reading again, not what %j asks',
		async (retryAfter) => {
			const refreshing = async () =>
				Response.json(
					{ state: 'refreshing' },
					{ status: 503, headers: { 'retry-after': retryAfter } },
				);
			const capped = { constructor: CaptureScopeRefreshing, retryAfterMs: 60_000 };
			await expect(fetchCaptureSnapshot(DEMO, undefined, refreshing)).rejects.toMatchObject(capped);
			await expect(
				fetchCaptureTripScope(DEMO, { kind: 'trip', id: TRIP_1 }, undefined, refreshing),
			).rejects.toMatchObject(capped);
		},
	);

	it('calibrates the runtime server clock from fresh Date headers and ignores cached, invalid, or missing ones', async () => {
		const noteServerEpochMs = vi.fn();
		const restore = configureV1Runtime({
			clock: {
				get serverNow() {
					return now;
				},
				noteServerEpochMs,
				subscribe: () => () => {},
			},
		});
		const serverDate = 'Mon, 23 Nov 2026 16:30:05 GMT';
		const serverEpochMs = Date.parse(serverDate);
		try {
			env.browser = true;
			await fetchCaptureSnapshot(DEMO, undefined, async () =>
				Response.json(snapshot, { headers: { date: serverDate } }),
			);
			expect(noteServerEpochMs).toHaveBeenCalledTimes(1);
			expect(noteServerEpochMs).toHaveBeenLastCalledWith(serverEpochMs);

			await fetchCaptureTripScope(DEMO, { kind: 'trip', id: TRIP_1 }, undefined, async () =>
				Response.json(scoped, { headers: { date: serverDate, age: ' 0 ' } }),
			);
			expect(noteServerEpochMs).toHaveBeenCalledTimes(2);
			expect(noteServerEpochMs).toHaveBeenLastCalledWith(serverEpochMs);

			for (const headers of [
				{ date: serverDate, age: '5' },
				{ date: serverDate, age: 'abc' },
				{ date: serverDate, age: '-1' },
				{ date: 'not-a-date' },
				{},
			] as Record<string, string>[]) {
				await fetchCaptureSnapshot(DEMO, undefined, async () =>
					Response.json(snapshot, { headers }),
				);
			}
			expect(noteServerEpochMs).toHaveBeenCalledTimes(2);

			env.browser = false;
			await fetchCaptureSnapshot(DEMO, undefined, async () =>
				Response.json(snapshot, { headers: { date: serverDate } }),
			);
			expect(noteServerEpochMs).toHaveBeenCalledTimes(2);
		} finally {
			env.browser = true;
			restore();
		}
	});
});
