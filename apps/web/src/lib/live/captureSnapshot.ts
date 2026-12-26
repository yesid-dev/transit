import '#lib/site/configureBrowserValidation.ts';
import { z } from 'zod';
import {
	CAPTURE_ATTEMPT_FAILURES,
	CAPTURE_FAMILIES,
	CAPTURE_SCOPE_KINDS,
	parseCaptureScope,
	type CaptureAttemptFailure,
	type CaptureFamily,
	type CaptureFeed,
	type CaptureFeedPause,
	type CaptureScope,
	type CaptureScopeKind,
	type CaptureTripReport,
	type CityId,
	type LineId,
	type LiveStopUpdate,
	type LiveTripUpdate,
	type StopId,
	type TripId,
	type VehicleId,
} from '../../../../../contracts/v2.ts';
import { CITY_ID } from '#lib/engine/cityId.ts';
import {
	cityIdSchema,
	lineIdSchema,
	stopIdSchema,
	tripIdSchema,
	vehicleIdSchema,
} from '#lib/schemas/types.ts';
import {
	ByRouteTypeSchema,
	LiveScheduleEvidenceSchema,
	SilentTripsSchema,
} from '#lib/schemas/network.ts';
import { retryWindowMs } from '#lib/features/record/recordRetrySteps.ts';
import { retryAfterMs } from './livePoll.ts';
import { noteServerTime } from './serverTime.ts';

const stamp = z.iso.datetime({ offset: true });
const sourceStamp = stamp.nullable();
const text = z.string().nullable();
const ordinal = z.int().nonnegative().nullable();
const reading = z.number().nullable();
const optionalCount = z.int().nonnegative().nullable().optional();

const vehicleId = vehicleIdSchema();
const nullableVehicleId = vehicleId.nullable();
const nullableTripId = tripIdSchema().nullable();
const nullableLineId = lineIdSchema().nullable();
const nullableStopId = stopIdSchema().nullable();

const vehicle = z.object({
	id: vehicleId,
	vehicle_id: nullableVehicleId,
	trip_id: nullableTripId,
	start_date: text,
	start_time: text,
	route_id: nullableLineId,
	direction_id: ordinal,
	latitude: z.number().min(-90).max(90),
	longitude: z.number().min(-180).max(180),
	bearing: reading,
	speed_mps: reading,
	stop_id: nullableStopId,
	stop_sequence: ordinal,
	status: ordinal,
	occupancy: ordinal,
	occupancy_percentage: ordinal,
	observed_at: sourceStamp,
	delay: reading,
	route_type: ordinal.optional(),
	label: text.optional(),
});

const stopUpdate = z.object({
	stop_id: nullableStopId,
	sequence: ordinal,
	arrival: ordinal,
	departure: ordinal,
	scheduled_arrival: ordinal.optional(),
	scheduled_departure: ordinal.optional(),
	arrival_delay: reading,
	departure_delay: reading,
	relationship: z.int(),
}) satisfies z.ZodType<LiveStopUpdate>;

const tripUpdate = z.object({
	trip_id: tripIdSchema(),
	trip_headsign: text.optional(),
	// The timetable's first departure (epoch seconds) and stop; older publications omit them.
	scheduled_start: ordinal.optional(),
	scheduled_origin: nullableStopId.optional(),
	route_id: nullableLineId,
	direction_id: ordinal,
	start_date: text,
	start_time: text,
	relationship: z.int(),
	delay: reading,
	stops: z.array(stopUpdate),
}) satisfies z.ZodType<LiveTripUpdate>;

const translations = z.record(z.string(), z.string());
const alert = z.object({
	id: z.string(),
	header: translations,
	description: translations,
	url: translations,
	cause: text,
	effect: text,
	severity: text,
	routes: z.array(lineIdSchema()),
	stops: z.array(stopIdSchema()),
	periods: z.array(z.tuple([sourceStamp, sourceStamp])),
});

const family = z.enum(CAPTURE_FAMILIES);
const captureFeedPauseSchema = z.object({
	from: stamp,
	until: stamp,
}) satisfies z.ZodType<CaptureFeedPause>;

export const captureFeedSchema = z.object({
	family,
	captured_at: sourceStamp,
	source_at: sourceStamp,
	fresh_for_seconds: z.int().positive(),
	source_lag_seconds: z.int().nonnegative(),
	read_failed: z.boolean(),
	expected_every_seconds: z.int().positive().nullish(),
	bytes: optionalCount,
	// When the capture worker last asked the source, and the source's own failure when it failed.
	// Older answers omit both; an unrecognised failure reads as unknown, never as a parse error.
	attempted_at: stamp.nullish().catch(undefined),
	attempt_failure: z.enum(CAPTURE_ATTEMPT_FAILURES).nullish().catch(undefined),
	// Planned quiet-hours pause window; older answers omit it and malformed values read as absent.
	paused: captureFeedPauseSchema.nullish().catch(undefined),
}) satisfies z.ZodType<CaptureFeed>;

export const captureSnapshotSchema = z.object({
	version: z.literal(2),
	city: cityIdSchema(z.string().regex(CITY_ID)),
	published_at: stamp,
	stable_vehicle_ids: z.boolean().nullable(),
	feeds: z.record(z.string(), captureFeedSchema),
	vehicle_positions: z.array(vehicle).nullable(),
	alerts: z.array(alert).nullable(),
	scheduled_now: optionalCount,
	non_responding: optionalCount,
	cancelled_now: optionalCount,
	non_responding_by_route: z
		.array(z.object({ route_id: lineIdSchema(), count: z.int().nonnegative() }))
		.nullable()
		.optional(),
	silent_trips: SilentTripsSchema,
	by_route_type: ByRouteTypeSchema,
	schedule: LiveScheduleEvidenceSchema,
});

export const captureTripScopeSchema = z.object({
	version: z.literal(2),
	city: cityIdSchema(),
	feed: captureFeedSchema,
	trip_updates: z.array(tripUpdate),
}) satisfies z.ZodType<CaptureTripReport>;

const _exactStopUpdate: z.infer<typeof stopUpdate> = {} as LiveStopUpdate;
const _exactTripUpdate: z.infer<typeof tripUpdate> = {} as LiveTripUpdate;
const _exactCaptureFeed: z.infer<typeof captureFeedSchema> = {} as CaptureFeed;
const _exactCaptureTripReport: z.infer<typeof captureTripScopeSchema> = {} as CaptureTripReport;

export { CAPTURE_SCOPE_KINDS, parseCaptureScope };
export type {
	CaptureAttemptFailure,
	CaptureFamily,
	CaptureFeed,
	CaptureFeedPause,
	CaptureScope,
	CaptureScopeKind,
	CaptureTripReport,
	CityId,
	LineId,
	LiveStopUpdate,
	LiveTripUpdate,
	StopId,
	TripId,
	VehicleId,
};
export type LiveTripScope = CaptureScope | { kind: 'vehicle'; id: VehicleId };

export type CaptureSnapshot = z.infer<typeof captureSnapshotSchema>;

export function captureFamily(snapshot: CaptureSnapshot | null, family: CaptureFamily) {
	return Object.values(snapshot?.feeds ?? {}).find((feed) => feed.family === family);
}

export interface CaptureEvidence {
	readonly captureFeed?: CaptureFeed;
	readonly capturePublishedAt?: string | null;
	readonly captureRevision?: string;
}

export class CaptureScopeRefreshing extends Error {
	constructor(readonly retryAfterMs: number) {
		super('Live trip publication is refreshing');
	}
}

const PAUSE_RESUME_GRACE_SECONDS = 60;

/**
 * The declared pause window while `now` lies inside [from, until), or during the post-pause
 * resume grace [until, until + poll interval + 60 s) before the first capture at or after `until`.
 * Uses only the absolute instants written by the server, never client timezone rules.
 */
export function activeFeedPause(
	feed: CaptureFeed | undefined,
	now: number,
): CaptureFeedPause | null {
	const pause = feed?.paused;
	if (!pause || !Number.isFinite(now)) return null;
	const from = Date.parse(pause.from);
	const until = Date.parse(pause.until);
	if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || now < from) return null;
	if (now < until) return pause;
	const captured = feed.captured_at ? Date.parse(feed.captured_at) : Number.NaN;
	if (Number.isFinite(captured) && captured >= until) return null;
	const graceMs = ((feed.expected_every_seconds ?? 0) + PAUSE_RESUME_GRACE_SECONDS) * 1_000;
	return now < until + graceMs ? pause : null;
}

export function feedState(
	feed: CaptureFeed | undefined,
	now: number,
	deliveryGraceSeconds = 0,
): 'not_tracked' | 'no_live_data' | 'unknown' | 'stale' | 'refresh_unavailable' | 'live' {
	if (!feed) return 'not_tracked';
	if (!feed.captured_at) return 'no_live_data';
	const captured = Date.parse(feed.captured_at);
	const observed = feed.source_at ? Date.parse(feed.source_at) : captured;
	const age = now - captured;
	const sourceAge = now - observed;
	if (!Number.isFinite(age) || !Number.isFinite(sourceAge) || age < -5_000 || sourceAge < -5_000) {
		return 'unknown';
	}
	const limit = feed.fresh_for_seconds * 1_000;
	const deliveryGrace = deliveryGraceSeconds * 1_000;
	// A retained answer can age in transit, but delivery cannot explain an old source in a fresh capture.
	const sourceGrace = Math.min(deliveryGrace, Math.max(0, age));
	if (
		age >= limit + deliveryGrace ||
		sourceAge >= limit + feed.source_lag_seconds * 1_000 + sourceGrace
	)
		return 'stale';
	return feed.read_failed ? 'refresh_unavailable' : 'live';
}

/**
 * Whether a vehicle capture's upstream source timestamp has frozen past three declared capture
 * intervals plus the feed's expected source lag, even while Transit keeps capturing cleanly.
 */
export function captureSourceStale(feed: CaptureFeed | undefined): boolean {
	if (
		feed?.family !== 'vehicle_positions' ||
		!feed.captured_at ||
		!feed.source_at ||
		!feed.expected_every_seconds
	)
		return false;
	const captured = Date.parse(feed.captured_at);
	const observed = Date.parse(feed.source_at);
	if (!Number.isFinite(captured) || !Number.isFinite(observed)) return false;
	return (
		captured - observed > 3 * feed.expected_every_seconds * 1_000 + feed.source_lag_seconds * 1_000
	);
}

/**
 * Public capture status uses the declared vehicle capture cadence, without delivery grace: a
 * capture is late once three captures in a row are missing. With the snapshot's publication time,
 * the two legs are judged apart, each against that limit: the capture when Transit published it,
 * and the publication when the page received it. Their normal sum (a skipped capture, then a
 * publication that waits for the next round) runs past three captures, so one limit over the whole
 * age would call a healthy feed late. An upstream feed whose own source timestamp froze past the
 * same limit plus declared source lag is also stale even while captures continue on cadence.
 */
export function captureDisplayState(
	feed: CaptureFeed | undefined,
	now: number,
	publishedAt?: string | null,
): ReturnType<typeof feedState> {
	if (feed?.family !== 'vehicle_positions' || !feed.captured_at || !feed.expected_every_seconds)
		return feedState(feed, now);
	const captured = Date.parse(feed.captured_at);
	const published = publishedAt ? Date.parse(publishedAt) : Number.NaN;
	const legs = Number.isFinite(published) ? [published - captured, now - published] : [];
	const age = now - captured;
	if (!Number.isFinite(age) || age < -5_000 || legs.some((leg) => leg < -5_000)) return 'unknown';
	if (feed.source_at) {
		const observed = Date.parse(feed.source_at);
		if (!Number.isFinite(observed) || now - observed < -5_000) return 'unknown';
	}
	const limit = 3 * feed.expected_every_seconds * 1_000;
	if (legs.length ? legs.some((leg) => leg > limit) : age > limit) return 'stale';
	if (captureSourceStale(feed)) return 'stale';
	return feed.read_failed ? 'refresh_unavailable' : 'live';
}

export async function fetchCaptureSnapshot(
	city: CityId,
	signal: AbortSignal | undefined,
	fetcher: typeof fetch = fetch,
	cache?: RequestCache,
): Promise<CaptureSnapshot> {
	const response = await fetcher(`/api/live?${new URLSearchParams({ city })}`, { signal, cache });
	if (response.status === 503) {
		const retryMs = retryAfterMs(response.headers.get('retry-after'));
		if (retryMs) throw new CaptureScopeRefreshing(retryWindowMs(retryMs));
	}
	if (!response.ok) throw new Error('Live capture unavailable');
	noteServerTime(response);
	const snapshot = captureSnapshotSchema.parse(await response.json());
	if (snapshot.city !== city) throw new Error('Live capture belongs to another city');
	return snapshot;
}

export async function fetchCaptureTripScope(
	city: CityId,
	scope: CaptureScope,
	signal?: AbortSignal,
	fetcher: typeof fetch = fetch,
): Promise<CaptureTripReport> {
	const params = new URLSearchParams({ city, [scope.kind]: scope.id });
	const response = await fetcher(`/api/live-trips?${params}`, { signal });
	if (response.status === 503) {
		const retryMs = retryAfterMs(response.headers.get('retry-after'));
		const body = await response.json().catch(() => null);
		if (body?.state === 'refreshing' && retryMs) {
			throw new CaptureScopeRefreshing(retryWindowMs(retryMs));
		}
	}
	if (!response.ok) throw new Error('Live trip update unavailable');
	noteServerTime(response);
	const report = captureTripScopeSchema.parse(await response.json());
	if (report.city !== city || report.feed.family !== 'trip_updates') {
		throw new Error('Live trip update belongs to another scope');
	}
	return report;
}
