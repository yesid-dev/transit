import { describe, expect, it } from 'vitest';
import { captureDisplayState, feedState, type CaptureFeed } from '#lib/live/captureSnapshot.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';
import { lineIdSchema } from '#lib/schemas/types.ts';
import { lineVehicleSentence } from '#lib/site/presenter.ts';
import {
	captureFixture,
	captureTrip,
	captureTripReport,
	captureVehicle,
} from '../../../../e2e/capture-fixture.ts';
import {
	firstTripAhead,
	lineSilentCount,
	lineVehicleRows,
	nextStopPredictions,
	vehicleCounts,
} from './lineLiveReadings.ts';
import { defined } from '../../../tests/defined.ts';

const LINE_51 = lineIdSchema().parse('51');
const now = Date.parse('2026-11-25T13:12:00Z');

describe('Line Live readings', () => {
	it('classifies raw delays at the inclusive Record thresholds and counts each reporting vehicle once', () => {
		const delays = [-61, -60, 300, 301, null];
		const positions = delays.map((delay, index) =>
			captureVehicle(now - 10_000, {
				vehicle_id: String(index),
				delay,
				route_id: '51',
			}),
		);
		const snapshot = captureFixture(now, {
			vehicle_positions: [
				...positions,
				captureVehicle(now - 20_000, { route_id: '51', vehicle_id: '0', delay: 1000 }),
				captureVehicle(now - 91_000, { route_id: '51', vehicle_id: 'old' }),
				captureVehicle(now, { route_id: '80', vehicle_id: 'other' }),
			],
		});
		const rows = lineVehicleRows(snapshot, '51', now)!;
		expect(rows.map(({ status }) => status)).toEqual([
			'early',
			'on_time',
			'on_time',
			'late',
			'unknown',
		]);
		expect(lineVehicleSentence(vehicleCounts(rows), 'en')).toBe(
			'vehicles are running on this line now: 1 early, 2 on time, 1 late, 1 with delay unknown.',
		);
		expect(lineVehicleSentence(vehicleCounts(rows), 'fr')).toBe(
			'véhicules circulent sur cette ligne en ce moment\u00a0: 1 en avance, 2 à l’heure, 1 en retard, 1 dont le retard est inconnu.',
		);
	});

	it('requires a current positions capture for an empty roster and both feeds for silent trips', () => {
		const snapshot = captureFixture(now, {
			vehicle_positions: [],
			non_responding_by_route: [{ route_id: LINE_51, count: 2 }],
		});
		expect(lineVehicleRows(snapshot, '51', now)).toEqual([]);
		expect(lineSilentCount(snapshot, '51', now)).toBe(2);
		expect(lineSilentCount(snapshot, '24', now)).toBe(0);
		expect(lineSilentCount({ ...snapshot, non_responding_by_route: null }, '51', now)).toBeNull();
		snapshot.feeds.trip_updates!.read_failed = true;
		expect(lineSilentCount(snapshot, '51', now)).toBeNull();
		expect(lineVehicleRows(snapshot, '51', now)).toEqual([]);
		expect(lineVehicleRows(snapshot, '51', now + 91_000)).toBeNull();
		expect(lineVehicleRows(null, '51', now)).toBeNull();
	});

	it('preserves optional display labels on live vehicle rows while keying rows by internal id', () => {
		const snapshot = captureFixture(now, {
			vehicle_positions: [
				captureVehicle(now - 5_000, {
					vehicle_id: 'veh-uuid-1',
					label: '2204',
					route_id: '51',
					delay: 0,
				}),
				captureVehicle(now - 5_000, {
					vehicle_id: '40001',
					route_id: '51',
					delay: 0,
				}),
			],
		});
		const rows = lineVehicleRows(snapshot, '51', now)!;
		expect(rows.find((row) => row.id === 'veh-uuid-1')?.label).toBe('2204');
		expect(rows.find((row) => row.id === '40001')?.label).toBeUndefined();
	});

	it('selects the first future stop call with its own delay and excludes cancelled trips and skipped calls', () => {
		const call = (id: string, offset: number, delay: number | null) =>
			captureTrip(id, '51', [
				{ stop: 'snowdon', eta_utc: new Date(now + offset).toISOString(), delay_min: delay },
			]);
		const report = captureTripReport('stm', new Date(now).toISOString(), [
			call('later', 420_000, 2),
			{ ...call('next', 270_000, null), direction_id: 1 },
			call('past', -1_000, 0),
			{ ...call('cancelled', 120_000, 0), relationship: 3 },
			{
				...call('skipped', 60_000, 0),
				stops: [{ ...defined(call('skipped', 60_000, 0).stops[0]), relationship: 1 }],
			},
		]);
		expect(nextStopPredictions(report, now).get('snowdon')).toEqual({
			trip: 'next',
			predictedAt: now + 270_000,
			delay: null,
			scheduledAt: null,
			toward: null,
		});
		expect(nextStopPredictions(report, now + 91_000).size).toBe(0);
	});

	it('uses the shared timetable and destination reading for the first live call', () => {
		const stop = { stop: 'snowdon', eta_utc: new Date(now + 300_000).toISOString(), delay_min: 2 };
		const predict = (scheduled: string | null | undefined, headsign?: string | null) =>
			nextStopPredictions(
				captureTripReport('stm', new Date(now).toISOString(), [
					{
						...captureTrip('next', '51', [{ ...stop, scheduled_utc: scheduled }], 120),
						direction_id: 1,
						trip_headsign: headsign,
					},
				]),
				now,
				{ 1: 'Station Laurier' },
			).get(stop.stop);
		expect(predict(new Date(now + 180_000).toISOString(), 'Gare Montréal-Ouest')).toMatchObject({
			scheduledAt: now + 180_000,
			toward: 'Gare Montréal-Ouest',
		});
		for (const scheduled of [undefined, null]) {
			expect(predict(scheduled)).toMatchObject({
				scheduledAt: null,
				toward: 'Station Laurier',
			});
		}
	});
});

describe('firstTripAhead', () => {
	const boundary = (day_type: string, times: string[]) => ({
		key: { day_type },
		evidence: {
			boundary_departures: times.map((scheduled_departure, index) => ({
				measure: 'first_trip' as const,
				service_date: `2026-11-${String(16 + index).padStart(2, '0')}`,
				scheduled_departure,
				scheduled: 1,
			})),
		},
	});
	// Thursday 26 November 2026, 04:12 in Montréal.
	const early = Date.parse('2026-11-26T09:12:00Z');
	const zone = 'America/Toronto';

	it('names the day type’s first trip before it leaves', () => {
		const cells = [boundary('weekday', ['04:48:00', '04:48:00']), boundary('sunday', ['06:10:00'])];
		expect(firstTripAhead({ cells } as never, early, zone)).toBe('04:48:00');
	});

	it('says nothing once it left, when days disagree or without a record', () => {
		const cells = [boundary('weekday', ['04:48:00'])];
		expect(firstTripAhead({ cells } as never, Date.parse('2026-11-26T10:00:00Z'), zone)).toBeNull();
		expect(
			firstTripAhead(
				{ cells: [boundary('weekday', ['04:48:00', '05:30:00'])] } as never,
				early,
				zone,
			),
		).toBeNull();
		expect(firstTripAhead(undefined, early, zone)).toBeNull();
		// Saturday reads the Saturday cell, which this record does not hold.
		expect(firstTripAhead({ cells } as never, Date.parse('2026-11-28T09:12:00Z'), zone)).toBeNull();
	});
});

describe('Line Live capture readers match the earlier live gating on every capture state', () => {
	const ago = (seconds: number) => new Date(now - seconds * 1000).toISOString();
	const cases: {
		name: string;
		overrides: Partial<CaptureFeed> | undefined;
		old: ReturnType<typeof feedState>;
		isLive: boolean;
	}[] = [
		{ name: 'no feed', overrides: undefined, old: 'not_tracked', isLive: false },
		{
			name: 'never captured',
			overrides: { captured_at: null, source_at: null },
			old: 'no_live_data',
			isLive: false,
		},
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
		'gates line vehicles and silent counts on $name positions',
		({ overrides, old, isLive }) => {
			const snapshot = captureFixture(now, {
				city: 'demo',
				vehicle_positions: [captureVehicle(now - 10_000, { route_id: '51', delay: 180 })],
				non_responding_by_route: [{ route_id: LINE_51, count: 3 }],
			});
			if (overrides === undefined) delete snapshot.feeds.vehicle_positions;
			else
				Object.assign(snapshot.feeds.vehicle_positions!, {
					expected_every_seconds: 30,
					...overrides,
				});

			const vehicleFeed = snapshot.feeds.vehicle_positions;
			expect(captureDisplayState(vehicleFeed, now, snapshot.published_at)).toBe(old);
			expect(lineVehicleRows(snapshot, '51', now) !== null).toBe(isLive);
			expect(lineSilentCount(snapshot, '51', now)).toBe(isLive ? 3 : null);
		},
	);

	it.each(cases)(
		'gates delays, stop predictions and alert readiness on $name non-vehicle feeds',
		({ overrides, old, isLive }) => {
			const snapshot = captureFixture(now, {
				city: 'demo',
				vehicle_positions: [captureVehicle(now - 10_000, { route_id: '51', delay: 180 })],
				non_responding_by_route: [{ route_id: LINE_51, count: 3 }],
			});
			if (overrides === undefined) {
				delete snapshot.feeds.trip_updates;
				delete snapshot.feeds.i3_alerts;
			} else {
				Object.assign(snapshot.feeds.trip_updates!, overrides);
				Object.assign(snapshot.feeds.i3_alerts!, overrides);
			}

			expect(feedState(snapshot.feeds.trip_updates, now)).toBe(old);
			expect(feedState(snapshot.feeds.i3_alerts, now)).toBe(old);
			expect(captureFeedHealth(snapshot.feeds.i3_alerts, now).state === 'live').toBe(isLive);

			const rows = lineVehicleRows(snapshot, '51', now)!;
			expect(rows[0]?.delay).toBe(isLive ? 180 : null);
			expect(lineSilentCount(snapshot, '51', now)).toBe(isLive ? 3 : null);

			if (overrides !== undefined) {
				const report = captureTripReport('demo', ago(10), [
					captureTrip('t1', '51', [{ stop: 'S1', eta_utc: ago(-300), delay_min: 2 }]),
				]);
				Object.assign(report.feed, overrides);
				expect(feedState(report.feed, now)).toBe(old);
				expect(nextStopPredictions(report, now).size).toBe(isLive ? 1 : 0);
			}
		},
	);
});
