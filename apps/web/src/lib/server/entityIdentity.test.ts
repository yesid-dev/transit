import { beforeEach, expect, it, vi } from 'vitest';
import {
	captureDisplayState,
	captureFamily,
	captureSnapshotSchema,
	type CaptureFeed,
} from '#lib/live/captureSnapshot.ts';
import { frameClock } from '#lib/site/frameState.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema, stopIdSchema, vehicleIdSchema } from '#lib/schemas/types.ts';
import {
	lineIdentity,
	readScheduleLineIds,
	stopIdentity,
	validCityId,
	validEntityId,
	vehicleIdentity,
} from './entityIdentity.ts';

const engine = vi.hoisted(() => ({ getCachedVehicleIndex: vi.fn(), getRecordAnswer: vi.fn() }));
vi.mock('./engine.ts', () => engine);

const V1 = vehicleIdSchema().parse('V1');
const L1 = lineIdSchema().parse('L1');
const L9 = lineIdSchema().parse('L9');
const S9 = stopIdSchema().parse('S9');
const clock = { today: '2026-11-27', recordThrough: '2026-11-24' };
const scope = { city: parseCityId('stm') };
const held = <T>() => new Promise<T>(() => {});

function capture(ids: string[], ageSeconds = 0, labels: Record<string, string | null> = {}) {
	const at = new Date(Date.now() - ageSeconds * 1000).toISOString();
	return captureSnapshotSchema.parse({
		version: 2,
		city: 'stm',
		published_at: at,
		stable_vehicle_ids: true,
		alerts: null,
		feeds: {
			positions: {
				family: 'vehicle_positions',
				captured_at: at,
				source_at: at,
				read_failed: false,
				fresh_for_seconds: 60,
				source_lag_seconds: 0,
			},
		},
		vehicle_positions: ids.map((id) => ({
			id,
			vehicle_id: id,
			trip_id: null,
			start_date: null,
			start_time: null,
			route_id: null,
			direction_id: null,
			latitude: 45.5,
			longitude: -73.6,
			bearing: null,
			speed_mps: null,
			stop_id: null,
			stop_sequence: null,
			status: null,
			occupancy: null,
			occupancy_percentage: null,
			observed_at: at,
			delay: null,
			...(id in labels ? { label: labels[id] } : {}),
		})),
	});
}

function recentVehicleIds(ids: string[], stale = false) {
	return {
		kind: 'answer',
		cacheStale: stale,
		answer: { vehicle_state: 'ready', vehicles: ids.map((id) => ({ id })) },
	};
}

beforeEach(() => {
	engine.getCachedVehicleIndex.mockReset().mockResolvedValue({ kind: 'unreachable' });
	engine.getRecordAnswer.mockReset().mockResolvedValue({
		kind: 'answer',
		answer: { form: 'series', cells: [], evidence: { days_included: ['2026-11-24'] } },
	});
});

it('uses a current vehicle without waiting for the index or asking the archive', async () => {
	engine.getCachedVehicleIndex.mockReturnValueOnce(held());
	const onLabel = vi.fn();
	await expect(
		vehicleIdentity(V1, clock, scope, true, async () => capture(['V1']), undefined, onLabel),
	).resolves.toBe('available');
	expect(onLabel).not.toHaveBeenCalled();
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('waits for the running index label when a labelled snapshot omits this vehicle label', async () => {
	engine.getCachedVehicleIndex.mockImplementationOnce(
		() =>
			new Promise((resolve) =>
				setTimeout(
					() =>
						resolve({
							kind: 'answer',
							cacheStale: false,
							answer: {
								vehicle_state: 'ready',
								vehicles: [{ id: 'V1', label: '2204' }],
							},
						}),
					30,
				),
			),
	);
	const onLabel = vi.fn();
	await expect(
		vehicleIdentity(
			V1,
			clock,
			scope,
			true,
			async () => capture(['V1', 'V2'], 0, { V1: null, V2: '2602' }),
			undefined,
			onLabel,
		),
	).resolves.toBe('available');
	expect(onLabel).toHaveBeenCalledExactlyOnceWith('2204');
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('uses a cached vehicle without waiting for live positions or asking the archive', async () => {
	engine.getCachedVehicleIndex.mockResolvedValueOnce(recentVehicleIds(['V1'], true));
	await expect(vehicleIdentity(V1, clock, scope, true, held)).resolves.toBe('available');
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('uses the closed published Record for an ID missing from the cheap sources', async () => {
	engine.getCachedVehicleIndex.mockResolvedValueOnce(recentVehicleIds([]));
	await expect(vehicleIdentity(V1, clock, scope, true, async () => capture([]))).resolves.toBe(
		'missing',
	);
	expect(engine.getRecordAnswer).toHaveBeenCalledExactlyOnceWith(
		{
			path: '/measure',
			parameters: { measure: 'vehicle_days_in_service', group: 'vehicle', vehicle: 'V1' },
		},
		{ city: 'stm', from: '2026-10-13', to: '2026-11-24' },
	);
});

it('uses a recent miss to look for an archived vehicle without declaring absence during a live outage', async () => {
	engine.getCachedVehicleIndex.mockResolvedValueOnce(recentVehicleIds([]));
	await expect(vehicleIdentity(V1, clock, scope, true, async () => null)).resolves.toBe(
		'unconfirmed',
	);
	expect(engine.getRecordAnswer).toHaveBeenCalledOnce();
});

it('leaves identity unconfirmed during simultaneous live and timetable outages without asking the archive', async () => {
	engine.getCachedVehicleIndex.mockResolvedValueOnce(recentVehicleIds([], true));
	await expect(vehicleIdentity(V1, clock, scope, true, async () => null)).resolves.toBe(
		'unconfirmed',
	);
	await expect(lineIdentity(L1, clock, scope, null)).resolves.toBe('unconfirmed');
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('declares an ID missing before a city has any published Record, on fresh evidence only', async () => {
	// The catalog explicitly reports record_through: null, and the record's first day has not closed.
	const now = new Date('2026-11-27T18:00:00Z');
	const firstDay = frameClock(
		{ timezone: 'America/Toronto', record_through: null, record_from: '2026-11-27' },
		now,
	);
	await expect(vehicleIdentity(V1, firstDay, scope, true, async () => capture([]))).resolves.toBe(
		'missing',
	);
	await expect(
		vehicleIdentity(V1, firstDay, scope, true, async () => capture(['V1'])),
	).resolves.toBe('available');
	// A live outage or stale snapshot says nothing about the vehicle, even when the recent index misses it.
	engine.getCachedVehicleIndex.mockResolvedValueOnce(recentVehicleIds([]));
	await expect(vehicleIdentity(V1, firstDay, scope, true, async () => null)).resolves.toBe(
		'unconfirmed',
	);
	engine.getCachedVehicleIndex.mockResolvedValueOnce(recentVehicleIds([]));
	await expect(
		vehicleIdentity(V1, firstDay, scope, true, async () => capture([], 600)),
	).resolves.toBe('unconfirmed');
	// The loaded timetable is the whole list of lines and stops.
	const timetable = { routes: [{ id: 'L1' }], stops: [{ id: 'S1' }] } as unknown as NonNullable<
		Parameters<typeof lineIdentity>[3] & Parameters<typeof stopIdentity>[3]
	>;
	await expect(lineIdentity(L9, firstDay, scope, timetable)).resolves.toBe('missing');
	await expect(stopIdentity(S9, firstDay, scope, timetable)).resolves.toBe('missing');
	await expect(lineIdentity(L1, firstDay, scope, timetable)).resolves.toBe('available');
	await expect(lineIdentity(L9, firstDay, scope, null)).resolves.toBe('unconfirmed');
	// Omitted record_through (undefined), missing provider, or future record_from stay unconfirmed.
	const omitted = frameClock({ timezone: 'America/Toronto', record_from: '2026-11-27' }, now);
	await expect(lineIdentity(L9, omitted, scope, timetable)).resolves.toBe('unconfirmed');
	const missingProvider = frameClock(null, new Date('2026-09-01T12:00:00Z'));
	await expect(lineIdentity(L9, missingProvider, scope, timetable)).resolves.toBe('unconfirmed');
	const futureStart = frameClock({ timezone: 'America/Toronto', record_from: '2026-12-01' }, now);
	await expect(lineIdentity(L9, futureStart, scope, timetable)).resolves.toBe('unconfirmed');
	// A reported last day with no period to ask is not the first-day case.
	const inconsistent = frameClock(
		{ timezone: 'America/Toronto', record_through: '2026-11-20', record_from: '2026-11-27' },
		now,
	);
	await expect(lineIdentity(L9, inconsistent, scope, timetable)).resolves.toBe('unconfirmed');
	expect(engine.getRecordAnswer).not.toHaveBeenCalled();
});

it('validates city IDs, entity IDs, and schedule line ID lists', () => {
	expect(validCityId('stm')).toBe(true);
	expect(validCityId('oc_transpo-1')).toBe(true);
	expect(validCityId('STM')).toBe(false);
	expect(validCityId('-stm')).toBe(false);
	expect(validCityId('a'.repeat(65))).toBe(false);
	expect(validCityId(null)).toBe(false);

	expect(validEntityId('51')).toBe(true);
	expect(validEntityId('S 1')).toBe(true);
	expect(validEntityId(' 51')).toBe(false);
	expect(validEntityId('51\n')).toBe(false);
	expect(validEntityId('')).toBe(false);

	expect(readScheduleLineIds('["51","24","51"]')).toEqual(['24', '51']);
	expect(readScheduleLineIds('[]')).toBeNull();
	expect(readScheduleLineIds('not-json')).toBeNull();
});

it.each([
	['never captured', { captured_at: null, source_at: null }, 'no_live_data', 'unconfirmed'],
	['captured in the future', { captured_at: '2099-01-01T00:00:00Z' }, 'unknown', 'unconfirmed'],
	['late', { captured_at: '2000-01-01T00:00:00Z' }, 'stale', 'unconfirmed'],
	['current but unread', { read_failed: true }, 'refresh_unavailable', 'unconfirmed'],
	['current', {}, 'live', 'available'],
] as const)(
	'trusts live vehicle identity only on a live capture (%s)',
	async (_name, overrides, old, expected) => {
		const live = capture(['V1']);
		Object.assign(live.feeds.positions!, overrides as Partial<CaptureFeed>);
		expect(
			captureDisplayState(captureFamily(live, 'vehicle_positions'), Date.now(), live.published_at),
		).toBe(old);
		await expect(vehicleIdentity(V1, clock, scope, true, async () => live)).resolves.toBe(expected);
	},
);
