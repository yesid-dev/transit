import { cacheDelete, cacheMatch, scheduleCachePut } from "./answer-cache.ts";
import { CleanObjectChanged, type CleanObject } from "./clean-download-store.ts";
import type { LiveTripScope } from "./question-params.ts";
import { epochMs, type LiveStore } from "./live-source.ts";
import type { EdgeCache, WaitUntil } from "./types.ts";

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const LIVE_INDEX_TTL = 5;
const MAX_PARSED_INDEXES = 16;
const ETAG_PATTERN = /^"[^"\r\n]+"$/;
// Content-addressed bundles are immutable, so a name never needs an ETag check.
export const BUNDLE_PATTERN = /^trips\.[a-f0-9]{12}\.bin$/;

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
  /** ETag of the legacy live/v2/{city}/trips.bin, kept for readers without bundles. */
  etag: string | null;
  /** Immutable bundle at live/v2/bundles/{city}/{bundle}. */
  bundle?: string | null;
  published_at_utc?: string | null;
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

export interface LiveTripReadOptions {
  edgeCache?: EdgeCache | null;
  origin?: string | null;
  waitUntil?: WaitUntil | null;
  /** Names the store so each source keeps its own index cache. */
  source?: string;
  /** Receives when the index used was published. */
  onPublished?: (publishedAtMs: number | null) => void;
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

// R2 keeps the original key so caches written before sources existed stay valid.
const liveIndexCacheKey = (origin: string, city: string, source: string): Request =>
  new Request(`${origin}/__transit_live_index/v2/${city}${source === "r2" ? "" : `?source=${source}`}`);
const indexMemoKey = (origin: string | null, city: string, source: string): string =>
  `${origin ?? ""}|${city}|${source}`;

/** A quoted identity for one index generation, used to reuse its parsed form. */
function indexTag(index: LiveTripIndex): string | null {
  if (typeof index.bundle === "string" && BUNDLE_PATTERN.test(index.bundle)) {
    const published = String(index.published_at_utc ?? index.feed?.captured_at ?? "");
    return /^[^"\r\n]*$/.test(published) ? `"${index.bundle}@${published}"` : null;
  }
  return typeof index.etag === "string" && ETAG_PATTERN.test(index.etag) ? index.etag : null;
}

export function indexPublishedAt(index: LiveTripIndex): number | null {
  return epochMs(index.published_at_utc) ??
    epochMs(index.feed?.captured_at_utc ?? index.feed?.captured_at);
}

function setParsedIndex(memoKey: string, index: LiveTripIndex): void {
  const etag = indexTag(index);
  if (etag === null) return;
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
  source: string,
  index: LiveTripIndex,
  raw: string,
  waitUntil: WaitUntil | null,
): void {
  setParsedIndex(indexMemoKey(origin, city, source), index);
  if (!edgeCache || !origin) return;
  const tag = indexTag(index);
  scheduleCachePut(edgeCache, liveIndexCacheKey(origin, city, source), raw, {
    ttl: LIVE_INDEX_TTL,
    contentType: "application/json",
    headers: tag ? { etag: tag } : {},
    waitUntil,
    label: "Transit live trip index cache write failed",
  });
}

async function fetchIndexFromStore(store: LiveStore, city: string): Promise<LoadedIndex | null> {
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
  store: LiveStore,
  city: string,
  { edgeCache, origin, source, bypassCache }: {
    edgeCache: EdgeCache | null;
    origin: string | null;
    source: string;
    bypassCache: boolean;
  },
): Promise<LoadedIndex | null> {
  const cacheKey = edgeCache && origin ? liveIndexCacheKey(origin, city, source) : null;
  const memoKey = indexMemoKey(origin, city, source);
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
        setParsedIndex(memoKey, index);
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

async function readRange(
  store: LiveStore,
  city: string,
  index: LiveTripIndex,
  offset: number,
  length: number,
): Promise<CleanObject> {
  if (index.bundle !== undefined && index.bundle !== null) {
    if (typeof index.bundle !== "string" || !BUNDLE_PATTERN.test(index.bundle)) {
      throw new Error("Invalid live trip bundle");
    }
    const part = await store.get(`live/v2/bundles/${city}/${index.bundle}`, {
      range: { offset, length },
    });
    // Only pruning removes a bundle, after a newer index replaced this one.
    if (!part) throw new CleanObjectChanged("Live trip bundle replaced");
    return part;
  }
  if (typeof index.etag !== "string" || !ETAG_PATTERN.test(index.etag)) {
    throw new Error("Invalid live trip range");
  }
  const part = await store.get(`live/v2/${city}/trips.bin`, {
    range: { offset, length },
    ifMatch: index.etag,
  });
  if (!part || part.etag !== index.etag) {
    await part?.body?.cancel();
    throw new CleanObjectChanged("Live trip publication changed");
  }
  return part;
}

export async function readLiveTrips(
  store: LiveStore,
  city: string,
  scope: LiveTripScope,
  { edgeCache = null, origin = null, waitUntil = null, source = "r2", onPublished }: LiveTripReadOptions = {},
): Promise<LiveTripsResult | null> {
  let usedCache = false;

  async function resolve(bypassCache: boolean): Promise<LiveTripsResult | null> {
    const loaded = await loadIndex(store, city, { edgeCache, origin, source, bypassCache });
    if (!loaded) return null;
    const { index, raw, fromCache } = loaded;
    usedCache = fromCache;
    onPublished?.(indexPublishedAt(index));

    const key = `${scope.kind}:${scope.id}`;
    const header = { version: 2 as const, city, feed: index.feed };
    if (!Object.hasOwn(index.ranges, key)) {
      if (!fromCache && raw !== null) rememberIndex(edgeCache, origin, city, source, index, raw, waitUntil);
      return { ...header, trip_updates: [] };
    }
    const [offset, length] = index.ranges[key];
    if (
      !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) ||
      offset < 0 || length <= 0 || offset + length > MAX_BUNDLE_BYTES
    ) throw new Error("Invalid live trip range");
    const part = await readRange(store, city, index, offset, length);
    if (!fromCache && raw !== null) rememberIndex(edgeCache, origin, city, source, index, raw, waitUntil);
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
      parsedIndexCache.delete(indexMemoKey(origin, city, source));
      if (edgeCache && origin) await cacheDelete(edgeCache, liveIndexCacheKey(origin, city, source));
      return resolve(true);
    }
    throw error;
  }
}
