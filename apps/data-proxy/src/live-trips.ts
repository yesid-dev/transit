import { cacheDelete, cacheMatch, scheduleCachePut } from "./answer-cache.ts";
import { CleanObjectChanged, type CleanStorage } from "./clean-download-store.ts";
import type { LiveTripScope } from "./question-params.ts";
import type { EdgeCache, WaitUntil } from "./types.ts";

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const LIVE_INDEX_TTL = 5;
const MAX_PARSED_INDEXES = 16;
const ETAG_PATTERN = /^"[^"\r\n]+"$/;

export interface LiveTripFeed {
  family: string;
  captured_at_utc?: string | number | null;
  captured_at?: string | number | null;
  feed_timestamp_utc?: string | number | null;
  timestamp?: string | number | null;
  [key: string]: unknown;
}

export interface LiveTripIndex {
  version: 2;
  city: string;
  etag: string;
  feed: LiveTripFeed;
  ranges: Record<string, [number, number]>;
}

export interface LiveStopUpdate {
  stop_id?: string;
  sequence?: number | string | null;
  arrival?: string | number | null;
  departure?: string | number | null;
  arrival_delay?: number | null;
  departure_delay?: number | null;
  relationship?: string | null;
  scheduled_arrival?: string | number | null;
  scheduled_departure?: string | number | null;
}

export interface LiveTripUpdate {
  trip_id?: string | null;
  route_id?: string | null;
  direction_id?: number | string | null;
  start_date?: string | null;
  start_time?: string | null;
  relationship?: string | null;
  delay?: number | null;
  trip_headsign?: string | null;
  stops?: LiveStopUpdate[];
}

export interface LiveTripsResult {
  version: 2;
  city: string;
  feed: LiveTripFeed;
  trip_updates: LiveTripUpdate[];
}

type StopReportTuple = [
  string | null | undefined,
  string | null | undefined,
  number | string | null | undefined,
  string | null | undefined,
  string | null | undefined,
  string | null | undefined,
  number | null | undefined,
  number | string | null | undefined,
  string | number | null | undefined,
  string | number | null | undefined,
  number | null | undefined,
  number | null | undefined,
  string | null | undefined,
  string | number | null | undefined,
  string | number | null | undefined,
  string | null | undefined,
];

interface LoadedIndex {
  index: LiveTripIndex;
  raw: string | null;
  fromCache: boolean;
}

const parsedIndexCache = new Map<string, { etag: string; index: LiveTripIndex }>();
const inFlightIndexReads = new Map<string, Promise<LoadedIndex | null>>();

const liveIndexCacheKey = (origin: string, city: string): Request =>
  new Request(`${origin}/__transit_live_index/v2/${city}`);
const indexMemoKey = (origin: string | null, city: string): string => `${origin ?? ""}|${city}`;

function setParsedIndex(memoKey: string, etag: string, index: LiveTripIndex): void {
  if (typeof etag !== "string" || !ETAG_PATTERN.test(etag)) return;
  parsedIndexCache.delete(memoKey);
  if (parsedIndexCache.size >= MAX_PARSED_INDEXES) {
    const oldest = parsedIndexCache.keys().next().value;
    if (oldest !== undefined) parsedIndexCache.delete(oldest);
  }
  parsedIndexCache.set(memoKey, { etag, index });
}

function parseLiveTripIndex(raw: string, city: string): LiveTripIndex {
  const index = JSON.parse(raw) as Partial<LiveTripIndex> | null;
  if (index?.version !== 2 || index.city !== city || index.feed?.family !== "trip_updates") {
    throw new Error("Unexpected live trip index");
  }
  return index as LiveTripIndex;
}

function rememberIndex(
  edgeCache: EdgeCache | null,
  origin: string | null,
  city: string,
  index: LiveTripIndex,
  raw: string,
  waitUntil: WaitUntil | null,
): void {
  const memoKey = indexMemoKey(origin, city);
  setParsedIndex(memoKey, index.etag, index);
  if (!edgeCache || !origin) return;
  const headers: Record<string, string> = typeof index.etag === "string" && ETAG_PATTERN.test(index.etag)
    ? { etag: index.etag }
    : {};
  scheduleCachePut(edgeCache, liveIndexCacheKey(origin, city), raw, {
    ttl: LIVE_INDEX_TTL,
    contentType: "application/json",
    headers,
    waitUntil,
    label: "Transit live trip index cache write failed",
  });
}

async function fetchIndexFromStore(store: CleanStorage, city: string): Promise<LoadedIndex | null> {
  const object = await store.get(`live/v2/${city}/trips.json`);
  if (!object) return null;
  if (object.size > MAX_INDEX_BYTES) {
    await object.body?.cancel();
    throw new Error("Oversized live trip index");
  }
  const raw = object.body ? await new Response(object.body).text() : JSON.stringify(await object.json());
  return { index: parseLiveTripIndex(raw, city), raw, fromCache: false };
}

async function loadIndex(
  store: CleanStorage,
  city: string,
  { edgeCache, origin, bypassCache }: { edgeCache: EdgeCache | null; origin: string | null; bypassCache: boolean },
): Promise<LoadedIndex | null> {
  const cacheKey = edgeCache && origin ? liveIndexCacheKey(origin, city) : null;
  const memoKey = indexMemoKey(origin, city);
  if (!bypassCache && cacheKey) {
    const cached = await cacheMatch(edgeCache, cacheKey);
    if (cached) {
      const cachedEtag = cached.headers.get("etag");
      const memo = parsedIndexCache.get(memoKey);
      if (cachedEtag && memo?.etag === cachedEtag) {
        await cached.body?.cancel?.().catch(() => {});
        return { index: memo.index, raw: null, fromCache: true };
      }
      try {
        const index = parseLiveTripIndex(await cached.text(), city);
        setParsedIndex(memoKey, index.etag, index);
        return { index, raw: null, fromCache: true };
      } catch {}
    }
  }

  if (bypassCache) return fetchIndexFromStore(store, city);

  let pending = inFlightIndexReads.get(memoKey);
  if (!pending) {
    pending = fetchIndexFromStore(store, city).finally(() => {
      if (inFlightIndexReads.get(memoKey) === pending) inFlightIndexReads.delete(memoKey);
    });
    inFlightIndexReads.set(memoKey, pending);
  }
  return pending;
}

function tripAtStop(stopId: string, report: StopReportTuple): LiveTripUpdate {
  const [
    trip_id, route_id, direction_id, start_date, start_time, relationship, delay,
    sequence, arrival, departure, arrival_delay, departure_delay, stopRelationship,
    scheduled_arrival, scheduled_departure, trip_headsign,
  ] = report;
  // JSON omits undefined fields when reading an older stop range.
  return {
    trip_id, route_id, direction_id, start_date, start_time, relationship, delay,
    trip_headsign,
    stops: [{
      stop_id: stopId, sequence, arrival, departure, arrival_delay, departure_delay,
      relationship: stopRelationship,
      scheduled_arrival, scheduled_departure,
    }],
  };
}

export async function readLiveTrips(
  store: CleanStorage,
  city: string,
  scope: LiveTripScope,
  { edgeCache = null, origin = null, waitUntil = null }: {
    edgeCache?: EdgeCache | null;
    origin?: string | null;
    waitUntil?: WaitUntil | null;
  } = {},
): Promise<LiveTripsResult | null> {
  const base = `live/v2/${city}/trips`;
  let usedCache = false;

  async function resolve(bypassCache: boolean): Promise<LiveTripsResult | null> {
    const loaded = await loadIndex(store, city, { edgeCache, origin, bypassCache });
    if (!loaded) return null;
    const { index, raw, fromCache } = loaded;
    usedCache = fromCache;

    const key = `${scope.kind}:${scope.id}`;
    const header = { version: 2 as const, city, feed: index.feed };
    if (!Object.hasOwn(index.ranges, key)) {
      if (!fromCache && raw !== null) rememberIndex(edgeCache, origin, city, index, raw, waitUntil);
      return { ...header, trip_updates: [] };
    }
    const [offset, length] = index.ranges[key];
    if (
      !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
      offset < 0 || length <= 0 || offset + length > MAX_BUNDLE_BYTES ||
      typeof index.etag !== "string" || !ETAG_PATTERN.test(index.etag)
    ) throw new Error("Invalid live trip range");
    const part = await store.get(`${base}.bin`, {
      range: { offset, length },
      ifMatch: index.etag,
    });
    if (!part || part.etag !== index.etag) {
      await part?.body?.cancel();
      throw new CleanObjectChanged("Live trip publication changed");
    }
    if (!fromCache && raw !== null) rememberIndex(edgeCache, origin, city, index, raw, waitUntil);
    const payload = await part.json();
    const tripUpdates: LiveTripUpdate[] = scope.kind === "stop"
      ? (payload as StopReportTuple[]).map((report) => tripAtStop(scope.id, report))
      : Array.isArray(payload) ? (payload as LiveTripUpdate[]) : [payload as LiveTripUpdate];
    return { ...header, trip_updates: tripUpdates };
  }

  try {
    return await resolve(false);
  } catch (error) {
    if (error instanceof CleanObjectChanged && usedCache) {
      parsedIndexCache.delete(indexMemoKey(origin, city));
      if (edgeCache && origin) await cacheDelete(edgeCache, liveIndexCacheKey(origin, city));
      return resolve(true);
    }
    throw error;
  }
}
