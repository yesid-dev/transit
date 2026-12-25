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

export type FoundTrip =
	| { kind: 'vehicle'; id: string }
	| { kind: 'reported'; trip: CaptureTripReport['trip_updates'][number] }
	/** An ended trip names its line when any live row still carries it, even a stale one. */
	| { kind: 'ended'; line: string | null | undefined }
	| { kind: 'unknown' }
	/** The live feeds are late, busy or out of reach: a moment later they may know the trip. */
	| { kind: 'unconfirmed' };

function currentAnswer<T extends { city: string }>(result: EngineResult<T> | null, city: string) {
	return result?.kind === 'answer' &&
		result.answer.city === city &&
		!result.lastGood &&
		!result.cacheStale
		? result.answer
		: null;
}

/** Where a trip is now: on a vehicle, in the trip updates, ended, or in no live feed. */
export async function findTrip(
	id: TripId,
	city: CityId,
	provider: Pick<PublicCity, 'inputs'>,
	visitorIp: string | null,
): Promise<FoundTrip> {
	const tripQuestion = cityQuestion(city, '/live-trips');
	tripQuestion.parameters.trip = id;
	const { vehicle_positions, trip_updates } = provider.inputs;
	const [positions, trips] = await Promise.all([
		vehicle_positions ? query(cityQuestion(city, '/live'), captureSnapshotSchema, visitorIp) : null,
		trip_updates ? query(tripQuestion, captureTripScopeSchema, visitorIp) : null,
	]);
	const now = Date.now();
	const location = currentAnswer(positions, city);
	const feed = location ? captureFamily(location, 'vehicle_positions') : undefined;
	const captured = feed?.captured_at;
	let located = false;
	if (
		location &&
		captured &&
		captureFeedHealth(feed, now, { publishedAt: location.published_at }).state === 'live'
	) {
		located = true;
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
	const reported =
		updates?.feed.family === 'trip_updates' &&
		captureFeedHealth(updates.feed, now).state === 'live';
	const trip = reported ? updates.trip_updates.find((row) => row.trip_id === id) : undefined;
	// GTFS-Realtime trip relationships CANCELED and DELETED.
	if (trip?.relationship === 3 || trip?.relationship === 7)
		return { kind: 'ended', line: trip.route_id };
	if (trip) return { kind: 'reported', trip };
	// Every feed the city publishes has to answer before a trip in none of them is called gone.
	if ((vehicle_positions && !trip_updates && !located) || (trip_updates && !reported))
		return { kind: 'unconfirmed' };
	// A trip seen earlier in the live positions ended; an ID never seen may be a typo.
	const last =
		positions?.kind === 'answer' && positions.answer.city === city
			? positions.answer.vehicle_positions?.find((row) => row.trip_id === id && row.route_id)
			: undefined;
	return last ? { kind: 'ended', line: last.route_id } : { kind: 'unknown' };
}

/** A trip's address always leads elsewhere: once found, or known to be gone, it is loaded again. */
export function tripReading(found: FoundTrip): IdentityReading {
	return found.kind === 'unconfirmed'
		? { kind: 'busy' }
		: { kind: 'answer', answer: { state: 'available', refresh: true } };
}
