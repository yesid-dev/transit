import type { RecordSeries } from '#lib/server/engine.ts';
import { serviceClockParts } from '#lib/utils/serviceDate.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { classifyDelay } from '#lib/live/statusBands.ts';
import { stopPrediction } from '#lib/live/stopPrediction.ts';
import {
	captureFamily,
	type CaptureSnapshot,
	type CaptureTripReport,
} from '#lib/live/captureSnapshot.ts';
import { captureFeedHealth } from '#lib/live/feedHealth.ts';

export type LineMainStop = Pick<ScheduleEdition['stops'][number], 'id' | 'name' | 'code'>;

export function selectMainStops(
	stops: ScheduleEdition['stops'],
	directions: NonNullable<ScheduleEdition['route_directions']>[string],
): LineMainStop[] {
	const firstStops = new Set(
		directions.flatMap(({ stops }) => (stops?.[0]?.id ? [stops[0].id] : [])),
	);
	const patternedStops = new Set(
		directions.flatMap(({ stops }) => stops?.map(({ id }) => id) ?? []),
	);
	return stops
		.filter(({ id }) => patternedStops.size === 0 || patternedStops.has(id))
		.toSorted(
			(a, b) =>
				Number(firstStops.has(b.id)) - Number(firstStops.has(a.id)) ||
				(b.routes?.length ?? 0) - (a.routes?.length ?? 0),
		)
		.slice(0, 5)
		.map(({ id, name, code }) => ({ id, name, code }));
}

export function lineVehicleRows(snapshot: CaptureSnapshot | null, line: string, now: number) {
	const feed = captureFamily(snapshot, 'vehicle_positions');
	if (
		!snapshot?.vehicle_positions ||
		!feed?.captured_at ||
		captureFeedHealth(feed, now, { publishedAt: snapshot.published_at }).state !== 'live'
	)
		return null;
	const delayReady =
		captureFeedHealth(captureFamily(snapshot, 'trip_updates'), now).state === 'live';
	const rows = new Map<string, LiveVehicleRow>();
	for (const vehicle of snapshot.vehicle_positions) {
		if (vehicle.route_id !== line) continue;
		const reportedAt = vehicle.observed_at ? Date.parse(vehicle.observed_at) : null;
		const age = now - (reportedAt ?? Date.parse(feed.captured_at));
		if (age < -5000 || age >= (90 + feed.source_lag_seconds) * 1000) continue;
		const id = vehicle.vehicle_id ?? vehicle.id;
		const previous = rows.get(id);
		if (previous && (previous.reportedAt ?? 0) >= (reportedAt ?? 0)) continue;
		const delay = delayReady ? vehicle.delay : null;
		rows.set(id, {
			id,
			...(vehicle.label ? { label: vehicle.label } : {}),
			vehicleId: vehicle.vehicle_id,
			delay,
			status: classifyDelay(delay),
			toward: vehicle.direction_id,
			stop: vehicle.stop_id,
			reportedAt,
			lon: vehicle.longitude,
			lat: vehicle.latitude,
		});
	}
	return [...rows.values()];
}

export type LiveVehicleRow = {
	id: string;
	label?: string | null;
	vehicleId: string | null;
	delay: number | null;
	status: ReturnType<typeof classifyDelay>;
	toward: number | null;
	stop: string | null;
	reportedAt: number | null;
	lon: number;
	lat: number;
};

export function lineSilentCount(snapshot: CaptureSnapshot | null, line: string, now: number) {
	if (
		!snapshot?.non_responding_by_route ||
		captureFeedHealth(captureFamily(snapshot, 'vehicle_positions'), now, {
			publishedAt: snapshot.published_at,
		}).state !== 'live' ||
		captureFeedHealth(captureFamily(snapshot, 'trip_updates'), now).state !== 'live'
	)
		return null;
	return snapshot.non_responding_by_route.find(({ route_id }) => route_id === line)?.count ?? 0;
}

export function nextStopPredictions(
	report: CaptureTripReport | null,
	now: number,
	headsigns?: Readonly<Record<number, string>>,
) {
	const result = new Map<
		string,
		NonNullable<ReturnType<typeof stopPrediction>> & { trip: string }
	>();
	if (!report || captureFeedHealth(report.feed, now).state !== 'live') return result;
	for (const trip of report.trip_updates) {
		for (const stop of trip.stops) {
			if (!stop.stop_id) continue;
			const reading = stopPrediction(trip, stop, now, headsigns);
			if (!reading || (result.get(stop.stop_id)?.predictedAt ?? Infinity) <= reading.predictedAt)
				continue;
			result.set(stop.stop_id, { trip: trip.trip_id, ...reading });
		}
	}
	return result;
}

export const delayStatuses = ['early', 'on_time', 'late', 'unknown'] as const;
export function vehicleCounts(rows: readonly LiveVehicleRow[]) {
	const counts = { early: 0, on_time: 0, late: 0, unknown: 0 };
	for (const row of rows) counts[row.status] += 1;
	return counts;
}

const weekdayKeys: Record<string, string> = { Sat: 'saturday', Sun: 'sunday' };

/**
 * The day's first scheduled trip, when it has not left yet: the record's first departure for
 * today's day type, only when every day of that type in the record agrees on it.
 */
export function firstTripAhead(
	boundaries: Pick<RecordSeries, 'cells'> | undefined,
	now: number,
	timeZone: string,
): string | null {
	if (!boundaries || !Number.isFinite(now)) return null;
	const parts = new Intl.DateTimeFormat('en-US', {
		weekday: 'short',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
		timeZone,
	}).formatToParts(new Date(now));
	const part = (type: Intl.DateTimeFormatPartTypes) =>
		parts.find((entry) => entry.type === type)?.value ?? '';
	const dayType = weekdayKeys[part('weekday')] ?? 'weekday';
	const times = new Set(
		boundaries.cells
			.filter(({ key }) => key.day_type === dayType)
			.flatMap(({ evidence }) => evidence.boundary_departures ?? [])
			.filter(({ measure }) => measure === 'first_trip')
			.map(({ scheduled_departure }) => scheduled_departure),
	);
	const [first] = times;
	if (times.size !== 1 || first === undefined) return null;
	const clock = serviceClockParts(first);
	if (!clock) return null;
	const minutes = Number(part('hour')) * 60 + Number(part('minute'));
	return minutes < clock.hours * 60 + clock.minutes ? first : null;
}
