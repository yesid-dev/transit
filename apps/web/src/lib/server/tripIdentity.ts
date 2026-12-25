import type { CityId, TripId } from '../../../../../contracts/v2.ts';
import {
	captureFamily,
	captureSnapshotSchema,
	captureTripScopeSchema,
	type CaptureTripReport,
} from '#lib/live/captureSnapshot.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';
import { fixAgeS, isVehicleStale, STALE_CUTOFF_S } from '#lib/components/map/vehicleProjection.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { query, type EngineResult } from './engine.ts';
import { cityQuestion } from './engineQuestion.ts';
import type { IdentityReading } from './lateIdentity.ts';

/** A feed that stopped being fresh this long ago does not catch up in the 20 s a page would wait. */
const LONG_LATE_MS = 10 * 60_000;

export type FoundTrip =
	| { kind: 'vehicle'; id: string }
	| { kind: 'reported'; trip: CaptureTripReport['trip_updates'][number] }
	/** An ended trip names its line when any live row still carries it, even a stale one. */
	| { kind: 'ended'; line: string | null | undefined }
	| { kind: 'unknown' }
	/**
	 * A live feed is late, busy or out of reach: a moment later it may know the trip, unless every
	 * such feed is already known to be long late.
	 */
	| { kind: 'unconfirmed'; late?: boolean };

/**
 * What a feed says now. The feed's own times decide whether that is current: the few seconds the
 * proxy may keep a live answer do not. An answer left from before an outage says nothing.
 */
function currentAnswer<T extends { city: string }>(result: EngineResult<T> | null, city: string) {
	return result?.kind === 'answer' && result.answer.city === city && !result.lastGood
		? result.answer
		: null;
}

/** Where a trip is now: on a vehicle, in the trip updates, ended, or in no live feed. */
export async function findTrip(
	id: TripId,
	city: CityId,
	provider: Pick<PublicCity, 'inputs'>,
	visitorIp: string | null,
	signal?: AbortSignal,
): Promise<FoundTrip> {
	const tripQuestion = cityQuestion(city, '/live-trips');
	tripQuestion.parameters.trip = id;
	const { vehicle_positions, trip_updates } = provider.inputs;
	const [positions, trips] = await Promise.all([
		vehicle_positions
			? query(cityQuestion(city, '/live'), captureSnapshotSchema, visitorIp, false, signal)
			: null,
		trip_updates ? query(tripQuestion, captureTripScopeSchema, visitorIp, false, signal) : null,
	]);
	const now = Date.now();
	const location = currentAnswer(positions, city);
	const feed = location ? captureFamily(location, 'vehicle_positions') : undefined;
	const captured = feed?.captured_at;
	const located = (at: number) =>
		captureFeedHealth(feed, at, { publishedAt: location?.published_at });
	if (location && captured && located(now).state === 'live') {
		const vehicle = location.vehicle_positions?.find(
			(row) =>
				row.trip_id === id &&
				!isVehicleStale(
					fixAgeS(row.observed_at, captured, now),
					STALE_CUTOFF_S + feed.source_lag_seconds,
				),
		);
		if (vehicle) return { kind: 'vehicle', id: vehicle.vehicle_id ?? vehicle.id };
	}
	const updates = currentAnswer(trips, city);
	const reported = (at: number) =>
		captureFeedHealth(updates?.feed.family === 'trip_updates' ? updates.feed : undefined, at);
	const trip =
		reported(now).state === 'live'
			? updates?.trip_updates.find((row) => row.trip_id === id)
			: undefined;
	// GTFS-Realtime trip relationships CANCELED and DELETED.
	if (trip?.relationship === 3 || trip?.relationship === 7)
		return { kind: 'ended', line: trip.route_id };
	if (trip) return { kind: 'reported', trip };
	// Every feed the city publishes has to answer before a trip in none of them is called gone.
	const published = [...(vehicle_positions ? [located] : []), ...(trip_updates ? [reported] : [])];
	const silent = published.filter((health) => health(now).state !== 'live');
	if (silent.length)
		return {
			kind: 'unconfirmed',
			// Stale ten minutes ago already, by the feed's own limits.
			late: silent.every((health) => {
				const before = health(now - LONG_LATE_MS);
				return before.state === 'stale' && before.age !== null;
			}),
		};
	// A trip only an old position names has ended; an ID in no current feed may be a typo.
	const last = location?.vehicle_positions?.find((row) => row.trip_id === id && row.route_id);
	return last ? { kind: 'ended', line: last.route_id } : { kind: 'unknown' };
}

/** A trip's address always leads elsewhere: once found, or known to be gone, it is loaded again. */
export function tripReading(found: FoundTrip): IdentityReading {
	if (found.kind !== 'unconfirmed')
		return { kind: 'answer', answer: { state: 'available', refresh: true } };
	return found.late
		? { kind: 'answer', answer: { state: 'available', refresh: true, late: true } }
		: { kind: 'busy' };
}
