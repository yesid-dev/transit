import type { CityId, LineId, StopId } from "../../../contracts/v2.ts";
import type { LiveStore } from "./live-source.ts";
import { readLiveTrips, type LiveTripFeed, type LiveTripReadOptions } from "./live-trips.ts";

const DEFAULT_LIMIT = 12;
const PAST_GRACE_SECONDS = 60;
const CANCELLED_HORIZON_SECONDS = 3600;
const STALE_AGE_SECONDS = 180;

export type ArrivalStatus = "cancelled" | "skipped" | "no_data" | "scheduled";

export interface LiveArrivalEntry {
  stop_id: string;
  route_id: string | null;
  direction_id: number | string | null;
  trip_id: string | null;
  headsign: string | null;
  eta_utc: string | null;
  scheduled_utc: string | null;
  minutes_away: number;
  delay_seconds: number | null;
  status: ArrivalStatus;
}

export interface LiveArrivalsBoard {
  version: 2;
  city: string;
  stops: string[];
  lines: string[] | null;
  generated_at_utc: string;
  feed: {
    captured_at_utc: string | null;
    feed_timestamp_utc: string | null;
    age_seconds: number | null;
    stale: boolean | null;
  };
  arrivals: LiveArrivalEntry[];
}

function toEpochSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === "string" && value) {
    if (/^\d+$/.test(value)) {
      const num = Number(value);
      return num > 1e12 ? Math.floor(num / 1000) : num;
    }
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return null;
}

function isoFromEpoch(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

// GTFS-RT TripDescriptor.ScheduleRelationship (gtfs-realtime.proto):
// 0 SCHEDULED, 1 ADDED, 2 UNSCHEDULED, 3 CANCELED, 5 REPLACEMENT, 6 DUPLICATED, 7 DELETED, 8 NEW.
const TRIP_RELATIONSHIP_CANCELED = 3;
const TRIP_RELATIONSHIP_DELETED = 7;

// GTFS-RT TripUpdate.StopTimeUpdate.ScheduleRelationship (gtfs-realtime.proto):
// 0 SCHEDULED, 1 SKIPPED, 2 NO_DATA, 3 UNSCHEDULED.
const STOP_RELATIONSHIP_SKIPPED = 1;
const STOP_RELATIONSHIP_NO_DATA = 2;

function normalizeStatus(tripRel: unknown, stopRel: unknown): ArrivalStatus {
  const trip = typeof tripRel === "string" ? tripRel.toLowerCase() : "";
  const stop = typeof stopRel === "string" ? stopRel.toLowerCase() : "";
  if (
    tripRel === TRIP_RELATIONSHIP_CANCELED ||
    tripRel === TRIP_RELATIONSHIP_DELETED ||
    trip === "canceled" ||
    trip === "cancelled" ||
    trip === "deleted"
  ) {
    return "cancelled";
  }
  if (stopRel === STOP_RELATIONSHIP_SKIPPED || stop === "skipped") return "skipped";
  if (stopRel === STOP_RELATIONSHIP_NO_DATA || stop === "no_data") return "no_data";
  return "scheduled";
}

export async function readLiveArrivals(
  store: LiveStore,
  city: CityId,
  { stops, lines = null, limit = DEFAULT_LIMIT }: { stops: StopId[]; lines?: LineId[] | null; limit?: number },
  { nowMs = Date.now(), ...reading }: LiveTripReadOptions & { nowMs?: number } = {},
): Promise<LiveArrivalsBoard | null> {
  const results = await Promise.all(
    stops.map((stopId) => readLiveTrips(store, city, { kind: "stop", id: stopId }, reading)),
  );
  if (results.every((entry) => entry === null)) return null;

  const lineFilter = lines ? new Set(lines) : null;
  const nowSec = Math.floor(nowMs / 1000);
  const seen = new Set<string>();
  const candidates: Array<{ eta: number; entry: LiveArrivalEntry }> = [];
  let feed: LiveTripFeed | null = null;

  for (let index = 0; index < stops.length; index += 1) {
    const stopId = stops[index];
    const result = results[index];
    if (!stopId || !result) continue;
    if (!feed && result.feed) feed = result.feed;
    for (const update of result.trip_updates ?? []) {
      if (lineFilter && (!update.route_id || !lineFilter.has(update.route_id))) continue;
      for (const stop of update.stops ?? []) {
        const key = `${stopId}|${update.trip_id ?? ""}|${stop.sequence ?? ""}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const status = normalizeStatus(update.relationship, stop.relationship);
        const predicted = toEpochSeconds(stop.arrival) ?? toEpochSeconds(stop.departure);
        const scheduled = toEpochSeconds(stop.scheduled_arrival) ?? toEpochSeconds(stop.scheduled_departure);
        const eta = predicted ?? scheduled;
        if (eta === null) continue;
        if (eta < nowSec - PAST_GRACE_SECONDS) continue;
        if (status === "cancelled" && eta > nowSec + CANCELLED_HORIZON_SECONDS) continue;

        const rawDelay = stop.arrival_delay ?? stop.departure_delay ?? update.delay;
        const delaySeconds =
          typeof rawDelay === "number" && Number.isFinite(rawDelay)
            ? Math.round(rawDelay)
            : predicted !== null && scheduled !== null
              ? predicted - scheduled
              : null;

        candidates.push({
          eta,
          entry: {
            stop_id: stopId,
            route_id: update.route_id ?? null,
            direction_id: update.direction_id ?? null,
            trip_id: update.trip_id ?? null,
            headsign: update.trip_headsign ?? null,
            eta_utc: isoFromEpoch(eta),
            scheduled_utc: isoFromEpoch(scheduled),
            minutes_away: Math.max(0, Math.round((eta - nowSec) / 60)),
            delay_seconds: delaySeconds,
            status,
          },
        });
      }
    }
  }

  candidates.sort((left, right) => {
    if (left.eta !== right.eta) return left.eta - right.eta;
    return String(left.entry.route_id ?? "").localeCompare(String(right.entry.route_id ?? ""));
  });

  const capturedEpoch = toEpochSeconds(feed?.captured_at_utc ?? feed?.captured_at);
  const feedEpoch = toEpochSeconds(feed?.source_at ?? feed?.feed_timestamp_utc ?? feed?.timestamp);
  const refEpoch = capturedEpoch ?? feedEpoch;
  const ageSeconds = refEpoch !== null ? Math.max(0, nowSec - refEpoch) : null;

  return {
    version: 2,
    city,
    stops,
    lines,
    generated_at_utc: new Date(nowMs).toISOString(),
    feed: {
      captured_at_utc: isoFromEpoch(capturedEpoch),
      feed_timestamp_utc: isoFromEpoch(feedEpoch),
      age_seconds: ageSeconds,
      stale: ageSeconds !== null ? ageSeconds > STALE_AGE_SECONDS : null,
    },
    arrivals: candidates.slice(0, limit).map((item) => item.entry),
  };
}
