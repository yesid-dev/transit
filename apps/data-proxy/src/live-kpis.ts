import type { CaptureFeed } from "../../../contracts/v2.ts";
import { cacheMatch, scheduleCachePut } from "./answer-cache.ts";
import type { ProxyContext } from "./context.ts";
import { noStoreHeaders, noStoreResponse, preflightResponse } from "./cors.ts";
import { admit, serveQuestion } from "./questions.ts";
import { isRecord } from "./validate.ts";

export const KPI_CADENCE_SECONDS = 30;
export const KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS = 60;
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

interface KpiReading {
  vehicleFeed?: FeedHealth;
  tripFeed?: FeedHealth;
  vehicles: number;
  avgDelayS: number | null;
  coverage: number | null;
  routesLive: number;
  routesTotal: number | null;
  topRoutes: TopRouteSummary[];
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

function parseTopRouteSummary(value: unknown): TopRouteSummary | null {
  if (!isRecord(value)) return null;
  if (typeof value.route !== "string" || typeof value.vehicles !== "number" || !Number.isFinite(value.vehicles)) {
    return null;
  }
  if (value.avgDelayS !== null && (typeof value.avgDelayS !== "number" || !Number.isFinite(value.avgDelayS))) {
    return null;
  }
  return {
    route: value.route,
    vehicles: value.vehicles,
    avgDelayS: value.avgDelayS,
  };
}

function parseKpiReading(value: unknown): KpiReading | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.vehicles !== "number" || !Number.isFinite(value.vehicles) ||
    (value.avgDelayS !== null && (typeof value.avgDelayS !== "number" || !Number.isFinite(value.avgDelayS))) ||
    (value.coverage !== null && (typeof value.coverage !== "number" || !Number.isFinite(value.coverage))) ||
    typeof value.routesLive !== "number" || !Number.isFinite(value.routesLive) ||
    (value.routesTotal !== null && (typeof value.routesTotal !== "number" || !Number.isFinite(value.routesTotal))) ||
    !Array.isArray(value.topRoutes)
  ) {
    return null;
  }
  const topRoutes: TopRouteSummary[] = [];
  for (const entry of value.topRoutes) {
    const parsed = parseTopRouteSummary(entry);
    if (!parsed) return null;
    topRoutes.push(parsed);
  }
  const vehicleFeed = value.vehicleFeed === undefined ? undefined : parseFeedHealth(value.vehicleFeed);
  if (value.vehicleFeed !== undefined && vehicleFeed === undefined) return null;
  const tripFeed = value.tripFeed === undefined ? undefined : parseFeedHealth(value.tripFeed);
  if (value.tripFeed !== undefined && tripFeed === undefined) return null;
  return {
    ...(vehicleFeed !== undefined ? { vehicleFeed } : {}),
    ...(tripFeed !== undefined ? { tripFeed } : {}),
    vehicles: value.vehicles,
    avgDelayS: value.avgDelayS,
    coverage: value.coverage,
    routesLive: value.routesLive,
    routesTotal: value.routesTotal,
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
    now - captured >= -5_000 && now - captured < maxAgeMs &&
    now - source >= -5_000 && now - source < maxAgeMs + feed.source_lag_seconds * 1_000;
}

function mean({ sum, count }: { sum: number; count: number }): number | null {
  return count ? Math.sign(sum) * Math.round(Math.abs(sum) / count) : null;
}

function summarize(
  capture: unknown,
  schedule: unknown,
  city: string,
): KpiReading | null {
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
    .slice(0, 5)
    .map(([route, entry]) => ({ route, vehicles: entry.vehicles, avgDelayS: mean(entry) }));
  const feeds = isRecord(capture.feeds) ? capture.feeds : null;
  return {
    vehicleFeed: feeds ? parseFeedHealth(feeds.vehicle_positions) : undefined,
    tripFeed: feeds ? parseFeedHealth(feeds.trip_updates) : undefined,
    vehicles: vehicles.length,
    avgDelayS: mean(observed),
    coverage: vehicles.length ? observed.count / vehicles.length : null,
    routesLive: byRoute.size,
    routesTotal: typedRoutes.length
      ? typedRoutes.filter(({ type }) => type === 3).length
      : routes ? routes.length : null,
    topRoutes,
  };
}

function payload(reading: KpiReading | null, now: number) {
  const usable = reading !== null && isCurrentFeed(reading.vehicleFeed, now, KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS);
  const delaysUsable = usable && isCurrentFeed(reading.tripFeed, now);
  const stamp = usable && reading.vehicleFeed ? Date.parse(reading.vehicleFeed.captured_at) : null;
  return {
    snapshotAt: stamp === null ? null : new Date(stamp).toISOString().replace(/\.\d{3}Z$/, "Z"),
    freshnessS: stamp === null ? null : Math.max(0, Math.floor((now - stamp) / 1_000)),
    vehicles: usable ? reading.vehicles : null,
    avgDelayS: delaysUsable ? reading.avgDelayS : null,
    coverage: delaysUsable ? reading.coverage : null,
    routesLive: usable ? reading.routesLive : null,
    routesTotal: reading?.routesTotal ?? null,
    topRoutes: usable
      ? reading.topRoutes.map((row) => ({ ...row, avgDelayS: delaysUsable ? row.avgDelayS : null }))
      : [],
  };
}

export async function serveLiveKpis(request: Request, ctx: ProxyContext): Promise<Response> {
  if (request.method === "OPTIONS") return preflightResponse();
  if (!["GET", "HEAD"].includes(request.method)) {
    return noStoreResponse(null, { status: 405, headers: { ...RESPONSE_HEADERS, allow: "GET, HEAD, OPTIONS" } });
  }

  const origin = new URL(request.url).origin;
  const defaultCity = ctx.defaultCity;
  const key = new Request(`${origin}/__transit_live_kpis/v2/${defaultCity}`);
  let reading: KpiReading | null = null;
  try {
    const cached = await cacheMatch(ctx.cache, key);
    if (cached) reading = parseKpiReading(await cached.json());
    if (!reading && defaultCity && ctx.publicCities.has(defaultCity)) {
      let admission: Promise<Response | null> | undefined;
      const visitorIp = request.headers.get("cf-connecting-ip");
      const authorize = (): Promise<Response | null> => (admission ??= admit(ctx.env, visitorIp));
      const load = async (path: string): Promise<unknown> => {
        const response = await serveQuestion(new Request(`${origin}/v2/${defaultCity}/${path}`, {
          headers: request.headers,
          signal: request.signal,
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
      reading = summarize(
        capture.status === "fulfilled" ? capture.value : null,
        schedule.status === "fulfilled" ? schedule.value : null,
        defaultCity,
      );
      // This transient cache limits recomputation. Check data timestamps again on every serve.
      if (ctx.cache && reading) {
        scheduleCachePut(ctx.cache, key, JSON.stringify(reading), {
          ttl: KPI_CADENCE_SECONDS,
          contentType: "application/json",
          waitUntil: ctx.waitUntil,
          label: "Transit KPI cache write failed",
        });
      }
    }
  } catch {
    // The brand site selects its labelled demo when a lane is unavailable.
  }
  return noStoreResponse(
    request.method === "HEAD" ? null : JSON.stringify(payload(reading, Date.now())),
    { headers: RESPONSE_HEADERS },
  );
}
