import type {
	BlockId,
	CityId,
	LineId,
	StopId,
	TripId,
	VehicleId,
} from '../../../../../contracts/v2.ts';
import { MAX_RECORD_DAYS, RECORD_START, type FrameClock } from '#lib/site/frameState.ts';
import { addIsoDays } from '#lib/record/selection.ts';
import { getCachedVehicleIndex, getRecordAnswer, type EnginePeriod } from './engine.ts';
import { withinBootBudget } from './timetable.ts';
import { captureFamily, type CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';

export type { BlockId, CityId, LineId, StopId, TripId, VehicleId };
export type EntityIdentity = 'available' | 'missing' | 'unconfirmed';
export type IdentityScope = Pick<EnginePeriod, 'city' | 'visitorIp'>;

export { parseCityId, validCityId } from '#lib/engine/cityId.ts';

export function validEntityId(id: string | null | undefined): id is string {
	return Boolean(id && id.length <= 256 && id === id.trim() && !/[^\S ]|\p{C}/u.test(id));
}

export function validLineId(id: string | null | undefined): id is LineId {
	return validEntityId(id);
}

export function validStopId(id: string | null | undefined): id is StopId {
	return validEntityId(id);
}

export function validTripId(id: string | null | undefined): id is TripId {
	return validEntityId(id);
}

export function validVehicleId(id: string | null | undefined): id is VehicleId {
	return validEntityId(id);
}

export function validBlockId(id: string | null | undefined): id is BlockId {
	return validEntityId(id);
}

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
	return start > to ? null : { ...scope, from: earliest > start ? earliest : start, to };
}

type ArchivedEntityIdMap = {
	line: LineId;
	stop: StopId;
	vehicle: VehicleId;
};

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
	).catch(() => null);
	if (result?.kind !== 'answer' || result.answer.form !== 'series') return 'unconfirmed';
	const match = result.answer.cells.find(({ key }) => key[kind] === id);
	if (match) {
		const label = match.label ?? ('label' in result.answer ? result.answer.label : undefined);
		if (label) onLabel?.(label);
		return 'available';
	}
	if (result.lastGood || result.cacheStale || !result.answer.evidence.days_included.length)
		return 'unconfirmed';
	return 'missing';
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

export async function vehicleIdentity(
	id: VehicleId,
	clock: FrameClock,
	scope: IdentityScope,
	tracked: boolean | undefined,
	readLive: () => Promise<CaptureSnapshot | null>,
	signal?: AbortSignal,
	onLabel?: (label: string) => void,
): Promise<EntityIdentity> {
	const started = performance.now();
	let liveMissingLabel = false;
	let labelSeen = false;
	const reportLabel = onLabel
		? (label: string) => {
				labelSeen = true;
				onLabel(label);
			}
		: undefined;
	const recent = getCachedVehicleIndex(scope.city, scope.visitorIp, signal).then(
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
	);
	const checks = [
		withinBootBudget(
			liveVehicleIdentity(id, tracked, readLive, reportLabel, () => {
				liveMissingLabel = true;
			}),
			started,
		),
		withinBootBudget(recent, started),
	] as const;
	const settled = Promise.all(checks);
	// A match can return as soon as either source settles. A miss considers both sources.
	const evidence = await Promise.race(
		checks.map(async (check) => ((await check) === 'available' ? ('available' as const) : settled)),
	);
	if (evidence === 'available' || evidence.includes('available')) {
		if (reportLabel && liveMissingLabel && !labelSeen) await checks[1];
		return 'available';
	}
	if (!evidence.includes('missing')) return 'unconfirmed';
	const archive = await archivedIdentity('vehicle', id, clock, scope, reportLabel);
	return archive === 'missing' && evidence[0] !== 'missing' ? 'unconfirmed' : archive;
}
