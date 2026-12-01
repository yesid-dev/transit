import { cacheDelete, cacheMatch, scheduleCachePut } from "./answer-cache.js";
import { CleanObjectChanged } from "./clean-download-store.js";

const MAX_INDEX_BYTES = 8 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const LIVE_INDEX_TTL = 5;
const MAX_PARSED_INDEXES = 16;
const ETAG_PATTERN = /^"[^"\r\n]+"$/;

const parsedIndexCache = new Map();
const inFlightIndexReads = new Map();

const liveIndexCacheKey = (origin, city) => new Request(`${origin}/__transit_live_index/v2/${city}`);
const indexMemoKey = (origin, city) => `${origin ?? ""}|${city}`;

function setParsedIndex(memoKey, etag, index) {
  if (typeof etag !== "string" || !ETAG_PATTERN.test(etag)) return;
  parsedIndexCache.delete(memoKey);
  if (parsedIndexCache.size >= MAX_PARSED_INDEXES) {
    parsedIndexCache.delete(parsedIndexCache.keys().next().value);
  }
  parsedIndexCache.set(memoKey, { etag, index });
}

function parseLiveTripIndex(raw, city) {
  const index = JSON.parse(raw);
  if (index?.version !== 2 || index.city !== city || index.feed?.family !== "trip_updates") {
    throw new Error("Unexpected live trip index");
  }
  return index;
}

function rememberIndex(edgeCache, origin, city, index, raw, waitUntil) {
  const memoKey = indexMemoKey(origin, city);
  setParsedIndex(memoKey, index.etag, index);
  if (!edgeCache || !origin) return;
  const headers = typeof index.etag === "string" && ETAG_PATTERN.test(index.etag)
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

async function fetchIndexFromStore(store, city) {
  const object = await store.get(`live/v2/${city}/trips.json`);
  if (!object) return null;
  if (object.size > MAX_INDEX_BYTES) {
    await object.body?.cancel();
    throw new Error("Oversized live trip index");
  }
  const raw = object.body ? await new Response(object.body).text() : JSON.stringify(await object.json());
  return { index: parseLiveTripIndex(raw, city), raw, fromCache: false };
}

async function loadIndex(store, city, { edgeCache, origin, bypassCache }) {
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

function tripAtStop(stopId, report) {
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

export async function readLiveTrips(store, city, scope, { edgeCache = null, origin = null, waitUntil = null } = {}) {
  const base = `live/v2/${city}/trips`;
  let usedCache = false;

  async function resolve(bypassCache) {
    const loaded = await loadIndex(store, city, { edgeCache, origin, bypassCache });
    if (!loaded) return null;
    const { index, raw, fromCache } = loaded;
    usedCache = fromCache;

    const key = `${scope.kind}:${scope.id}`;
    const header = { version: 2, city, feed: index.feed };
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
    const tripUpdates = scope.kind === "stop"
      ? payload.map((report) => tripAtStop(scope.id, report))
      : Array.isArray(payload) ? payload : [payload];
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
