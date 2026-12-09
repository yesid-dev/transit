import type { CaptureFeed } from "../../../contracts/v2.ts";
import type { ProxyContext } from "./context.ts";
import { noStoreHeaders, noStoreResponse, preflightResponse } from "./cors.ts";
import { livePublicationCacheFor } from "./live-publication.ts";
import { tunnelLiveSource } from "./live-source.ts";
import { admit, serveQuestion } from "./questions.ts";
import { isRecord } from "./validate.ts";

export const KPI_CADENCE_SECONDS = 30;
export const KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS = 60;
export const KPI_AGGREGATE_KEY = "live/v2/kpis.json";
const MAX_AGGREGATE_BYTES = 64 * 1024;
const MAX_TOP_ROUTES = 5;
const CLOCK_FUTURE_SKEW_MS = 5_000;
const RESPONSE_HEADERS = noStoreHeaders({
  "content-type": "application/json; charset=utf-8",
});

type FeedHealth = Pick<
  CaptureFeed,
  "fresh_for_seconds" | "source_lag_seconds" | "read_failed"
> & {
  captured_at: string;
  source_at?: string;
};

interface TopRouteSummary {
  route: string;
  vehicles: number;
  avgDelayS: number | null;
}

interface SingleKpiReading {
  kind: "single";
  vehicleFeed?: FeedHealth;
  tripFeed?: FeedHealth;
  vehicles: number;
  avgDelayS: number | null;
  coverage: number | null;
  routesLive: number;
  routesTotal: number | null;
  citiesTotal: number;
  topRoutes: TopRouteSummary[];
}

interface AggregateKpiReading {
  kind: "aggregate";
  snapshotAt: string | null;
  expiresAt: string | null;
  delaysExpiresAt: string | null;
  citiesLive: number;
  citiesTotal: number;
  vehicles: number | null;
  avgDelayS: number | null;
  coverage: number | null;
  routesLive: number | null;
  routesTotal: number | null;
  topRoutes: TopRouteSummary[];
}

type KpiReading = SingleKpiReading | AggregateKpiReading;

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isNullableInt(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value));
}

function isNullableCount(value: unknown): value is number | null {
  return value === null || isNonNegativeInt(value);
}

function isNullableCoverage(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1);
}

function isNullableIsoStamp(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

function parseFeedHealth(value: unknown): FeedHealth | undefined {
  if (!isRecord(value)) return undefined;
  if (
    typeof value.captured_at !== "string" ||
    typeof value.fresh_for_seconds !== "number" ||
    !Number.isFinite(value.fresh_for_seconds) ||
    typeof value.source_lag_seconds !== "number" ||
    !Number.isFinite(value.source_lag_seconds) ||
    typeof value.read_failed !== "boolean"
  ) {
    return undefined;
  }
  const sourceAt = typeof value.source_at === "string" ? value.source_at : undefined;
  return {
    captured_at: value.captured_at,
    ...(sourceAt !== undefined ? { source_at: sourceAt } : {}),
    fresh_for_seconds: value.fresh_for_seconds,
    source_lag_seconds: value.source_lag_seconds,
    read_failed: value.read_failed,
  };
}

function parseTopRouteSummary(value: unknown, delayField: "avgDelayS" | "avg_delay_s"): TopRouteSummary | null {
  if (!isRecord(value)) return null;
  const rawDelay = value[delayField];
  if (typeof value.route !== "string" || !value.route || !isNonNegativeInt(value.vehicles)) {
    return null;
  }
  if (!isNullableInt(rawDelay)) {
    return null;
  }
  return {
    route: value.route,
    vehicles: value.vehicles,
    avgDelayS: rawDelay,
  };
}

function parseTopRoutes(value: unknown, delayField: "avgDelayS" | "avg_delay_s"): TopRouteSummary[] | null {
  if (!Array.isArray(value) || value.length > MAX_TOP_ROUTES) return null;
  const topRoutes: TopRouteSummary[] = [];
  for (const entry of value) {
    const parsed = parseTopRouteSummary(entry, delayField);
    if (!parsed) return null;
    topRoutes.push(parsed);
  }
  return topRoutes;
}

function parseOriginAggregate(value: unknown): AggregateKpiReading | null {
  if (!isRecord(value) || value.version !== 2) return null;
  if (
    !isNullableIsoStamp(value.snapshot_at) ||
    !isNullableIsoStamp(value.expires_at) ||
    !isNullableIsoStamp(value.delays_expires_at) ||
    !isNonNegativeInt(value.cities_live) ||
    !isNonNegativeInt(value.cities_total) ||
    value.cities_live > value.cities_total ||
    !isNullableCount(value.vehicles) ||
    !isNullableInt(value.avg_delay_s) ||
    !isNullableCoverage(value.coverage) ||
    !isNullableCount(value.routes_live) ||
    !isNullableCount(value.routes_total)
  ) {
    return null;
  }
  const topRoutes = parseTopRoutes(value.top_routes, "avg_delay_s");
  if (!topRoutes) return null;
  return {
    kind: "aggregate",
    snapshotAt: value.snapshot_at,
    expiresAt: value.expires_at,
    delaysExpiresAt: value.delays_expires_at,
    citiesLive: value.cities_live,
    citiesTotal: value.cities_total,
    vehicles: value.vehicles,
    avgDelayS: value.avg_delay_s,
    coverage: value.coverage,
    routesLive: value.routes_live,
    routesTotal: value.routes_total,
    topRoutes,
  };
}

function parseKpiReading(value: unknown): KpiReading | null {
  if (!isRecord(value)) return null;
  if (value.kind === "aggregate") {
    if (
      !isNullableIsoStamp(value.snapshotAt) ||
      !isNullableIsoStamp(value.expiresAt) ||
      !isNullableIsoStamp(value.delaysExpiresAt) ||
      !isNonNegativeInt(value.citiesLive) ||
      !isNonNegativeInt(value.citiesTotal) ||
      value.citiesLive > value.citiesTotal ||
      !isNullableCount(value.vehicles) ||
      !isNullableInt(value.avgDelayS) ||
      !isNullableCoverage(value.coverage) ||
      !isNullableCount(value.routesLive) ||
      !isNullableCount(value.routesTotal)
    ) {
      return null;
    }
    const topRoutes = parseTopRoutes(value.topRoutes, "avgDelayS");
    if (!topRoutes) return null;
    return {
      kind: "aggregate",
      snapshotAt: value.snapshotAt,
      expiresAt: value.expiresAt,
      delaysExpiresAt: value.delaysExpiresAt,
      citiesLive: value.citiesLive,
      citiesTotal: value.citiesTotal,
      vehicles: value.vehicles,
      avgDelayS: value.avgDelayS,
      coverage: value.coverage,
      routesLive: value.routesLive,
      routesTotal: value.routesTotal,
      topRoutes,
    };
  }
  if (
    value.kind !== "single" ||
    !isNonNegativeInt(value.vehicles) ||
    !isNullableInt(value.avgDelayS) ||
    !isNullableCoverage(value.coverage) ||
    !isNonNegativeInt(value.routesLive) ||
    !isNullableCount(value.routesTotal) ||
    !isNonNegativeInt(value.citiesTotal)
  ) {
    return null;
  }
  const topRoutes = parseTopRoutes(value.topRoutes, "avgDelayS");
  if (!topRoutes) return null;
  const vehicleFeed = value.vehicleFeed === undefined ? undefined : parseFeedHealth(value.vehicleFeed);
  if (value.vehicleFeed !== undefined && vehicleFeed === undefined) return null;
  const tripFeed = value.tripFeed === undefined ? undefined : parseFeedHealth(value.tripFeed);
  if (value.tripFeed !== undefined && tripFeed === undefined) return null;
  return {
    kind: "single",
    ...(vehicleFeed !== undefined ? { vehicleFeed } : {}),
    ...(tripFeed !== undefined ? { tripFeed } : {}),
    vehicles: value.vehicles,
    avgDelayS: value.avgDelayS,
    coverage: value.coverage,
    routesLive: value.routesLive,
    routesTotal: value.routesTotal,
    citiesTotal: value.citiesTotal,
    topRoutes,
  };
}

function isCurrentFeed(
  feed: FeedHealth | undefined,
  now: number,
  limitSeconds = Infinity,
): feed is FeedHealth {
  if (!feed || typeof feed.captured_at !== "string") return false;
  const captured = Date.parse(feed.captured_at);
  const source = Date.parse(feed.source_at ?? feed.captured_at);
  const maxAgeMs = Math.min(feed.fresh_for_seconds, limitSeconds) * 1_000;
  return feed.read_failed === false &&
    now - captured >= -CLOCK_FUTURE_SKEW_MS && now - captured < maxAgeMs &&
    now - source >= -CLOCK_FUTURE_SKEW_MS && now - source < maxAgeMs + feed.source_lag_seconds * 1_000;
}

function mean({ sum, count }: { sum: number; count: number }): number | null {
  return count ? Math.sign(sum) * Math.round(Math.abs(sum) / count) : null;
}

function summarize(
  capture: unknown,
  schedule: unknown,
  city: string,
  citiesTotal: number,
): SingleKpiReading | null {
  if (!isRecord(capture) || capture.version !== 2 || capture.city !== city || !Array.isArray(capture.vehicle_positions)) {
    return null;
  }
  const vehicles = capture.vehicle_positions;
  const observed = { sum: 0, count: 0 };
  const byRoute = new Map<string, { vehicles: number; sum: number; count: number }>();
  for (const item of vehicles) {
    if (!isRecord(item)) continue;
    const route = item.route_id;
    const delay = item.delay;
    if (typeof delay === "number" && Number.isFinite(delay)) {
      observed.sum += delay;
      observed.count++;
    }
    if (typeof route !== "string" || !route) continue;
    let entry = byRoute.get(route);
    if (!entry) {
      entry = { vehicles: 0, sum: 0, count: 0 };
      byRoute.set(route, entry);
    }
    entry.vehicles++;
    if (typeof delay === "number" && Number.isFinite(delay)) {
      entry.sum += delay;
      entry.count++;
    }
  }
  const scheduleBlock = isRecord(schedule) && isRecord(schedule.schedule) ? schedule.schedule : null;
  const routes = scheduleBlock && Array.isArray(scheduleBlock.routes) ? scheduleBlock.routes : null;
  const typedRoutes = routes
    ? routes.filter(
      (route): route is { type: number } =>
        isRecord(route) && typeof route.type === "number" && Number.isInteger(route.type),
    )
    : [];
  const topRoutes = [...byRoute.entries()]
    .sort(([a, left], [b, right]) => right.vehicles - left.vehicles || a.localeCompare(b))
    .slice(0, MAX_TOP_ROUTES)
    .map(([route, entry]) => ({ route, vehicles: entry.vehicles, avgDelayS: mean(entry) }));
  const feeds = isRecord(capture.feeds) ? capture.feeds : null;
  return {
    kind: "single",
    vehicleFeed: feeds ? parseFeedHealth(feeds.vehicle_positions) : undefined,
    tripFeed: feeds ? parseFeedHealth(feeds.trip_updates) : undefined,
    vehicles: vehicles.length,
    avgDelayS: mean(observed),
    coverage: vehicles.length ? observed.count / vehicles.length : null,
    routesLive: byRoute.size,
    routesTotal: typedRoutes.length
      ? typedRoutes.filter(({ type }) => type === 3).length
      : routes ? routes.length : null,
    citiesTotal,
    topRoutes,
  };
}

function formatUtcZ(epochMs: number): string {
  return new Date(epochMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function payload(reading: KpiReading | null, now: number, fallbackCitiesTotal: number) {
  if (reading?.kind === "aggregate") {
    const snapshotMs = reading.snapshotAt !== null ? Date.parse(reading.snapshotAt) : NaN;
    const expiresMs = reading.expiresAt !== null ? Date.parse(reading.expiresAt) : NaN;
    const usable =
      reading.citiesLive > 0 &&
      reading.vehicles !== null &&
      reading.routesLive !== null &&
      Number.isFinite(snapshotMs) &&
      Number.isFinite(expiresMs) &&
      now - snapshotMs >= -CLOCK_FUTURE_SKEW_MS &&
      now - snapshotMs < KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS * 1_000 &&
      now < expiresMs;
    const delaysExpiresMs = reading.delaysExpiresAt !== null ? Date.parse(reading.delaysExpiresAt) : NaN;
    const delaysUsable = usable && Number.isFinite(delaysExpiresMs) && now < delaysExpiresMs;
    return {
      snapshotAt: usable ? formatUtcZ(snapshotMs) : null,
      freshnessS: usable ? Math.max(0, Math.floor((now - snapshotMs) / 1_000)) : null,
      vehicles: usable ? reading.vehicles : null,
      avgDelayS: delaysUsable ? reading.avgDelayS : null,
      coverage: delaysUsable ? reading.coverage : null,
      routesLive: usable ? reading.routesLive : null,
      routesTotal: reading.routesTotal,
      topRoutes: usable
        ? reading.topRoutes.map((row) => ({ ...row, avgDelayS: delaysUsable ? row.avgDelayS : null }))
        : [],
      citiesLive: usable ? reading.citiesLive : 0,
      citiesTotal: reading.citiesTotal,
    };
  }

  if (reading === null) {
    return {
      snapshotAt: null,
      freshnessS: null,
      vehicles: null,
      avgDelayS: null,
      coverage: null,
      routesLive: null,
      routesTotal: null,
      topRoutes: [],
      citiesLive: null,
      citiesTotal: fallbackCitiesTotal || null,
    };
  }

  const usable = isCurrentFeed(reading.vehicleFeed, now, KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS);
  const delaysUsable = usable && isCurrentFeed(reading.tripFeed, now);
  const stamp = usable && reading.vehicleFeed ? Date.parse(reading.vehicleFeed.captured_at) : null;
  return {
    snapshotAt: stamp === null ? null : formatUtcZ(stamp),
    freshnessS: stamp === null ? null : Math.max(0, Math.floor((now - stamp) / 1_000)),
    vehicles: usable ? reading.vehicles : null,
    avgDelayS: delaysUsable ? reading.avgDelayS : null,
    coverage: delaysUsable ? reading.coverage : null,
    routesLive: usable ? reading.routesLive : null,
    routesTotal: reading.routesTotal,
    topRoutes: usable
      ? reading.topRoutes.map((row) => ({ ...row, avgDelayS: delaysUsable ? row.avgDelayS : null }))
      : [],
    citiesLive: usable ? 1 : 0,
    citiesTotal: reading.citiesTotal,
  };
}

type OriginAggregateLoad =
  | { status: "ok"; reading: AggregateKpiReading }
  | { status: "fallback" }
  | { status: "unavailable" };

async function loadOriginAggregate(ctx: ProxyContext): Promise<OriginAggregateLoad> {
  if (ctx.env.TRANSIT1_LIVE_ENABLED === "0") return { status: "fallback" };
  const tunnel = tunnelLiveSource(ctx);
  if (!tunnel) return { status: "fallback" };
  try {
    const object = await tunnel.get(KPI_AGGREGATE_KEY);
    if (!object) return { status: "fallback" };
    if (object.size > MAX_AGGREGATE_BYTES) {
      await object.body?.cancel();
      return { status: "unavailable" };
    }
    const parsed = parseOriginAggregate(await object.json());
    return parsed ? { status: "ok", reading: parsed } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

export async function serveLiveKpis(request: Request, ctx: ProxyContext): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  if (!["GET", "HEAD"].includes(request.method)) {
    return noStoreResponse(null, { status: 405, headers: { ...RESPONSE_HEADERS, allow: "GET, HEAD, OPTIONS" } });
  }

  const origin = new URL(request.url).origin;
  const defaultCity = ctx.defaultCity;
  const fallbackCitiesTotal = ctx.publicCities.size;
  const key = new Request(`${origin}/__transit_live_kpis/v2/all`);
  const memoKey = `${key.url}|${ctx.env.LIVE_ORIGIN ?? ""}|${defaultCity ?? ""}|${ctx.env.TRANSIT1_LIVE_ENABLED ?? ""}`;
  let reading: KpiReading | null = null;
  try {
    let admission: Promise<Response | null> | undefined;
    const visitorIp = request.headers.get("cf-connecting-ip");
    const authorize = (): Promise<Response | null> => (admission ??= admit(ctx.env, visitorIp));
    const loaded = await livePublicationCacheFor(ctx.cache).read({
      edgeCache: ctx.cache,
      edgeKey: key,
      memoKey,
      freshMs: KPI_CADENCE_SECONDS * 1000,
      staleMs: KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS * 1000,
      textBody: true,
      waitUntil: ctx.waitUntil,
      edgeWriteLabel: "Transit KPI cache write failed",
      authorize,
      load: async () => {
        const originResult = await loadOriginAggregate(ctx);
        let computed: KpiReading | null = null;
        if (originResult.status === "ok") {
          computed = originResult.reading;
        } else if (originResult.status === "fallback" && defaultCity && ctx.publicCities.has(defaultCity)) {
          const load = async (path: string): Promise<unknown> => {
            const response = await serveQuestion(new Request(`${origin}/v2/${defaultCity}/${path}`, {
              headers: request.headers,
            }), ctx, { authorize });
            if (response.ok && response.headers.get("x-transit-answer") !== "last-good") {
              return response.json();
            }
            await response.body?.cancel();
            return null;
          };
          const [capture, schedule] = await Promise.allSettled([
            load("live"),
            load("schedule-index"),
          ]);
          computed = summarize(
            capture.status === "fulfilled" ? capture.value : null,
            schedule.status === "fulfilled" ? schedule.value : null,
            defaultCity,
            fallbackCitiesTotal,
          );
        }
        // This transient cache limits recomputation. Check data timestamps again on every serve.
        return computed ? { body: JSON.stringify(computed), source: "tunnel" } : null;
      },
    });
    if (loaded.kind === "ok") {
      reading = parseKpiReading(JSON.parse(loaded.body));
    }
  } catch {
    // The brand site selects its labelled demo when a lane is unavailable.
  }
  return noStoreResponse(
    request.method === "HEAD" ? null : JSON.stringify(payload(reading, Date.now(), fallbackCitiesTotal)),
    { headers: RESPONSE_HEADERS },
  );
}
