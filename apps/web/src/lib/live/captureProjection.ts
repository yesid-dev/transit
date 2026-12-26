import type { AlertsFile } from '#lib/schemas/alerts.ts';
import type { NetworkFile, OccupancyMix } from '#lib/schemas/network.ts';
import type { StopDeparture, StopDeparturesFile } from '#lib/schemas/stop_departures.ts';
import type { StopEta, Trip, TripsFile } from '#lib/schemas/trips.ts';
import type { IsoUtc, OccupancyCode } from '#lib/schemas/types.ts';
import type { VehiclesFile } from '#lib/schemas/vehicles.ts';
import { classifyDelay } from '#lib/live/statusBands.ts';
import { translationForLocale, untaggedTranslation } from '#lib/site/agencyMessages.ts';
import {
	activeFeedPause,
	captureFamily,
	type CaptureEvidence,
	type CaptureFamily,
	type CaptureSnapshot,
	type CaptureTripReport,
} from './captureSnapshot';
import { captureFeedHealth } from './feedHealth';
import { stopPredictions } from './stopPrediction';

const occupancyByCode: readonly OccupancyCode[] = [
	'empty',
	'many_seats',
	'few_seats',
	'standing',
	'standing',
	'full',
];
/** GTFS-RT occupancy codes past the five levels: not accepting, no data, not boardable. */
const occupancyStateByCode = {
	6: 'not_accepting',
	7: 'no_data',
	8: 'not_boardable',
} as const satisfies Record<number, string>;

export function occupancyState(code: number | null | undefined) {
	return code != null && code in occupancyStateByCode
		? occupancyStateByCode[code as keyof typeof occupancyStateByCode]
		: null;
}

function asIsoUtc(value: string): IsoUtc {
	return value as IsoUtc;
}

function minute(delay: number | null): number | null {
	return delay == null ? null : Math.sign(delay) * Math.round(Math.abs(delay) / 60) + 0;
}

function captureFeed(snapshot: CaptureSnapshot, family: CaptureFamily, now: number) {
	const feed = captureFamily(snapshot, family);
	const paused = activeFeedPause(feed, now) != null;
	if (!feed || (!feed.captured_at && !paused))
		throw new Error(
			`Live feed ${family}: ${captureFeedHealth(feed, now, { publishedAt: snapshot.published_at }).state}`,
		);
	return { feed, capturedAt: feed.captured_at ?? snapshot.published_at, paused };
}

function publication(city: string, feed: { family: CaptureFamily; captured_at: string }) {
	return {
		schema_version: 2,
		generated_utc: asIsoUtc(feed.captured_at),
		// Each feed can keep serving its previous capture while other feeds advance.
		publish_generation_id: `${city}@${feed.family}:${feed.captured_at}`,
		methodology_version: 'capture-live-v2',
	};
}

export function captureVehicles(
	snapshot: CaptureSnapshot,
	now: number,
): VehiclesFile & CaptureEvidence {
	const { feed, capturedAt, paused } = captureFeed(snapshot, 'vehicle_positions', now);
	const captured = asIsoUtc(capturedAt);
	if (snapshot.vehicle_positions == null && !paused)
		throw new Error('Vehicle positions unavailable');
	const tripFeed = captureFamily(snapshot, 'trip_updates');
	const usableDelay = captureFeedHealth(tripFeed, now).state === 'live';
	const positions = paused ? [] : (snapshot.vehicle_positions ?? []);
	return {
		...publication(snapshot.city, { family: feed.family, captured_at: capturedAt }),
		vehicles: positions.map((vehicle) => {
			const delay = usableDelay ? vehicle.delay : null;
			return {
				id: vehicle.vehicle_id ?? vehicle.id,
				...(vehicle.label ? { label: vehicle.label } : {}),
				route: vehicle.route_id,
				trip: vehicle.trip_id,
				direction_id: vehicle.direction_id,
				route_type: vehicle.route_type ?? null,
				lat: vehicle.latitude,
				lon: vehicle.longitude,
				bearing: vehicle.bearing == null ? null : Math.round(vehicle.bearing) % 360,
				speed_kmh: vehicle.speed_mps == null ? null : Math.round(vehicle.speed_mps * 3.6),
				status: classifyDelay(delay),
				delay_min: minute(delay),
				occupancy: occupancyByCode[vehicle.occupancy ?? -1] ?? null,
				occupancy_state: occupancyState(vehicle.occupancy),
				occupancy_percentage: vehicle.occupancy_percentage ?? null,
				next_stop: vehicle.stop_id,
				updated_utc: captured,
				reported_utc: vehicle.observed_at == null ? null : asIsoUtc(vehicle.observed_at),
			};
		}),
		captureFeed: feed,
		capturePublishedAt: snapshot.published_at,
		captureRevision: JSON.stringify([snapshot.published_at, feed, usableDelay, paused]),
	};
}

function stopEta(
	stop: CaptureTripReport['trip_updates'][number]['stops'][number],
	usableDelay: boolean,
): StopEta | null {
	const seconds = stop.departure ?? stop.arrival;
	if (!stop.stop_id || seconds == null || seconds > 8.64e12 || [1, 2].includes(stop.relationship)) {
		return null;
	}
	const delay = usableDelay
		? stop.departure == null
			? stop.arrival_delay
			: stop.departure_delay
		: null;
	return {
		stop: stop.stop_id,
		eta_utc: asIsoUtc(new Date(seconds * 1000).toISOString()),
		delay_min: minute(delay),
		status: classifyDelay(delay),
	};
}

export function captureTrips(report: CaptureTripReport, now: number): TripsFile & CaptureEvidence {
	const feed = report.feed;
	const paused = activeFeedPause(feed, now);
	const usableDelay = captureFeedHealth(feed, now).state === 'live';
	const captured = feed.captured_at ?? paused?.from ?? null;
	if (!captured) throw new Error('Trip updates unavailable');
	const trips: Record<string, Trip> = {};
	for (const update of paused ? [] : report.trip_updates) {
		const scheduledStops = update.stops.length
			? update.stops.flatMap((stop) =>
					stop.stop_id
						? [
								{
									stop: stop.stop_id,
									sequence: stop.sequence,
									departure: stop.scheduled_departure ?? null,
								},
							]
						: [],
				)
			: undefined;
		trips[update.trip_id] = {
			route: update.route_id,
			...(update.start_time ? { start_time: update.start_time } : {}),
			...(update.trip_headsign ? { headsign: update.trip_headsign } : {}),
			...(update.scheduled_start != null
				? {
						first_departure: {
							stop: update.scheduled_origin ?? null,
							departure: update.scheduled_start,
						},
					}
				: {}),
			...(update.direction_id === null ? {} : { direction_id: update.direction_id }),
			...(scheduledStops ? { scheduled_stops: scheduledStops } : {}),
			status: classifyDelay(usableDelay ? update.delay : null),
			delay_min: minute(usableDelay ? update.delay : null),
			stops: update.stops.flatMap((stop) => {
				const eta = stopEta(stop, usableDelay);
				return eta ? [eta] : [];
			}),
		};
	}
	return {
		...publication(report.city, { ...feed, captured_at: captured }),
		feed_captured_utc: asIsoUtc(captured),
		trips,
		captureFeed: feed,
		captureRevision: JSON.stringify([feed, usableDelay]),
	};
}

export function captureDepartures(
	report: CaptureTripReport,
	now: number,
	projectedTrips?: TripsFile & CaptureEvidence,
): StopDeparturesFile & CaptureEvidence {
	const trips = projectedTrips ?? captureTrips(report, now);
	const usableDelay = captureFeedHealth(report.feed, now).state === 'live';
	const stops: Record<string, StopDeparture[]> = {};
	for (const [id, rows] of stopPredictions(report, now)) {
		stops[id] = rows.map((row) => {
			const delay = usableDelay ? row.delay : null;
			return {
				route: row.line,
				trip: row.trip,
				eta_utc: asIsoUtc(new Date(row.predictedAt).toISOString()),
				delay_min: minute(delay),
				status: classifyDelay(delay),
				...(row.start ? { direction_id: row.direction, start_time: row.start } : {}),
			};
		});
	}
	return {
		generated_utc: trips.generated_utc,
		feed_captured_utc: trips.feed_captured_utc,
		stops,
		captureFeed: trips.captureFeed,
		captureRevision: trips.captureRevision,
	};
}

function severity(level: string | null): 'critical' | 'high' | 'watch' {
	const normalized = level?.toUpperCase();
	if (normalized === 'SEVERE' || normalized === 'CRITICAL') return 'critical';
	return ['WARNING', 'HIGH', 'MAJOR'].includes(normalized ?? '') ? 'high' : 'watch';
}

const delayBands = [null, -5, -2, 0, 2, 5, 10, 15, null] as const;

function delayHistogram(delays: readonly number[]) {
	if (!delays.length) return null;
	return delayBands.slice(0, -1).map((lo_min, index) => {
		const hi_min = delayBands[index + 1] ?? null;
		let count = 0;
		for (const delay of delays) {
			if ((lo_min == null || delay >= lo_min) && (hi_min == null || delay < hi_min)) {
				count += 1;
			}
		}
		return { lo_min, hi_min, count };
	});
}

export function captureAlertsMeta(snapshot: CaptureSnapshot, now: number) {
	const { feed, capturedAt, paused } = captureFeed(snapshot, 'alerts', now);
	if (snapshot.alerts == null && !paused) throw new Error('Alerts unavailable');
	return {
		...publication(snapshot.city, { family: feed.family, captured_at: capturedAt }),
		feed_captured_utc: asIsoUtc(capturedAt),
		captureFeed: feed,
		captureRevision: JSON.stringify([snapshot.published_at, feed, paused]),
	};
}

export function captureAlerts(
	snapshot: CaptureSnapshot,
	now: number,
): AlertsFile & CaptureEvidence {
	const meta = captureAlertsMeta(snapshot, now);
	const captured = meta.feed_captured_utc;
	const rows = activeFeedPause(meta.captureFeed, now) ? [] : (snapshot.alerts ?? []);
	return {
		...meta,
		alerts: rows.map((alert, index) => {
			const headerFr = translationForLocale(alert.header, 'fr');
			const headerEn = translationForLocale(alert.header, 'en');
			const headerPrimary = headerFr ?? untaggedTranslation(alert.header);
			const descFr = translationForLocale(alert.description, 'fr');
			const descEn = translationForLocale(alert.description, 'en');
			const descPrimary = descFr ?? untaggedTranslation(alert.description);
			const urlFr = translationForLocale(alert.url, 'fr');
			const urlEn = translationForLocale(alert.url, 'en');
			const urlPrimary = urlFr ?? untaggedTranslation(alert.url);
			return {
				id: alert.id,
				severity: severity(alert.severity),
				header_key: headerPrimary ?? headerEn ?? '',
				header_text: headerPrimary ?? '',
				header_text_en: headerEn,
				description: descPrimary,
				description_en: descEn,
				url: urlPrimary,
				url_en: urlEn,
				message: {
					snapshot_id: `${snapshot.city}@alerts:${captured}`,
					alert_index: index,
					captured_utc: captured,
					header_language: headerFr ? 'fr' : null,
					description_language: descFr ? 'fr' : null,
					url_language: urlFr ? 'fr' : null,
				},
				cause: alert.cause,
				effect: alert.effect,
				severity_level: alert.severity,
				routes: alert.routes,
				stops: alert.stops,
				start_utc: alert.periods[0]?.[0] == null ? null : asIsoUtc(alert.periods[0][0]),
				end_utc: alert.periods[0]?.[1] == null ? null : asIsoUtc(alert.periods[0][1]),
				active_periods: alert.periods.map(([start_utc, end_utc]) => ({
					start_utc: start_utc == null ? null : asIsoUtc(start_utc),
					end_utc: end_utc == null ? null : asIsoUtc(end_utc),
				})),
			};
		}),
	};
}

export interface CaptureNetworkCut {
	/** Keep only this vehicle type (GTFS route_type). */
	routeType?: number;
	/** Each line's vehicle type, for publications older than the per-vehicle `route_type`. */
	routeTypesById?: ReadonlyMap<string, number | null | undefined>;
}

/** Each line's vehicle type, from a schedule's or routes index's lines. */
export function routeTypeMap(
	routes: readonly { id: string; type?: number | null }[] | null | undefined,
): ReadonlyMap<string, number | null | undefined> {
	return new Map((routes ?? []).map((route) => [route.id, route.type]));
}

/** A vehicle's type: its own `route_type`, else its line's. */
export function vehicleRouteType(
	vehicle: { route_type?: number | null; route?: string | null },
	routeTypesById?: ReadonlyMap<string, number | null | undefined>,
): number | null {
	return vehicle.route_type ?? (vehicle.route ? routeTypesById?.get(vehicle.route) : null) ?? null;
}

function modeTotals(snapshot: CaptureSnapshot, routeType: number | undefined) {
	if (routeType === undefined) {
		return {
			scheduled: snapshot.scheduled_now,
			silent: snapshot.non_responding,
			cancelled: snapshot.cancelled_now,
		};
	}
	// An older publication has no per-type totals: the city's would overstate one mode.
	if (snapshot.by_route_type == null) return { scheduled: null, silent: null, cancelled: null };
	const counts = snapshot.by_route_type[String(routeType)];
	return {
		scheduled: counts?.scheduled_now ?? 0,
		silent: counts?.non_responding ?? 0,
		cancelled: counts?.cancelled_now ?? 0,
	};
}

export function captureNetwork(
	snapshot: CaptureSnapshot,
	now: number,
	projectedVehicles?: VehiclesFile & CaptureEvidence,
	cut: CaptureNetworkCut = {},
): NetworkFile & CaptureEvidence {
	const { routeType, routeTypesById } = cut;
	const projected = projectedVehicles ?? captureVehicles(snapshot, now);
	const positions =
		routeType === undefined
			? projected
			: {
					...projected,
					vehicles: projected.vehicles.filter(
						(vehicle) => vehicleRouteType(vehicle, routeTypesById) === routeType,
					),
				};
	const { scheduled, silent, cancelled } = modeTotals(snapshot, routeType);
	const silentTypes = new Map(routeTypesById);
	for (const trip of snapshot.silent_trips ?? []) {
		if (trip.route_type != null) silentTypes.set(trip.route_id, trip.route_type);
	}
	const ofMode = (routeId: string, own?: number | null) =>
		routeType === undefined || (own ?? silentTypes.get(routeId)) === routeType;
	const measured =
		scheduled != null &&
		silent != null &&
		silent <= scheduled &&
		Object.values(snapshot.feeds).every(
			(feed) =>
				feed.family === 'alerts' ||
				captureFeedHealth(feed, now, { publishedAt: snapshot.published_at }).state === 'live',
		);
	const status_dist = { on_time: 0, early: 0, late: 0, unknown: 0 };
	const occupancy = { empty: 0, many_seats: 0, few_seats: 0, standing: 0, full: 0 };
	let occupancyTotal = 0;
	const delays: number[] = [];
	for (const vehicle of positions.vehicles) {
		status_dist[vehicle.status] += 1;
		if (vehicle.occupancy) {
			occupancy[vehicle.occupancy] += 1;
			occupancyTotal += 1;
		}
		if (vehicle.delay_min != null) delays.push(vehicle.delay_min);
	}
	delays.sort((a, b) => a - b);
	const classified = positions.vehicles.length - status_dist.unknown;
	const percentage = (count: number, total: number) => Math.round((count * 100) / total);
	const percentile = (share: number) => {
		if (!delays.length) return null;
		const index = share * (delays.length - 1);
		// `index` lies in [0, delays.length - 1] for a share in [0, 1].
		const low = delays[Math.floor(index)]!;
		const high = delays[Math.ceil(index)]!;
		return Math.round(low + (high - low) * (index % 1));
	};
	const occupancy_mix: OccupancyMix | null =
		occupancyTotal > 0
			? {
					empty: occupancy.empty / occupancyTotal,
					many_seats: occupancy.many_seats / occupancyTotal,
					few_seats: occupancy.few_seats / occupancyTotal,
					standing: occupancy.standing / occupancyTotal,
					full: occupancy.full / occupancyTotal,
				}
			: null;
	return {
		generated_utc: positions.generated_utc,
		vehicles_in_service: positions.vehicles.length,
		on_time_pct: classified > 0 ? percentage(status_dist.on_time, classified) : null,
		status_dist,
		delay_p50_min: percentile(0.5),
		delay_p90_min: percentile(0.9),
		delay_histogram: delayHistogram(delays),
		occupancy_mix,
		scheduled_now: measured ? scheduled : null,
		non_responding: measured ? silent : null,
		cancelled_now: measured ? (cancelled ?? null) : null,
		non_responding_by_route: measured
			? (snapshot.non_responding_by_route?.filter((row) => ofMode(row.route_id)) ?? null)
			: null,
		silent_trips: measured
			? (snapshot.silent_trips?.filter((trip) => ofMode(trip.route_id, trip.route_type)) ?? null)
			: null,
		schedule: snapshot.schedule ?? null,
		feed_freshness_s: null,
		coverage_pct: positions.vehicles.length
			? percentage(classified, positions.vehicles.length)
			: null,
		captureFeed: positions.captureFeed,
		capturePublishedAt: positions.capturePublishedAt,
		captureRevision: JSON.stringify([positions.captureRevision, measured, routeType ?? null]),
	};
}
