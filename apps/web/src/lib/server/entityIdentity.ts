import {
	validBlockId,
	validEntityId,
	validLineId,
	validStopId,
	validTripId,
	validVehicleId,
	type BlockId,
	type CityId,
	type LineId,
	type StopId,
	type TripId,
	type VehicleId,
} from '../../../../../contracts/v2.ts';
import { MAX_RECORD_DAYS, RECORD_START, type FrameClock } from '#lib/site/frameState.ts';
import { addIsoDays } from '#lib/record/selection.ts';
import { getCachedVehicleIndex, getRecordAnswer, type EnginePeriod } from './engine.ts';
import { within } from './timetable.ts';
import { captureFamily, type CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

export type { BlockId, CityId, LineId, StopId, TripId, VehicleId };
export type EntityIdentity = 'available' | 'missing' | 'unconfirmed';
export type IdentityScope = Pick<EnginePeriod, 'city' | 'visitorIp'> & {
	/** Ends the questions a check asks once nobody waits for it. */
	signal?: AbortSignal;
};

export { parseCityId, validCityId } from '#lib/engine/cityId.ts';

export { validBlockId, validEntityId, validLineId, validStopId, validTripId, validVehicleId };

export function readScheduleLineIds(raw: string): LineId[] | null {
	let ids: unknown;
	try {
		ids = JSON.parse(raw);
	} catch {
		return null;
	}
	if (
		!Array.isArray(ids) ||
		ids.length < 1 ||
		ids.length > 256 ||
		!ids.every(
			(id): id is LineId =>
				typeof id === 'string' &&
				id.length > 0 &&
				[...id].length <= 256 &&
				id === id.trim() &&
				!/[\p{C}\p{Z}]/u.test(id.replaceAll(' ', '')),
		)
	)
		return null;
	return [...new Set(ids)].sort();
}

const lookups = {
	line: { measure: 'on_time', group: 'line' },
	stop: { measure: 'on_time', group: 'stop_id' },
	vehicle: { measure: 'vehicle_days_in_service', group: 'vehicle' },
} as const;

export function archivePeriod(clock: FrameClock, scope: IdentityScope): EnginePeriod | null {
	// The proxy can reuse the same settled answer until the published Record advances.
	const yesterday = addIsoDays(clock.today, -1);
	const to =
		clock.recordThrough && clock.recordThrough < yesterday ? clock.recordThrough : yesterday;
	const start = clock.recordStart ?? RECORD_START;
	const earliest = new Date(Date.parse(to) - (MAX_RECORD_DAYS - 1) * 86_400_000)
		.toISOString()
		.slice(0, 10);
	const { city, visitorIp } = scope;
	return start > to ? null : { city, visitorIp, from: earliest > start ? earliest : start, to };
}

type ArchivedEntityIdMap = {
	line: LineId;
	stop: StopId;
	vehicle: VehicleId;
};

/**
 * Whether the published Record holds the ID. "missing" also stands for a Record that has nothing
 * to say about it and never will, so callers also need the current timetable, or the live
 * vehicles, to say no.
 */
export async function archivedIdentity<K extends keyof ArchivedEntityIdMap>(
	kind: K,
	id: ArchivedEntityIdMap[K],
	clock: FrameClock,
	scope: IdentityScope,
	onLabel?: (label: string) => void,
): Promise<EntityIdentity> {
	const period = archivePeriod(clock, scope);
	// A city whose catalog reports no complete day has no published Record that could hold the ID.
	if (!period) return clock.noPublishedRecord === true ? 'missing' : 'unconfirmed';
	const result = await getRecordAnswer(
		{ path: '/measure', parameters: { ...lookups[kind], [kind]: id } },
		period,
		undefined,
		scope.signal,
	).catch(() => null);
	if (result?.kind !== 'answer' || result.answer.form !== 'series') return 'unconfirmed';
	const match = result.answer.cells.find(({ key }) => key[kind] === id);
	if (match) {
		const label = match.label ?? ('label' in result.answer ? result.answer.label : undefined);
		if (label) onLabel?.(label);
		return 'available';
	}
	return absentFrom(result, result.answer.evidence);
}

/** What a Record answer that does not list the ID says about it. */
export function absentFrom(
	{ lastGood, cacheStale }: { lastGood?: true; cacheStale?: true },
	{ days_included, days_pending }: { days_included: string[]; days_pending?: string[] },
): EntityIdentity {
	if (lastGood || cacheStale) return 'unconfirmed';
	// Days still being prepared may hold the ID. Only when the answer says none are left to come will
	// a Record that includes no day (each one below its coverage floor) never confirm it.
	return days_included.length || days_pending?.length === 0 ? 'missing' : 'unconfirmed';
}

export async function lineIdentity(
	id: LineId,
	clock: FrameClock,
	scope: IdentityScope,
	schedule: Pick<ScheduleEdition, 'routes'> | null | undefined,
): Promise<EntityIdentity> {
	if (schedule?.routes.some((row) => row.id === id)) return 'available';
	return schedule ? archivedIdentity('line', id, clock, scope) : 'unconfirmed';
}

/** A stop in the current timetable, or one the Record still holds, as the stop page decides. */
export async function stopIdentity(
	id: StopId,
	clock: FrameClock,
	scope: IdentityScope,
	schedule: Pick<ScheduleEdition, 'stops'> | null | undefined,
): Promise<EntityIdentity> {
	if (schedule?.stops.some((row) => row.id === id)) return 'available';
	return schedule ? archivedIdentity('stop', id, clock, scope) : 'unconfirmed';
}

async function liveVehicleIdentity(
	id: VehicleId,
	tracked: boolean | undefined,
	readLive: () => Promise<CaptureSnapshot | null>,
	onLabel?: (label: string) => void,
	onUnlabelledInLabelledSnapshot?: () => void,
): Promise<EntityIdentity> {
	if (tracked === false) return 'missing';
	const live = tracked ? await readLive().catch(() => null) : null;
	if (
		!live ||
		captureFeedHealth(captureFamily(live, 'vehicle_positions'), Date.now(), {
			publishedAt: live.published_at,
		}).state !== 'live' ||
		!live.vehicle_positions
	)
		return 'unconfirmed';
	const match = live.vehicle_positions.find((row) => (row.vehicle_id ?? row.id) === id);
	if (match) {
		if (match.label) onLabel?.(match.label);
		else if (live.vehicle_positions.some((row) => Boolean(row.label)))
			onUnlabelledInLabelledSnapshot?.();
		return 'available';
	}
	return 'missing';
}

/** A warm cheap check answers well within this, and the Record still fits before the first byte. */
const CHEAP_HEAD_START_MS = 500;

/** Whether any check says yes: at its first yes, or once every check has settled without one. */
function anyConfirms(checks: Promise<EntityIdentity>[]): Promise<boolean> {
	return new Promise((resolve) => {
		const watched = checks.map(async (check) => {
			if ((await check) === 'available') resolve(true);
		});
		void Promise.allSettled(watched).then(() => resolve(false));
	});
}

/**
 * Whether a vehicle exists. Its live position and the recent index are cheap and go first; without
 * an early yes from them the Record is asked as well, while they go on. Any yes is enough. Only
 * current positions that lack the vehicle, together with the Record's no, make it missing.
 */
export async function vehicleIdentity(
	id: VehicleId,
	clock: FrameClock,
	scope: IdentityScope,
	tracked: boolean | undefined,
	readLive: () => Promise<CaptureSnapshot | null>,
	onLabel?: (label: string) => void,
): Promise<EntityIdentity> {
	let liveMissingLabel = false;
	let labelSeen = false;
	const reportLabel = onLabel
		? (label: string) => {
				labelSeen = true;
				onLabel(label);
			}
		: undefined;
	const recent = getCachedVehicleIndex(scope.city, scope.visitorIp, scope.signal).then(
		(result): EntityIdentity => {
			if (
				result.kind !== 'answer' ||
				result.answer.vehicle_state !== 'ready' ||
				!result.answer.vehicles
			)
				return 'unconfirmed';
			const match = result.answer.vehicles.find((vehicle) => vehicle.id === id);
			if (match) {
				if (match.label) reportLabel?.(match.label);
				return 'available';
			}
			return result.lastGood || result.cacheStale ? 'unconfirmed' : 'missing';
		},
		(): EntityIdentity => 'unconfirmed',
	);
	const live = liveVehicleIdentity(id, tracked, readLive, reportLabel, () => {
		liveMissingLabel = true;
	});
	if (!(await within(anyConfirms([live, recent]), CHEAP_HEAD_START_MS))) {
		const archive = archivedIdentity('vehicle', id, clock, scope, reportLabel);
		if (!(await anyConfirms([live, recent, archive])))
			return (await live) === 'missing' && (await archive) === 'missing'
				? 'missing'
				: 'unconfirmed';
	}
	// The index may still know the name that the positions left out.
	if (reportLabel && liveMissingLabel && !labelSeen) await within(recent, CHEAP_HEAD_START_MS);
	return 'available';
}
