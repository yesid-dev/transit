import type { Authorize, EdgeCache, KvStore, R2Store, WaitUntil } from "./types.ts";
import { isRecord } from "./validate.ts";

export const CLOSED_TTL = 7 * 24 * 60 * 60;
export const OPEN_TTL = 30;
export const LAST_GOOD_TTL = 30 * 24 * 60 * 60;
// Scope shared R2 objects to a cache-only prefix with a matching bucket lifecycle rule.
export const SHARED_ANSWER_PREFIX = "settled/v1/";
export const FRESH_UNTIL_HEADER = "x-transit-cache-fresh-until";
export const DEFAULT_SHARED_CACHE_MIN_ENGINE_MS = 250;
export const DEFAULT_SHARED_WRITE_BUDGET = 60;
export const DEFAULT_SHARED_WRITE_WINDOW_MS = 60_000;

const INDEX_REVISION_HEADER = "x-transit-cache-index-revision";
const MAX_FAILED_REFRESHES = 256;

export interface FailedRefresh {
  generation: string | number;
  until: number;
}

export interface WriteBudgetState {
  windowStart: number;
  count: number;
}

interface SerializedErrorResponse {
  status: number;
  headers: [string, string][];
  body: string;
}

type InFlightResult =
  | Extract<AnswerResult<string>, { ok: true }>
  | { ok: false; error: SerializedErrorResponse; failed?: boolean };

interface InFlightVersionedOutcome {
  result: InFlightResult;
  fetchResult?: Extract<VersionedFetchResult, { ok: true }>;
  sharedPersisted: boolean;
  /** Answered without the Engine: a last good copy or the fallback reply. */
  fellBack?: true;
}

export interface RefreshState {
  refreshing: Set<string>;
  failedRefreshes: Map<string, FailedRefresh>;
  inFlight: Map<string, Promise<InFlightVersionedOutcome>>;
  writeBudget: WriteBudgetState;
}

export interface CachePutOptions {
  ttl: number;
  contentType?: string;
  headers?: Record<string, string>;
}

export interface ScheduleCachePutOptions extends CachePutOptions {
  waitUntil?: WaitUntil | null;
  label?: string;
}

export interface CreateAnswerCacheOptions {
  edgeCache?: EdgeCache | null;
  kvStore?: KvStore | null;
  r2Store?: R2Store | null;
  admit?: Authorize | null;
  waitUntil?: WaitUntil | null;
  now?: () => number;
  refreshState?: RefreshState;
  minSharedWriteEngineMs?: number;
  maxSharedWritesPerWindow?: number;
  sharedWriteWindowMs?: number;
}

export type SwrFetchResult =
  | {
      ok: true;
      body: string;
      contentType?: string;
      cacheable?: boolean;
      stale?: boolean;
      source?: string;
      timing?: string;
    }
  | {
      ok: false;
      response: Response;
      failed?: boolean;
    };

export interface ReadSwrOptions {
  edgeKey?: Request | null;
  kvKey?: string | null;
  contentType?: string;
  freshMs: number;
  tag?: string | null;
  forceRefresh?: boolean;
  backfillEdgeOnStale?: boolean;
  textBody?: boolean;
  edgeTtl?: number;
  kvTtl?: number;
  edgeWriteLabel?: string;
  kvWriteLabel?: string;
  fetch: () => Promise<SwrFetchResult>;
}

export type AnswerResult<TBody = BodyInit | null> =
  | {
      ok: true;
      body: TBody;
      contentType: string;
      cached: boolean;
      stale: boolean;
      lastGood: boolean;
      source: string;
      timing?: string;
      failed?: false;
    }
  | {
      ok: false;
      response: Response;
      failed?: boolean;
    };

export type VersionedFetchResult =
  | {
      ok: true;
      body: string;
      contentType: string;
      cacheable: boolean;
      settled: boolean;
      source?: string;
      timing?: string;
    }
  | {
      ok: false;
      fallback: true;
      /** Sent when no last-good answer exists; the caller's fallbackResponse otherwise. */
      response?: Response;
    }
  | {
      ok: false;
      fallback?: false;
      response: Response;
    };

export interface ReadVersionedOptions {
  edgeKey?: Request | null;
  kvKey?: string | null;
  r2Key?: string | null;
  reusable?: boolean;
  edgeClosedTtl?: number;
  edgeOpenTtl?: number;
  kvTtl?: number;
  awaitSharedWrite?: boolean;
  alwaysPersist?: boolean;
  shareInFlight?: boolean;
  signal?: AbortSignal;
  fallbackResponse: () => Response;
  fetch: () => Promise<VersionedFetchResult>;
}

export interface CachedSwrResult {
  raw: string;
  stale: boolean;
  source: "edge" | "kv";
}

export interface AnswerCache {
  readSwr(options: ReadSwrOptions & { textBody: true }): Promise<AnswerResult<string>>;
  readSwr(options: ReadSwrOptions): Promise<AnswerResult<BodyInit | null>>;
  readVersioned(options: ReadVersionedOptions): Promise<AnswerResult<BodyInit | null>>;
  readCachedSwr(options: { edgeKey?: Request | null; kvKey?: string | null }): Promise<CachedSwrResult | null>;
}

export function createRefreshState(): RefreshState {
  return {
    refreshing: new Set(),
    failedRefreshes: new Map(),
    inFlight: new Map(),
    writeBudget: { windowStart: 0, count: 0 },
  };
}

export function parseEngineDurationMs(timing: string | undefined): number | null {
  if (!timing) return null;
  const engine = /(?:^|,)\s*engine;dur=([0-9]+(?:\.[0-9]+)?)(?:\s*,|$)/.exec(timing);
  if (engine) return Number(engine[1]);
  const upstream = /(?:^|,)\s*upstream;dur=([0-9]+(?:\.[0-9]+)?)(?:\s*,|$)/.exec(timing);
  if (upstream) return Number(upstream[1]);
  return null;
}

async function serializeErrorResponse(response: Response): Promise<SerializedErrorResponse> {
  const headers: [string, string][] = [];
  response.headers.forEach((value, name) => {
    headers.push([name, value]);
  });
  let body = "";
  try {
    body = await response.text();
  } catch {}
  return { status: response.status, headers, body };
}

function materializeResult(result: InFlightResult): AnswerResult<BodyInit | null> {
  if (!result.ok) {
    const { status, headers, body } = result.error;
    return {
      ok: false,
      response: new Response(body, { status, headers }),
      ...(result.failed !== undefined && { failed: result.failed }),
    };
  }
  return { ...result };
}

function awaitWithSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) {
    return promise.then((value) => ({ aborted: false as const, value }));
  }
  if (signal.aborted) {
    return Promise.resolve({ aborted: true as const });
  }
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      resolve({ aborted: true as const });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false as const, value });
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          resolve({ aborted: true as const });
        } else {
          reject(error);
        }
      },
    );
  });
}

export function defaultEdgeCache(): EdgeCache | null {
  if (typeof caches === "undefined") return null;
  return (caches as unknown as { default?: EdgeCache }).default ?? null;
}

export async function cacheMatch(
  cache: EdgeCache | null | undefined,
  key: Request | string | null | undefined,
): Promise<Response | undefined> {
  if (!cache || !key) return undefined;
  try {
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

export async function cachePut(
  cache: EdgeCache | null | undefined,
  key: Request | string | null | undefined,
  body: BodyInit | null,
  { ttl, contentType, headers = {} }: CachePutOptions,
): Promise<void> {
  if (!cache || !key) return;
  const responseHeaders: Record<string, string> = {
    "cache-control": `public, max-age=${ttl}`,
    ...(contentType !== undefined && { "content-type": contentType }),
    ...headers,
  };
  await cache.put(key, new Response(body, { headers: responseHeaders }));
}

export function scheduleCachePut(
  cache: EdgeCache | null | undefined,
  key: Request | string | null | undefined,
  body: BodyInit | null,
  {
    ttl,
    contentType,
    headers = {},
    waitUntil = null,
    label = "Transit cache write failed",
  }: ScheduleCachePutOptions,
): void {
  if (!cache || !key) return;
  const write = cachePut(cache, key, body, { ttl, contentType, headers })
    .catch(() => console.warn(label));
  if (waitUntil) waitUntil(write);
}

export async function cacheDelete(
  cache: EdgeCache | null | undefined,
  key: Request | string | null | undefined,
): Promise<void> {
  if (!cache || !key) return;
  try {
    await cache.delete?.(key);
  } catch {}
}

/**
 * Mark a JSON object body with `stale: true` using structured parsing while preserving
 * exact numeric tokens via JSON.rawJSON when supported by the runtime.
 */
function markJsonStale(raw: string): string {
  const rawJsonValue: unknown = Reflect.get(JSON, "rawJSON");
  const rawJson = typeof rawJsonValue === "function"
    ? (rawJsonValue as (text: string) => unknown)
    : undefined;
  const reviver = rawJson
    ? (_key: string, value: unknown, context?: { source?: string }): unknown =>
      typeof value === "number" && context?.source ? rawJson(context.source) : value
    : undefined;
  const parsed: unknown = JSON.parse(raw, reviver as Parameters<typeof JSON.parse>[1]);
  if (!isRecord(parsed)) return raw;
  const { stale: _ignored, ...rest } = parsed;
  return JSON.stringify({ stale: true, ...rest });
}

export function createAnswerCache({
  edgeCache = null,
  kvStore = null,
  r2Store = null,
  admit = null,
  waitUntil = null,
  now = () => Date.now(),
  refreshState = createRefreshState(),
  minSharedWriteEngineMs = 0,
  maxSharedWritesPerWindow = DEFAULT_SHARED_WRITE_BUDGET,
  sharedWriteWindowMs = DEFAULT_SHARED_WRITE_WINDOW_MS,
}: CreateAnswerCacheOptions = {}): AnswerCache {
  const schedule = (promise: Promise<unknown>): Promise<unknown> => {
    const handled = Promise.resolve(promise).catch(() => {});
    if (waitUntil) waitUntil(handled);
    return handled;
  };

  function consumeWriteBudget(): boolean {
    if (maxSharedWritesPerWindow <= 0) return false;
    if (!Number.isFinite(maxSharedWritesPerWindow)) return true;
    const current = now();
    const budget = refreshState.writeBudget;
    if (current - budget.windowStart >= sharedWriteWindowMs || current < budget.windowStart) {
      budget.windowStart = current;
      budget.count = 0;
    }
    if (budget.count >= maxSharedWritesPerWindow) return false;
    budget.count += 1;
    return true;
  }

  function shouldPersistShared(timing: string | undefined, alwaysPersist: boolean): boolean {
    if (alwaysPersist) return true;
    if (minSharedWriteEngineMs > 0) {
      const durationMs = parseEngineDurationMs(timing);
      if (durationMs === null || durationMs < minSharedWriteEngineMs) return false;
    }
    return consumeWriteBudget();
  }

  async function safeKvGet(key: string | null | undefined) {
    if (!kvStore || !key) return null;
    try {
      return await kvStore.getWithMetadata(key);
    } catch {
      console.warn("Last-good transit answer read failed");
      return null;
    }
  }

  function writeEdge(
    key: Request | null | undefined,
    ttl: number,
    body: BodyInit | null,
    contentType: string,
    headers: Record<string, string>,
    label: string,
  ): void {
    scheduleCachePut(edgeCache, key, body, {
      ttl,
      contentType,
      headers,
      waitUntil: schedule,
      label,
    });
  }

  function writeKv(
    key: string | null | undefined,
    value: string,
    options: { expirationTtl?: number; metadata?: { freshUntil?: number; tag?: string; contentType?: string; settled?: boolean } },
    label: string,
  ): void {
    if (!kvStore || !key) return;
    schedule(kvStore.put(key, value, options).catch(() => console.warn(label)));
  }

  function refreshInBackground(
    key: string,
    generation: string | number,
    refresh: () => Promise<boolean | undefined>,
  ): boolean {
    const { refreshing, failedRefreshes } = refreshState;
    const failure = failedRefreshes.get(key);
    const lastGood = failure?.generation === generation && failure.until > now();
    if (refreshing.has(key)) return lastGood;
    refreshing.add(key);
    schedule(
      refresh()
        .then((failed) => {
          if (failed === undefined) return; // Admission can stop a refresh before it reaches the engine.
          if (!failed) {
            failedRefreshes.delete(key);
            return;
          }
          // Remember failures for this saved copy without rewriting the cached body.
          failedRefreshes.delete(key);
          if (failedRefreshes.size >= MAX_FAILED_REFRESHES) {
            const oldest = failedRefreshes.keys().next().value;
            if (oldest !== undefined) failedRefreshes.delete(oldest);
          }
          failedRefreshes.set(key, { generation, until: now() + OPEN_TTL * 1000 });
        })
        .catch(() => console.warn("Transit cache refresh failed"))
        .finally(() => refreshing.delete(key)),
    );
    return lastGood;
  }

  async function readShared(
    r2Key: string | null | undefined,
    edgeKey: Request | null | undefined,
    edgeClosedTtl: number,
    kvTtl: number,
  ): Promise<
    | { state: "disabled" | "miss" | "error" }
    | { state: "hit"; result: AnswerResult<BodyInit | null> }
  > {
    if (!r2Store || !r2Key) return { state: "disabled" };
    try {
      const object = await r2Store.get(r2Key);
      if (!object) return { state: "miss" };
      const contentType = object.httpMetadata?.contentType;
      const remaining = Math.ceil((object.uploaded.getTime() + kvTtl * 1000 - now()) / 1000);
      if (!contentType || remaining <= 0) {
        await object.body?.cancel?.();
        return { state: "miss" };
      }
      let clientBody: ReadableStream<Uint8Array> = object.body;
      if (edgeCache && edgeKey) {
        const [forClient, forEdge] = object.body.tee();
        clientBody = forClient;
        writeEdge(
          edgeKey,
          Math.min(edgeClosedTtl, remaining),
          forEdge,
          contentType,
          {},
          "Transit question cache write failed",
        );
      }
      return {
        state: "hit",
        result: {
          ok: true,
          body: clientBody,
          contentType,
          cached: true,
          stale: false,
          lastGood: false,
          source: "r2",
        },
      };
    } catch {
      console.warn("Shared transit answer read failed");
      return { state: "error" };
    }
  }

  async function readLastGood(
    kvKey: string | null | undefined,
    fallbackResponse: () => Response,
  ): Promise<AnswerResult<string>> {
    try {
      const saved = await safeKvGet(kvKey);
      if (saved?.value != null && saved.metadata?.contentType) {
        const { value, metadata: { contentType } } = saved;
        const body = contentType.toLowerCase().startsWith("application/json")
          ? markJsonStale(value)
          : value;
        return {
          ok: true,
          body,
          contentType,
          cached: false,
          stale: false,
          lastGood: true,
          source: "kv",
        };
      }
    } catch {
      console.warn("Last-good transit answer read failed");
    }
    return { ok: false, response: fallbackResponse() };
  }

  async function readCachedSwr({
    edgeKey = null,
    kvKey = null,
  }: { edgeKey?: Request | null; kvKey?: string | null }): Promise<CachedSwrResult | null> {
    const cached = edgeKey ? await cacheMatch(edgeCache, edgeKey) : undefined;
    if (cached) {
      const freshUntil = Number(cached.headers.get(FRESH_UNTIL_HEADER));
      return { raw: await cached.text(), stale: !(freshUntil > now()), source: "edge" };
    }
    const saved = await safeKvGet(kvKey);
    if (saved?.value != null) {
      const freshUntil = saved.metadata?.freshUntil ?? 0;
      return { raw: saved.value, stale: !(freshUntil > now()), source: "kv" };
    }
    return null;
  }

  async function readSwr(options: ReadSwrOptions & { textBody: true }): Promise<AnswerResult<string>>;
  async function readSwr(options: ReadSwrOptions): Promise<AnswerResult<BodyInit | null>>;
  async function readSwr({
    edgeKey = null,
    kvKey = null,
    contentType = "application/json",
    freshMs,
    tag = null,
    forceRefresh = false,
    backfillEdgeOnStale = false,
    textBody = false,
    edgeTtl = LAST_GOOD_TTL,
    kvTtl = LAST_GOOD_TTL,
    edgeWriteLabel = "Transit cache write failed",
    kvWriteLabel = "Last-good transit write failed",
    fetch: fetchFresh,
  }: ReadSwrOptions): Promise<AnswerResult<BodyInit | null>> {
    const edgeHeaders = (freshUntil: number, storedTag: string | null | undefined): Record<string, string> => ({
      [FRESH_UNTIL_HEADER]: String(freshUntil),
      ...(storedTag != null && { [INDEX_REVISION_HEADER]: storedTag }),
    });

    const refill = async (): Promise<AnswerResult<string>> => {
      const denied = admit ? await admit() : null;
      if (denied) return { ok: false, response: denied, failed: undefined };
      const result = await fetchFresh();
      if (!result.ok) {
        return { ok: false, response: result.response, failed: result.failed ?? true };
      }
      const resolvedType = result.contentType ?? contentType;
      if (result.cacheable !== false) {
        const freshUntil = now() + freshMs;
        writeEdge(edgeKey, edgeTtl, result.body, resolvedType, edgeHeaders(freshUntil, tag), edgeWriteLabel);
        const metadata = tag != null ? { freshUntil, tag } : { freshUntil };
        writeKv(kvKey, result.body, { expirationTtl: kvTtl, metadata }, kvWriteLabel);
      }
      return {
        ok: true,
        body: result.body,
        contentType: resolvedType,
        cached: false,
        stale: Boolean(result.stale),
        lastGood: false,
        source: result.source ?? "engine",
        timing: result.timing,
        failed: false,
      };
    };

    if (forceRefresh) return refill();

    const triggerBackground = (storedTag: string | null | undefined, freshUntil: number): boolean => {
      const refreshKey = edgeKey?.url ?? kvKey ?? "swr";
      const generation = tag != null ? `${tag}/${storedTag}/${freshUntil}` : freshUntil;
      return refreshInBackground(refreshKey, generation, async () => {
        const result = await refill();
        if (!result.ok) await result.response?.body?.cancel?.();
        return result.failed;
      });
    };

    const cached = edgeKey ? await cacheMatch(edgeCache, edgeKey) : undefined;
    if (cached) {
      const freshUntil = Number(cached.headers.get(FRESH_UNTIL_HEADER));
      const storedTag = tag != null ? cached.headers.get(INDEX_REVISION_HEADER) : null;
      const stale = (tag != null && storedTag !== tag) || !(freshUntil > now());
      const lastGood = stale && triggerBackground(storedTag, freshUntil);
      const body = textBody ? await cached.text() : cached.body;
      return {
        ok: true,
        body,
        contentType: cached.headers.get("content-type") ?? contentType,
        cached: true,
        stale,
        lastGood,
        source: "edge",
      };
    }

    const saved = await safeKvGet(kvKey);
    if (saved?.value != null && (tag == null || Boolean(saved.metadata?.tag))) {
      const freshUntil = saved.metadata?.freshUntil ?? 0;
      const storedTag = tag != null ? saved.metadata?.tag : null;
      const stale = (tag != null && storedTag !== tag) || !(freshUntil > now());
      if (!stale || backfillEdgeOnStale) {
        writeEdge(edgeKey, edgeTtl, saved.value, contentType, edgeHeaders(freshUntil, storedTag), edgeWriteLabel);
      }
      const lastGood = stale && triggerBackground(storedTag, freshUntil);
      return {
        ok: true,
        body: saved.value,
        contentType,
        cached: true,
        stale,
        lastGood,
        source: "kv",
      };
    }

    return refill();
  }

  async function persistSharedAnswer(
    result: Extract<VersionedFetchResult, { ok: true }>,
    {
      reusable,
      r2Key,
      kvKey,
      kvTtl,
      awaitSharedWrite,
    }: {
      reusable: boolean;
      r2Key: string | null;
      kvKey: string | null;
      kvTtl: number;
      awaitSharedWrite: boolean;
    },
  ): Promise<string | undefined> {
    let timing = result.timing;
    const settled = Boolean(result.settled);
    const putKv = (): Promise<void> => kvStore && kvKey
      ? kvStore.put(kvKey, result.body, {
        expirationTtl: kvTtl,
        metadata: { contentType: result.contentType, settled: reusable && settled },
      }).catch(() => console.warn("Last-good transit answer write failed"))
      : Promise.resolve();

    if (reusable && r2Store && r2Key && settled) {
      if (awaitSharedWrite) {
        let sharedStored = false;
        try {
          const started = performance.now();
          await r2Store.put(r2Key, result.body, { httpMetadata: { contentType: result.contentType } });
          sharedStored = true;
          const metric = `store;desc=r2;dur=${(performance.now() - started).toFixed(2)}`;
          timing = timing ? `${timing}, ${metric}` : metric;
        } catch {
          console.warn("Shared transit answer write failed");
        }
        if (!sharedStored) schedule(putKv());
      } else {
        timing = timing ? `${timing}, store;desc=r2` : "store;desc=r2";
        schedule(
          r2Store.put(r2Key, result.body, { httpMetadata: { contentType: result.contentType } })
            .catch(() => {
              console.warn("Shared transit answer write failed");
              return putKv();
            }),
        );
      }
    } else if (kvStore && kvKey) {
      schedule(putKv());
    }
    return timing;
  }

  async function readVersioned({
    edgeKey = null,
    kvKey = null,
    r2Key = null,
    reusable = false,
    edgeClosedTtl = CLOSED_TTL,
    edgeOpenTtl = OPEN_TTL,
    kvTtl = LAST_GOOD_TTL,
    awaitSharedWrite = false,
    alwaysPersist = false,
    shareInFlight = true,
    signal,
    fallbackResponse,
    fetch: fetchFresh,
  }: ReadVersionedOptions): Promise<AnswerResult<BodyInit | null>> {
    const cached = edgeKey ? await cacheMatch(edgeCache, edgeKey) : undefined;
    if (cached) {
      return {
        ok: true,
        body: cached.body,
        contentType: cached.headers.get("content-type") ?? "application/json",
        cached: true,
        stale: false,
        lastGood: false,
        source: "edge",
      };
    }

    if (reusable) {
      const shared = await readShared(r2Key, edgeKey, edgeClosedTtl, kvTtl);
      if (shared.state === "hit") return shared.result;
      if (shared.state !== "miss") {
        const saved = await safeKvGet(kvKey);
        if (saved?.value != null && saved.metadata?.settled === true && saved.metadata.contentType) {
          const { value, metadata: { contentType } } = saved;
          writeEdge(edgeKey, edgeClosedTtl, value, contentType, {}, "Transit question cache write failed");
          return {
            ok: true,
            body: value,
            contentType,
            cached: true,
            stale: false,
            lastGood: false,
            source: "kv",
          };
        }
      }
    }

    const denied = admit ? await admit() : null;
    if (denied) return { ok: false, response: denied };

    const flightKey = edgeKey?.url ?? r2Key ?? kvKey;
    const existing = flightKey ? refreshState.inFlight.get(flightKey) : undefined;
    let joined: InFlightVersionedOutcome | undefined;
    if (existing) {
      schedule(existing);
      const awaited = await awaitWithSignal(existing, signal);
      if (awaited.aborted) return { ok: false, response: fallbackResponse() };
      joined = awaited.value;
    }
    // A caller that keeps its own flight (warm-up) asks for itself when the flight it joined
    // fell back without the Engine, for example while the location holds back from it.
    if (joined && (shareInFlight || !joined.fellBack)) {
      const outcome = joined;
      if (alwaysPersist && !outcome.sharedPersisted && outcome.fetchResult?.cacheable && edgeKey) {
        outcome.sharedPersisted = true;
        const timing = await persistSharedAnswer(outcome.fetchResult, {
          reusable,
          r2Key,
          kvKey,
          kvTtl,
          awaitSharedWrite,
        });
        if (outcome.result.ok) {
          return { ...outcome.result, timing };
        }
      }
      return materializeResult(outcome.result);
    }

    let flightPromise: Promise<InFlightVersionedOutcome> | undefined;
    flightPromise = (async (): Promise<InFlightVersionedOutcome> => {
      try {
        const result = await fetchFresh();
        if (!result.ok) {
          if (result.fallback) {
            const instead = result.response;
            const lastGood = await readLastGood(kvKey, instead ? () => instead : fallbackResponse);
            if (lastGood.ok) return { result: lastGood, sharedPersisted: false, fellBack: true };
            return {
              result: {
                ok: false,
                error: await serializeErrorResponse(lastGood.response),
                ...(lastGood.failed !== undefined && { failed: lastGood.failed }),
              },
              sharedPersisted: false,
              fellBack: true,
            };
          }
          return {
            result: { ok: false, error: await serializeErrorResponse(result.response) },
            sharedPersisted: false,
          };
        }

        let timing = result.timing;
        let sharedPersisted = false;
        if (result.cacheable && edgeKey) {
          const settled = Boolean(result.settled);
          const ttl = reusable && settled ? edgeClosedTtl : edgeOpenTtl;
          writeEdge(edgeKey, ttl, result.body, result.contentType, {}, "Transit question cache write failed");

          const hasPersistentTarget = Boolean(
            (reusable && r2Store && r2Key && settled) || (kvStore && kvKey),
          );
          if (hasPersistentTarget && shouldPersistShared(result.timing, alwaysPersist)) {
            sharedPersisted = true;
            timing = await persistSharedAnswer(result, {
              reusable,
              r2Key,
              kvKey,
              kvTtl,
              awaitSharedWrite,
            });
          }
        }

        return {
          result: {
            ok: true,
            body: result.body,
            contentType: result.contentType,
            cached: false,
            stale: false,
            lastGood: false,
            source: result.source ?? "engine",
            timing,
          },
          fetchResult: result,
          sharedPersisted,
        };
      } finally {
        if (flightKey && shareInFlight && refreshState.inFlight.get(flightKey) === flightPromise) {
          refreshState.inFlight.delete(flightKey);
        }
      }
    })();

    if (flightKey && shareInFlight) {
      refreshState.inFlight.set(flightKey, flightPromise);
      schedule(flightPromise);
    }
    const awaited = await awaitWithSignal(flightPromise, signal);
    if (awaited.aborted) return { ok: false, response: fallbackResponse() };
    return materializeResult(awaited.value.result);
  }

  return {
    readSwr,
    readVersioned,
    readCachedSwr,
  };
}
