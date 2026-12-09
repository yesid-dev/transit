import type { CityId } from "../../../contracts/v2.ts";
import { cacheMatch, scheduleCachePut } from "./answer-cache.ts";
import {
  readFreshest,
  snapshotPublishedAt,
  type LiveSource,
  type LiveSourceName,
} from "./live-source.ts";
import type { Authorize, EdgeCache, WaitUntil } from "./types.ts";

export const LIVE_TTL = 5;
export const LIVE_STALE_MS = 15_000;
export const MAX_LIVE_BYTES = 8 * 1024 * 1024;

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const MAX_REFRESH_BACKOFF_MS = 5_000;

export interface LiveLoadedPayload {
  body: string;
  source: LiveSourceName;
}

export interface ReadLivePublicationOptions {
  edgeCache?: EdgeCache | null;
  edgeKey?: Request | null;
  memoKey: string;
  freshMs: number;
  staleMs: number;
  textBody?: boolean;
  waitUntil?: WaitUntil | null;
  edgeWriteLabel?: string;
  authorize?: Authorize | null;
  load: () => Promise<LiveLoadedPayload | null>;
}

export type LivePublicationResult<TBody = BodyInit | null> =
  | {
      kind: "ok";
      body: TBody;
      source: string;
      cached: boolean;
      stale: boolean;
    }
  | {
      kind: "missing";
    }
  | {
      kind: "denied";
      response: Response;
    };

export interface LivePublicationCache {
  read(options: ReadLivePublicationOptions & { textBody: true }): Promise<LivePublicationResult<string>>;
  read(options: ReadLivePublicationOptions): Promise<LivePublicationResult<BodyInit | null>>;
  clear(): void;
}

export interface CreateLivePublicationCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  now?: () => number;
}

interface CachedLiveEntry {
  readonly body: string;
  readonly bytes: number;
  readonly freshUntil: number;
  readonly staleUntil: number;
}

/**
 * Read a city's whole live snapshot (`live/v2/{city}.json`) from tunnel-first with R2 fallback
 * under the 8 MiB ceiling and 90-second staleness rules.
 */
export async function readLiveSnapshot(
  tunnel: LiveSource | null,
  r2: LiveSource | null,
  city: CityId,
  { maxBytes = MAX_LIVE_BYTES }: { maxBytes?: number } = {},
): Promise<LiveLoadedPayload | null> {
  const choice = await readFreshest(tunnel, r2, async (store) => {
    const object = await store.get(`live/v2/${city}.json`);
    if (!object) return null;
    if (object.size > maxBytes) {
      await object.body?.cancel();
      throw new Error("Oversized live publication");
    }
    const text = object.body ? await new Response(object.body).text() : JSON.stringify(await object.json());
    return { value: text, publishedAtMs: snapshotPublishedAt(text) };
  });
  return choice.read ? { body: choice.read.value, source: choice.source } : null;
}

/**
 * Per-isolate live publication cache combining Edge Cache reads, single-flight coalescing on
 * cold misses, and bounded in-memory stale-while-refreshing with `waitUntil` background refresh.
 */
export function createLivePublicationCache({
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxBytes = DEFAULT_MAX_BYTES,
  now = () => Date.now(),
}: CreateLivePublicationCacheOptions = {}): LivePublicationCache {
  const entries = new Map<string, CachedLiveEntry>();
  const inFlight = new Map<string, Promise<LiveLoadedPayload | null>>();
  const refreshing = new Set<string>();
  const retryAfterByKey = new Map<string, number>();
  let totalBytes = 0;

  function deleteEntry(key: string): void {
    const existing = entries.get(key);
    retryAfterByKey.delete(key);
    if (!existing) return;
    entries.delete(key);
    totalBytes = Math.max(0, totalBytes - existing.bytes);
  }

  function setEntry(key: string, entry: CachedLiveEntry): void {
    deleteEntry(key);
    if (maxEntries <= 0 || maxBytes <= 0 || entry.bytes > maxBytes) return;
    while (entries.size >= maxEntries || totalBytes + entry.bytes > maxBytes) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      deleteEntry(oldestKey);
    }
    entries.set(key, entry);
    totalBytes += entry.bytes;
  }

  function startFetch(
    memoKey: string,
    {
      edgeCache,
      edgeKey,
      freshMs,
      staleMs,
      waitUntil,
      edgeWriteLabel,
      load,
    }: Pick<
      ReadLivePublicationOptions,
      "edgeCache" | "edgeKey" | "freshMs" | "staleMs" | "waitUntil" | "edgeWriteLabel" | "load"
    >,
  ): Promise<LiveLoadedPayload | null> {
    const existing = inFlight.get(memoKey);
    if (existing) {
      if (waitUntil) waitUntil(existing.catch(() => {}));
      return existing;
    }
    const pending = load()
      .then((loaded) => {
        if (loaded !== null) {
          const completedAt = now();
          setEntry(memoKey, {
            body: loaded.body,
            bytes: loaded.body.length * 2,
            freshUntil: completedAt + freshMs,
            staleUntil: completedAt + Math.max(freshMs, staleMs),
          });
          if (edgeCache && edgeKey) {
            scheduleCachePut(edgeCache, edgeKey, loaded.body, {
              ttl: Math.max(1, Math.ceil(freshMs / 1000)),
              contentType: "application/json",
              waitUntil,
              label: edgeWriteLabel,
            });
          }
        }
        return loaded;
      })
      .finally(() => {
        if (inFlight.get(memoKey) === pending) inFlight.delete(memoKey);
      });
    inFlight.set(memoKey, pending);
    if (waitUntil) waitUntil(pending.catch(() => {}));
    return pending;
  }

  async function read(
    options: ReadLivePublicationOptions & { textBody: true },
  ): Promise<LivePublicationResult<string>>;
  async function read(
    options: ReadLivePublicationOptions,
  ): Promise<LivePublicationResult<BodyInit | null>>;
  async function read({
    edgeCache = null,
    edgeKey = null,
    memoKey,
    freshMs,
    staleMs,
    textBody = false,
    waitUntil = null,
    edgeWriteLabel = "Transit live cache write failed",
    authorize = null,
    load,
  }: ReadLivePublicationOptions): Promise<LivePublicationResult<BodyInit | null>> {
    if (edgeCache && edgeKey) {
      const cached = await cacheMatch(edgeCache, edgeKey);
      if (cached) {
        const body = textBody ? await cached.text() : cached.body;
        return { kind: "ok", body, source: "edge", cached: true, stale: false };
      }
    }

    const current = now();
    const entry = entries.get(memoKey);
    if (entry) {
      if (current >= entry.staleUntil) {
        deleteEntry(memoKey);
      } else if (current >= entry.freshUntil || !edgeCache) {
        entries.delete(memoKey);
        entries.set(memoKey, entry);
        const stale = current >= entry.freshUntil;
        const retryAfter = retryAfterByKey.get(memoKey) ?? 0;
        if (stale && current >= retryAfter && !refreshing.has(memoKey) && !inFlight.has(memoKey)) {
          refreshing.add(memoKey);
          const backoffMs = Math.min(freshMs, MAX_REFRESH_BACKOFF_MS);
          const refresh = (async (): Promise<void> => {
            const denied = authorize ? await authorize() : null;
            if (denied) {
              await denied.body?.cancel?.().catch(() => {});
              if (entries.get(memoKey) === entry) {
                retryAfterByKey.set(memoKey, now() + backoffMs);
              }
              return;
            }
            const refreshed = await startFetch(memoKey, {
              edgeCache,
              edgeKey,
              freshMs,
              staleMs,
              waitUntil,
              edgeWriteLabel,
              load,
            });
            if (refreshed === null && entries.get(memoKey) === entry) {
              deleteEntry(memoKey);
            }
          })()
            .catch(() => {
              if (entries.get(memoKey) === entry) {
                retryAfterByKey.set(memoKey, now() + backoffMs);
              }
            })
            .finally(() => {
              refreshing.delete(memoKey);
            });
          if (waitUntil) waitUntil(refresh);
        }
        return { kind: "ok", body: entry.body, source: "edge", cached: true, stale };
      }
    }

    const denied = authorize ? await authorize() : null;
    if (denied) return { kind: "denied", response: denied };

    const loaded = await startFetch(memoKey, {
      edgeCache,
      edgeKey,
      freshMs,
      staleMs,
      waitUntil,
      edgeWriteLabel,
      load,
    });
    if (!loaded) return { kind: "missing" };
    return { kind: "ok", body: loaded.body, source: loaded.source, cached: false, stale: false };
  }

  return {
    read,
    clear() {
      entries.clear();
      inFlight.clear();
      refreshing.clear();
      retryAfterByKey.clear();
      totalBytes = 0;
    },
  };
}

const cachesByEdge = new WeakMap<EdgeCache, LivePublicationCache>();
const uncachedFallback = createLivePublicationCache();

/** Return the per-isolate live publication cache scoped to `edgeCache`. */
export function livePublicationCacheFor(edgeCache: EdgeCache | null | undefined): LivePublicationCache {
  if (!edgeCache) return uncachedFallback;
  let instance = cachesByEdge.get(edgeCache);
  if (!instance) {
    instance = createLivePublicationCache();
    cachesByEdge.set(edgeCache, instance);
  }
  return instance;
}
