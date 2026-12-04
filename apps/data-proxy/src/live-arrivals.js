import { readLiveTrips } from "./live-trips.js";

const DEFAULT_LIMIT = 12;
const PAST_GRACE_SECONDS = 60;
const CANCELLED_HORIZON_SECONDS = 3600;
const STALE_AGE_SECONDS = 180;

function toEpochSeconds(value) {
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

function isoFromEpoch(seconds) {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

function normalizeStatus(tripRel, stopRel) {
  const trip = typeof tripRel === "string" ? tripRel.toLowerCase() : "";
  const stop = typeof stopRel === "string" ? stopRel.toLowerCase() : "";
  if (trip === "canceled" || trip === "cancelled" || trip === "deleted") return "cancelled";
  if (stop === "skipped") return "skipped";
  if (stop === "no_data") return "no_data";
  return "scheduled";
}

export async function readLiveArrivals(
  store,
  city,
  { stops, lines = null, limit = DEFAULT_LIMIT },
  { edgeCache = null, origin = null, waitUntil = null, nowMs = Date.now() } = {},
) {
  const results = await Promise.all(
    stops.map((stopId) =>
      readLiveTrips(store, city, { kind: "stop", id: stopId }, { edgeCache, origin, waitUntil }),
    ),
  );
  if (results.every((entry) => entry === null)) return null;

  const lineFilter = lines ? new Set(lines) : null;
  const nowSec = Math.floor(nowMs / 1000);
  const seen = new Set();
  const candidates = [];
  let feed = null;

  for (let index = 0; index < stops.length; index += 1) {
    const stopId = stops[index];
    const result = results[index];
    if (!result) continue;
    if (!feed && result.feed) feed = result.feed;
    for (const update of result.trip_updates ?? []) {
      if (lineFilter && !lineFilter.has(String(update.route_id ?? ""))) continue;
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
  const feedEpoch = toEpochSeconds(feed?.feed_timestamp_utc ?? feed?.timestamp);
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
