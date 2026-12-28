import { tagFailureReason } from "./failure-reason.ts";
import type { Authorize, EdgeCache, KvMetadata, KvStore, R2Store, WaitUntil } from "./types.ts";
import { isRecord } from "./validate.ts";

export const CLOSED_TTL = 7 * 24 * 60 * 60;
export const OPEN_TTL = 30;
// KV keeps a last good copy this long. KV bills for writes and stored bytes, so the copy is short-lived:
// a week outlasts any Engine outage we answer from it.
export const LAST_GOOD_TTL = 7 * 24 * 60 * 60;
// How long a settled answer in R2, and a cached index or catalogue at the edge, stays usable. It must match the
// 7-day expiration rule on the settled/v1/ prefix.
export const SHARED_ANSWER_TTL = 7 * 24 * 60 * 60;
// Scope shared R2 objects to a cache-only prefix with a matching bucket lifecycle rule.
export const SHARED_ANSWER_PREFIX = "settled/v1/";
export const FRESH_UNTIL_HEADER = "x-transit-cache-fresh-until";
export const DEFAULT_SHARED_CACHE_MIN_ENGINE_MS = 250;
export const DEFAULT_SHARED_WRITE_BUDGET = 60;
export const DEFAULT_SHARED_WRITE_WINDOW_MS = 60_000;

const INDEX_REVISION_HEADER = "x-transit-cache-index-revision";
const MAX_FAILED_REFRESHES = 256;
const MAX_KV_WRITE_MEMOS = 512;

/**
 * How a versioned answer is kept.
 * - `settled`: may become a settled answer (a closed period or the method registry). A settled answer lives a week
 *   at the edge and 30 days in the shared R2 tier; until the Engine settles it, it is kept like `open`.
 * - `open`: may still change. Thirty seconds at the edge, with a week-long KV last-good copy.
 */
export type VersionedFreshness = "settled" | "open";

/**
 * How a stale-while-revalidate answer is kept.
 * - `catalogue`: the city catalogue, fresh for 30 seconds.
 * - `index`: an index answer, fresh for the Engine's own refresh interval and tied to the catalogue `tag` it was
 *   built from, so a new cut reads as stale at once.
 */
export type SwrFreshness =
  | { class: "catalogue" }
  | { class: "index"; freshMs: number; tag: string };

export type FreshnessClass = VersionedFreshness | SwrFreshness["class"];

/**
 * Who pays for keeping an answer beyond the edge.
 * - `none`: free Edge Cache only; never writes to R2 or KV (used for verified crawlers).
 * - `budgeted`: slow answers only, within the per-isolate write budget.
 * - `always`: every cacheable answer, outside the budget.
 * - `awaited`: like `always`, and the R2 write finishes before the answer returns (the warm-up).
 */
export type PersistMode = "none" | "budgeted" | "always" | "awaited";

export interface VersionedPolicy {
  /** Looks in, and writes settled answers to, the shared R2 tier. */
  shared: boolean;
  /** Edge life of an answer the Engine settled. */
  settledEdgeTtl: number;
  /** Edge life of an answer that may still change. */
  openEdgeTtl: number;
  kvTtl: number;
  /** Life of a settled R2 object, independent of kvTtl. */
  sharedTtl: number;
  edgeWriteLabel: string;
  kvWriteLabel: string;
}

export interface SwrPolicy {
  /** Fixed freshness; null when the caller's freshness class carries it. */
  freshMs: number | null;
  contentType: string;
  edgeTtl: number;
  kvTtl: number;
  /** Copy a stale KV answer back to the edge while it refreshes. */
  backfillEdgeOnStale: boolean;
  edgeWriteLabel: string;
  kvWriteLabel: string;
}

const QUESTION_EDGE_WRITE_LABEL = "Transit question cache write failed";
const QUESTION_KV_WRITE_LABEL = "Last-good transit answer write failed";

export const VERSIONED_POLICIES: Readonly<Record<VersionedFreshness, Readonly<VersionedPolicy>>> = {
  settled: {
    shared: true,
    settledEdgeTtl: CLOSED_TTL,
    openEdgeTtl: OPEN_TTL,
    kvTtl: LAST_GOOD_TTL,
    sharedTtl: SHARED_ANSWER_TTL,
    edgeWriteLabel: QUESTION_EDGE_WRITE_LABEL,
    kvWriteLabel: QUESTION_KV_WRITE_LABEL,
  },
  open: {
    shared: false,
    settledEdgeTtl: OPEN_TTL,
    openEdgeTtl: OPEN_TTL,
    kvTtl: LAST_GOOD_TTL,
    sharedTtl: SHARED_ANSWER_TTL,
    edgeWriteLabel: QUESTION_EDGE_WRITE_LABEL,
    kvWriteLabel: QUESTION_KV_WRITE_LABEL,
  },
};

export const SWR_POLICIES: Readonly<Record<SwrFreshness["class"], Readonly<SwrPolicy>>> = {
  catalogue: {
    freshMs: OPEN_TTL * 1000,
    contentType: "application/json",
    edgeTtl: SHARED_ANSWER_TTL,
    kvTtl: LAST_GOOD_TTL,
    backfillEdgeOnStale: false,
    edgeWriteLabel: "Transit city cache write failed",
    kvWriteLabel: "Last-good city catalog write failed",
  },
  index: {
    freshMs: null,
    contentType: "application/json",
    edgeTtl: SHARED_ANSWER_TTL,
    kvTtl: LAST_GOOD_TTL,
    backfillEdgeOnStale: true,
    edgeWriteLabel: "Transit index cache write failed",
    kvWriteLabel: "Last-good transit index write failed",
  },
};

/** What this isolate last put in, or found already in, KV under a key. The body itself is not kept. */
export interface KvWriteMemo {
  sha256: string;
  signature: string;
  writtenAt: number;
}

export interface FailedRefresh {
  generation: string | number;
  until: number;
}

export interface WriteBudgetState {
  windowStart: number;
  count: number;
}

/**
 * State one isolate keeps between requests. It holds plain values only. A promise, stream or Response made by one
 * request is tied to that request's I/O: another request awaiting or reading it fails once the first one ends.
 */
export interface RefreshState {
  refreshing: Set<string>;
  failedRefreshes: Map<string, FailedRefresh>;
  writeBudget: WriteBudgetState;
  /** Newest-last, capped at MAX_KV_WRITE_MEMOS keys. */
  kvWrites: Map<string, KvWriteMemo>;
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
  freshness: SwrFreshness;
  edgeKey?: Request | null;
  kvKey?: string | null;
  forceRefresh?: boolean;
  /** Wait up to this many ms for a fresh copy when a cached copy is stale, then serve stale and finish via waitUntil. */
  revalidateWaitMs?: number;
  textBody?: boolean;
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
      /** Asked instead of sending `response` when no last-good answer exists. */
      otherwise?: () => Promise<VersionedFetchResult>;
    }
  | {
      ok: false;
      fallback?: false;
      response: Response;
    };

export interface ReadVersionedOptions {
  freshness: VersionedFreshness;
  persist?: PersistMode;
  /** Check admission before reading shared R2/KV tiers so rate-limited crawlers never burn R2 reads. */
  admitBeforeShared?: boolean;
  edgeKey?: Request | null;
  kvKey?: string | null;
  r2Key?: string | null;
  /** The visitor's request signal. The Engine call itself carries on so its answer is still kept. */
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
    writeBudget: { windowStart: 0, count: 0 },
    kvWrites: new Map(),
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

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let hex = "";
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, "0");
  return hex;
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

  function shouldPersistShared(timing: string | undefined, persist: PersistMode): boolean {
    if (persist === "none") return false;
    if (persist !== "budgeted") return true;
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

  function rememberKvWrite(key: string, memo: KvWriteMemo): void {
    const { kvWrites } = refreshState;
    kvWrites.delete(key);
    kvWrites.set(key, memo);
    if (kvWrites.size > MAX_KV_WRITE_MEMOS) {
      const oldest = kvWrites.keys().next().value;
      if (oldest !== undefined) kvWrites.delete(oldest);
    }
  }

  /**
   * Whether KV already holds exactly `value` under `key`, and when it was written.
   * The body hash sits in the KV metadata, so the stored body is opened as a stream and cancelled unread: a
   * multi-megabyte answer costs one KV read, never its bytes. An entry written before hashes were kept is compared
   * byte for byte, so the check stays exact.
   */
  async function storedKvCopy(
    key: string,
    value: string,
    sha256: string,
  ): Promise<{ metadata: KvMetadata; same: boolean } | null> {
    if (!kvStore) return null;
    let saved: { value: ReadableStream | null; metadata: KvMetadata | null };
    try {
      saved = await kvStore.getWithMetadata(key, "stream");
    } catch {
      console.warn("Last-good transit answer read failed");
      return null;
    }
    const { value: body, metadata } = saved;
    let consumed = false;
    try {
      if (!body || !metadata) return null;
      if (typeof metadata.sha256 === "string") return { metadata, same: metadata.sha256 === sha256 };
      consumed = true;
      return { metadata, same: (await new Response(body).text()) === value };
    } finally {
      if (body && !consumed) await body.cancel().catch(() => {});
    }
  }

  /**
   * Put an answer in KV unless the same answer is already there with enough life left.
   * A copy this isolate wrote or confirmed costs nothing to skip. Otherwise one KV metadata read (ten times cheaper
   * than a write) shows whether the stored body hash and its `matches` fields are unchanged and written less than
   * half the lifetime ago, so the expiry never lapses on an answer that keeps coming back unchanged.
   * A skipped write leaves the stored `freshUntil` as it was, which can only read as staler, never fresher.
   * Any read or write failure falls through to a write attempt and never reaches the caller.
   */
  async function putKvIfChanged(
    key: string,
    value: string,
    {
      expirationTtl,
      metadata,
      signature,
      matches,
      label,
    }: {
      expirationTtl: number;
      metadata: KvMetadata;
      signature: string;
      matches: (stored: KvMetadata) => boolean;
      label: string;
    },
  ): Promise<void> {
    if (!kvStore) return;
    try {
      const refreshAfterMs = (expirationTtl * 1000) / 2;
      const young = (writtenAt: number | undefined): writtenAt is number => {
        const age = now() - (writtenAt ?? Number.NaN);
        return age >= 0 && age < refreshAfterMs;
      };
      const sha256 = await sha256Hex(value);
      const memo = refreshState.kvWrites.get(key);
      if (memo && memo.sha256 === sha256 && memo.signature === signature && young(memo.writtenAt)) {
        rememberKvWrite(key, memo);
        return;
      }
      const stored = await storedKvCopy(key, value, sha256);
      const storedAt = stored?.metadata.writtenAt;
      if (stored?.same && matches(stored.metadata) && young(storedAt)) {
        rememberKvWrite(key, { sha256, signature, writtenAt: storedAt });
        return;
      }
      const writtenAt = now();
      await kvStore.put(key, value, { expirationTtl, metadata: { ...metadata, writtenAt, sha256 } });
      rememberKvWrite(key, { sha256, signature, writtenAt });
    } catch {
      console.warn(label);
    }
  }

  function writeKv(
    key: string | null | undefined,
    value: string,
    options: Parameters<typeof putKvIfChanged>[2],
  ): void {
    if (!kvStore || !key) return;
    schedule(putKvIfChanged(key, value, options));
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
    policy: VersionedPolicy,
  ): Promise<
    | { state: "disabled" | "miss" | "error" }
    | { state: "hit"; result: AnswerResult<BodyInit | null> }
  > {
    if (!r2Store || !r2Key) return { state: "disabled" };
    try {
      const object = await r2Store.get(r2Key);
      if (!object) return { state: "miss" };
      const contentType = object.httpMetadata?.contentType;
      const remaining = Math.ceil((object.uploaded.getTime() + policy.sharedTtl * 1000 - now()) / 1000);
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
          Math.min(policy.settledEdgeTtl, remaining),
          forEdge,
          contentType,
          {},
          policy.edgeWriteLabel,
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
    freshness,
    edgeKey = null,
    kvKey = null,
    forceRefresh = false,
    revalidateWaitMs = 0,
    textBody = false,
    fetch: fetchFresh,
  }: ReadSwrOptions): Promise<AnswerResult<BodyInit | null>> {
    const policy = SWR_POLICIES[freshness.class];
    const { contentType } = policy;
    const freshMs = freshness.class === "index" ? freshness.freshMs : policy.freshMs ?? 0;
    const tag = freshness.class === "index" ? freshness.tag : null;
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
        writeEdge(edgeKey, policy.edgeTtl, result.body, resolvedType, edgeHeaders(freshUntil, tag), policy.edgeWriteLabel);
        const metadata = tag != null ? { freshUntil, tag } : { freshUntil };
        writeKv(kvKey, result.body, {
          expirationTtl: policy.kvTtl,
          metadata,
          signature: `swr|${tag ?? ""}`,
          matches: (stored) => (stored.tag ?? null) === (tag ?? null),
          label: policy.kvWriteLabel,
        });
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

    const recordRefreshOutcome = (
      refreshKey: string,
      generation: string | number,
      failed: boolean | undefined,
    ): void => {
      if (failed === undefined) return;
      const { failedRefreshes } = refreshState;
      if (!failed) {
        failedRefreshes.delete(refreshKey);
        return;
      }
      failedRefreshes.delete(refreshKey);
      if (failedRefreshes.size >= MAX_FAILED_REFRESHES) {
        const oldest = failedRefreshes.keys().next().value;
        if (oldest !== undefined) failedRefreshes.delete(oldest);
      }
      failedRefreshes.set(refreshKey, { generation, until: now() + OPEN_TTL * 1000 });
    };

    const awaitBoundedRevalidate = async (
      storedTag: string | null | undefined,
      freshUntil: number,
    ): Promise<{ done: true; result: AnswerResult<string> | null } | { done: false }> => {
      const refreshKey = edgeKey?.url ?? kvKey ?? "swr";
      const generation = tag != null ? `${tag}/${storedTag}/${freshUntil}` : freshUntil;
      const { refreshing } = refreshState;
      const ownsRefresh = !refreshing.has(refreshKey);
      if (ownsRefresh) refreshing.add(refreshKey);
      const settled = refill()
        .then(async (result) => {
          if (!result.ok) await result.response?.body?.cancel?.().catch(() => {});
          recordRefreshOutcome(refreshKey, generation, result.failed);
          return result;
        })
        .catch(() => {
          console.warn("Transit cache refresh failed");
          return null;
        })
        .finally(() => {
          if (ownsRefresh) refreshing.delete(refreshKey);
        });
      schedule(settled.then(() => undefined));

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          settled.then((result) => ({ done: true as const, result })),
          new Promise<{ done: false }>((resolve) => {
            timer = setTimeout(() => resolve({ done: false }), revalidateWaitMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const cached = edgeKey ? await cacheMatch(edgeCache, edgeKey) : undefined;
    if (cached) {
      const freshUntil = Number(cached.headers.get(FRESH_UNTIL_HEADER));
      const storedTag = tag != null ? cached.headers.get(INDEX_REVISION_HEADER) : null;
      const stale = (tag != null && storedTag !== tag) || !(freshUntil > now());
      if (stale && revalidateWaitMs > 0) {
        const outcome = await awaitBoundedRevalidate(storedTag, freshUntil);
        if (outcome.done && outcome.result?.ok) {
          await cached.body?.cancel?.().catch(() => {});
          return outcome.result;
        }
        const body = textBody ? await cached.text() : cached.body;
        return {
          ok: true,
          body,
          contentType: cached.headers.get("content-type") ?? contentType,
          cached: true,
          stale: true,
          lastGood: Boolean(outcome.done && outcome.result && !outcome.result.ok && outcome.result.failed),
          source: "edge",
        };
      }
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
      if (stale && revalidateWaitMs > 0) {
        const outcome = await awaitBoundedRevalidate(storedTag, freshUntil);
        if (outcome.done && outcome.result?.ok) return outcome.result;
        if (policy.backfillEdgeOnStale) {
          writeEdge(edgeKey, policy.edgeTtl, saved.value, contentType, edgeHeaders(freshUntil, storedTag), policy.edgeWriteLabel);
        }
        return {
          ok: true,
          body: saved.value,
          contentType,
          cached: true,
          stale: true,
          lastGood: Boolean(outcome.done && outcome.result && !outcome.result.ok && outcome.result.failed),
          source: "kv",
        };
      }
      if (!stale || policy.backfillEdgeOnStale) {
        writeEdge(edgeKey, policy.edgeTtl, saved.value, contentType, edgeHeaders(freshUntil, storedTag), policy.edgeWriteLabel);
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
      policy,
      r2Key,
      kvKey,
      persist,
    }: {
      policy: VersionedPolicy;
      r2Key: string | null;
      kvKey: string | null;
      persist: PersistMode;
    },
  ): Promise<string | undefined> {
    let timing = result.timing;
    const settled = Boolean(result.settled);
    const lastGoodSettled = policy.shared && settled;
    const putKv = (): Promise<void> => kvStore && kvKey
      ? putKvIfChanged(kvKey, result.body, {
        expirationTtl: policy.kvTtl,
        metadata: { contentType: result.contentType, settled: lastGoodSettled },
        signature: `versioned|${result.contentType}|${lastGoodSettled}`,
        matches: (stored) => stored.contentType === result.contentType && Boolean(stored.settled) === lastGoodSettled,
        label: policy.kvWriteLabel,
      })
      : Promise.resolve();

    if (policy.shared && r2Store && r2Key && settled) {
      if (persist === "awaited") {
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

  /** Ask the Engine once for this request and keep a cacheable answer. */
  async function answerFromEngine(
    fetchFresh: () => Promise<VersionedFetchResult>,
    {
      policy,
      persist,
      edgeKey,
      kvKey,
      r2Key,
      fallbackResponse,
    }: {
      policy: VersionedPolicy;
      persist: PersistMode;
      edgeKey: Request | null;
      kvKey: string | null;
      r2Key: string | null;
      fallbackResponse: () => Response;
    },
  ): Promise<AnswerResult<BodyInit | null>> {
    let result = await fetchFresh();
    if (!result.ok) {
      if (!result.fallback) return { ok: false, response: result.response };
      const instead = result.response;
      const lastGood = await readLastGood(kvKey, instead ? () => instead : fallbackResponse);
      if (lastGood.ok && instead) await instead.body?.cancel().catch(() => {});
      if (lastGood.ok || !result.otherwise) return lastGood;
      await lastGood.response.body?.cancel().catch(() => {});
      result = await result.otherwise();
      if (!result.ok) {
        return { ok: false, response: result.response ?? fallbackResponse() };
      }
    }

    let timing = result.timing;
    if (result.cacheable && edgeKey) {
      const settled = Boolean(result.settled);
      const ttl = settled ? policy.settledEdgeTtl : policy.openEdgeTtl;
      writeEdge(edgeKey, ttl, result.body, result.contentType, {}, policy.edgeWriteLabel);

      const hasPersistentTarget = Boolean(
        (policy.shared && r2Store && r2Key && settled) || (kvStore && kvKey),
      );
      if (hasPersistentTarget && shouldPersistShared(result.timing, persist)) {
        timing = await persistSharedAnswer(result, { policy, r2Key, kvKey, persist });
      }
    }

    return {
      ok: true,
      body: result.body,
      contentType: result.contentType,
      cached: false,
      stale: false,
      lastGood: false,
      source: result.source ?? "engine",
      timing,
    };
  }

  async function readVersioned({
    freshness,
    persist = "budgeted",
    admitBeforeShared = false,
    edgeKey = null,
    kvKey = null,
    r2Key = null,
    signal,
    fallbackResponse,
    fetch: fetchFresh,
  }: ReadVersionedOptions): Promise<AnswerResult<BodyInit | null>> {
    const policy = VERSIONED_POLICIES[freshness];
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

    if (admitBeforeShared) {
      const denied = admit ? await admit() : null;
      if (denied) return { ok: false, response: denied };
    }

    if (policy.shared) {
      const shared = await readShared(r2Key, edgeKey, policy);
      if (shared.state === "hit") return shared.result;
      if (shared.state !== "miss") {
        const saved = await safeKvGet(kvKey);
        if (saved?.value != null && saved.metadata?.settled === true && saved.metadata.contentType) {
          const { value, metadata: { contentType } } = saved;
          writeEdge(edgeKey, policy.settledEdgeTtl, value, contentType, {}, policy.edgeWriteLabel);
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

    if (!admitBeforeShared) {
      const denied = admit ? await admit() : null;
      if (denied) return { ok: false, response: denied };
    }

    // Every request asks for itself. Concurrent misses are not joined through isolate memory: a promise made by
    // one request is tied to its I/O, and the Workers runtime fails any other request still awaiting it once that
    // request ends. Edge, R2 and KV share the answer once one request has kept it.
    const flight = answerFromEngine(fetchFresh, { policy, persist, edgeKey, kvKey, r2Key, fallbackResponse });
    // The Engine call outlives a visitor who leaves, inside this request's own waitUntil, so its answer is kept.
    schedule(flight);
    const awaited = await awaitWithSignal(flight, signal);
    if (awaited.aborted) {
      schedule(flight.then(async (result) => {
        if (!result.ok) await result.response.body?.cancel().catch(() => {});
      }));
      return { ok: false, response: tagFailureReason(fallbackResponse(), "left") };
    }
    return awaited.value;
  }

  return {
    readSwr,
    readVersioned,
    readCachedSwr,
  };
}
