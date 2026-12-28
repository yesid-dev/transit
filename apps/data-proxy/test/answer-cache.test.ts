import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLOSED_TTL,
  createAnswerCache,
  createRefreshState,
  FRESH_UNTIL_HEADER,
  LAST_GOOD_TTL,
  OPEN_TTL,
  parseEngineDurationMs,
  SHARED_ANSWER_TTL,
  SWR_POLICIES,
  VERSIONED_POLICIES,
  type ReadSwrOptions,
  type ReadVersionedOptions,
} from "../src/answer-cache.ts";
import type { KvMetadata, KvStore, R2ObjectBodyLike, R2Store } from "../src/types.ts";
import { createMemoryCache } from "./helpers/proxy-context.ts";

interface StoredKvEntry {
  value: string;
  expirationTtl?: number;
  metadata: KvMetadata | null;
}

interface StoredR2Entry {
  body: string | ReadableStream | ArrayBuffer | ArrayBufferView;
  httpMetadata?: { contentType?: string };
  uploaded: Date;
}

function createAdapters() {
  let clock = Date.UTC(2026, 10, 27, 12, 0, 0);
  const edgeCache = createMemoryCache(() => clock);
  const edgeEntries = edgeCache.entries;
  const kvEntries = new Map<string, StoredKvEntry>();
  const r2Entries = new Map<string, StoredR2Entry>();
  const tasks: Promise<unknown>[] = [];
  let admitCalls = 0;
  let admitResult: Response | null = null;
  let kvGetCalls = 0;

  const kvStore: KvStore = {
    getWithMetadata: (async (key: string, type?: "stream") => {
      kvGetCalls += 1;
      const entry = kvEntries.get(key);
      if (!entry) return { value: null, metadata: null };
      return { value: type === "stream" ? new Response(entry.value).body : entry.value, metadata: entry.metadata };
    }) as KvStore["getWithMetadata"],
    async put(key, value, options) {
      kvEntries.set(key, {
        value: typeof value === "string" ? value : await new Response(value as BodyInit).text(),
        expirationTtl: options?.expirationTtl,
        metadata: options?.metadata ?? null,
      });
    },
  };

  const r2Store: R2Store = {
    async get(key) {
      const entry = r2Entries.get(key);
      if (!entry) return null;
      const body = new Response(entry.body as BodyInit).body;
      assert.ok(body);
      return {
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        body,
        json: <T = unknown>() => new Response(entry.body as BodyInit).json() as Promise<T>,
      };
    },
    async put(key, body, options) {
      r2Entries.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date(clock) });
    },
  };

  const cache = createAnswerCache({
    edgeCache,
    kvStore,
    r2Store,
    admit: async () => {
      admitCalls += 1;
      return admitResult;
    },
    waitUntil: (promise) => {
      tasks.push(promise);
    },
    now: () => clock,
  });

  return {
    cache,
    edgeEntries,
    kvEntries,
    r2Entries,
    edgeCache,
    kvStore,
    r2Store,
    tasks,
    get admitCalls() {
      return admitCalls;
    },
    get kvGetCalls() {
      return kvGetCalls;
    },
    setAdmitResult(value: Response | null) {
      admitResult = value;
    },
    tick(ms: number) {
      clock += ms;
    },
    now: () => clock,
    async flush() {
      while (tasks.length) {
        const batch = tasks.splice(0);
        await Promise.all(batch);
      }
    },
  };
}

async function readLastGoodFallback(raw: string) {
  const a = createAdapters();
  await a.kvStore.put("kv-stale", raw, { metadata: { contentType: "application/json" } });
  return a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/stale-check"),
    kvKey: "kv-stale",
    freshness: "open",
    fallbackResponse: () => new Response("fallback", { status: 503 }),
    fetch: async () => ({ ok: false, fallback: true }),
  });
}

test("last-good JSON fallback injects stale: true structurally while preserving exact integer tokens", async () => {
  const exact = await readLastGoodFallback('{"value":9007199254740993,"nested":{"count":42}}');
  assert.equal(exact.ok, true);
  assert.equal(exact.lastGood, true);
  assert.equal(exact.body, '{"stale":true,"value":9007199254740993,"nested":{"count":42}}');

  const empty = await readLastGoodFallback("{}");
  assert.equal(empty.ok, true);
  assert.equal(empty.body, '{"stale":true}');

  const replaceStale = await readLastGoodFallback('{"stale":false,"ok":1}');
  assert.equal(replaceStale.ok, true);
  assert.equal(replaceStale.body, '{"stale":true,"ok":1}');

  const arrayBody = await readLastGoodFallback('[{"id":"on_time"}]');
  assert.equal(arrayBody.ok, true);
  assert.equal(arrayBody.body, '[{"id":"on_time"}]');

  const malformed = await readLastGoodFallback("not-json");
  assert.equal(malformed.ok, false);
  assert.equal(malformed.response.status, 503);
});

test("last-good JSON fallback works cleanly when JSON.rawJSON is absent in older runtimes", async () => {
  const original: unknown = Reflect.get(JSON, "rawJSON");
  Object.defineProperty(JSON, "rawJSON", { configurable: true, writable: true, value: undefined });
  try {
    const first = await readLastGoodFallback('{"value":42,"state":"measured"}');
    assert.equal(first.ok, true);
    assert.equal(first.body, '{"stale":true,"value":42,"state":"measured"}');

    const second = await readLastGoodFallback('{"stale":false,"ok":1}');
    assert.equal(second.ok, true);
    assert.equal(second.body, '{"stale":true,"ok":1}');

    const third = await readLastGoodFallback('[{"id":"on_time"}]');
    assert.equal(third.ok, true);
    assert.equal(third.body, '[{"id":"on_time"}]');
  } finally {
    Object.defineProperty(JSON, "rawJSON", { configurable: true, writable: true, value: original });
  }
});

test("versioned cache serves Edge, R2 with Edge backfill, skips KV on R2 miss, and uses settled KV on R2 error", async () => {
  const a = createAdapters();
  const edgeKey = new Request("https://data.yesid.dev/__cache/v2/answer-1");
  const kvKey = "kv-1";
  const r2Key = "settled/v1/kv-1";
  let originCalls = 0;

  const spec: ReadVersionedOptions = {
    edgeKey,
    kvKey,
    r2Key,
    freshness: "settled",
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => {
      originCalls += 1;
      return {
        ok: true,
        body: '{"value":1}',
        contentType: "application/json",
        cacheable: true,
        settled: true,
        timing: "upstream;dur=5.00",
      };
    },
  };

  // Cold miss hits origin, schedules Edge + R2 writes (not KV since R2 succeeds).
  const first = await a.cache.readVersioned(spec);
  assert.equal(first.ok, true);
  assert.equal(first.source, "engine");
  assert.equal(first.cached, false);
  assert.equal(first.timing, "upstream;dur=5.00, store;desc=r2");
  await a.flush();
  assert.equal(originCalls, 1);
  assert.equal(a.admitCalls, 1);
  assert.equal(a.kvGetCalls, 0);
  assert.equal(a.edgeEntries.get(edgeKey.url)?.ttl, CLOSED_TTL);
  assert.equal(a.r2Entries.size, 1);
  assert.equal(a.kvEntries.size, 0);

  // Edge hit skips R2, KV, admit, and origin.
  const fromEdge = await a.cache.readVersioned(spec);
  assert.equal(fromEdge.ok, true);
  assert.equal(fromEdge.source, "edge");
  assert.equal(fromEdge.cached, true);
  assert.equal(await new Response(fromEdge.body).text(), '{"value":1}');
  assert.equal(originCalls, 1);
  assert.equal(a.admitCalls, 1);
  assert.equal(a.kvGetCalls, 0);

  // Evict Edge -> R2 hit backfills Edge Cache without admission or origin.
  a.edgeEntries.clear();
  const fromR2 = await a.cache.readVersioned(spec);
  assert.equal(fromR2.ok, true);
  assert.equal(fromR2.source, "r2");
  assert.equal(fromR2.cached, true);
  assert.equal(await new Response(fromR2.body).text(), '{"value":1}');
  await a.flush();
  assert.equal(a.edgeEntries.has(edgeKey.url), true);
  assert.equal(originCalls, 1);
  assert.equal(a.admitCalls, 1);
  assert.equal(a.kvGetCalls, 0);

  // Evict Edge and fail R2 read, seed settled KV -> KV hit backfills Edge Cache.
  a.edgeEntries.clear();
  a.r2Entries.clear();
  const originalR2Get = a.r2Store.get;
  a.r2Store.get = async () => {
    throw new Error("r2 down");
  };
  a.kvEntries.set(kvKey, {
    value: '{"value":2}',
    metadata: { contentType: "application/json", settled: true },
  });
  const fromKv = await a.cache.readVersioned(spec);
  assert.equal(fromKv.ok, true);
  assert.equal(fromKv.source, "kv");
  assert.equal(fromKv.cached, true);
  assert.equal(fromKv.body, '{"value":2}');
  await a.flush();
  assert.equal(a.edgeEntries.has(edgeKey.url), true);
  assert.equal(originCalls, 1);
  assert.equal(a.admitCalls, 1);
  assert.equal(a.kvGetCalls, 1);

  // With R2 disabled (r2Key: null), settled KV is also served directly.
  a.r2Store.get = originalR2Get;
  a.edgeEntries.clear();
  const fromDisabledR2 = await a.cache.readVersioned({ ...spec, r2Key: null });
  assert.equal(fromDisabledR2.ok, true);
  assert.equal(fromDisabledR2.source, "kv");
  assert.equal(fromDisabledR2.body, '{"value":2}');
  assert.equal(originCalls, 1);
  assert.equal(a.admitCalls, 1);
});

test("versioned cache writes R2 non-blockingly via waitUntil and falls back to KV if R2 put fails", async () => {
  const a = createAdapters();
  let releaseR2: (() => void) | undefined;
  a.r2Store.put = () => new Promise((_, reject) => {
    releaseR2 = () => reject(new Error("r2 unavailable"));
  });

  const edgeKey = new Request("https://data.yesid.dev/__cache/v2/nonblocking");
  const result = await a.cache.readVersioned({
    edgeKey,
    kvKey: "nb-key",
    r2Key: "settled/v1/nb-key",
    freshness: "settled",
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"ok":true}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "upstream;dur=2.00",
    }),
  });

  // Response returned before R2 put settled.
  assert.equal(result.ok, true);
  assert.equal(result.timing, "upstream;dur=2.00, store;desc=r2");
  assert.equal(a.kvEntries.size, 0);

  // When R2 put rejects in waitUntil, KV fallback stores the settled copy.
  assert.ok(releaseR2);
  releaseR2();
  await a.flush();
  assert.equal(a.kvEntries.get("nb-key")?.value, '{"ok":true}');
  assert.equal(a.kvEntries.get("nb-key")?.metadata?.settled, true);
});

test("versioned cache awaits R2 write and reports duration when the answer is persisted awaited", async () => {
  const a = createAdapters();
  const result = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/warm"),
    kvKey: "warm-key",
    r2Key: "settled/v1/warm-key",
    freshness: "settled",
    persist: "awaited",
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"warm":true}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "upstream;dur=3.00",
    }),
  });
  assert.equal(result.ok, true);
  assert.match(result.timing ?? "", /^upstream;dur=3\.00, store;desc=r2;dur=[\d.]+$/);
  assert.equal(a.r2Entries.has("settled/v1/warm-key"), true);
});

test("versioned cache falls back to last-good with structured JSON stale: true and passes direct errors through", async () => {
  const a = createAdapters();
  const kvKey = "lg-key";
  a.kvEntries.set(kvKey, {
    value: '{"value":9007199254740993}',
    metadata: { contentType: "application/json", settled: false },
  });

  // Recoverable failure serves last-good with structured stale: true.
  const fallback = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/lg"),
    kvKey,
    freshness: "open",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: false, fallback: true }),
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.lastGood, true);
  assert.equal(fallback.source, "kv");
  assert.equal(fallback.body, '{"stale":true,"value":9007199254740993}');

  // Direct error (such as 503 busy with Retry-After) bypasses last-good.
  const busy = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/lg"),
    kvKey,
    freshness: "open",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: false, response: new Response("busy", { status: 503, headers: { "retry-after": "3" } }) }),
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.response.status, 503);
  assert.equal(busy.response.headers.get("retry-after"), "3");

  // CSV last-good is returned verbatim without JSON parsing.
  a.kvEntries.set("csv-key", {
    value: "col\n1\n",
    metadata: { contentType: "text/csv; charset=utf-8", settled: false },
  });
  const csv = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/csv"),
    kvKey: "csv-key",
    freshness: "open",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: false, fallback: true }),
  });
  assert.equal(csv.ok, true);
  assert.equal(csv.lastGood, true);
  assert.equal(csv.body, "col\n1\n");
});

test("versioned cache ignores expired R2 objects and cancels their body stream", async () => {
  const a = createAdapters();
  let cancelled = false;
  a.r2Store.get = async (): Promise<R2ObjectBodyLike> => ({
    httpMetadata: { contentType: "application/json" },
    uploaded: new Date(a.now() - (SHARED_ANSWER_TTL + 60) * 1000),
    body: {
      async cancel() {
        cancelled = true;
      },
    } as unknown as ReadableStream<Uint8Array>,
    json: async <T = unknown>() => ({}) as T,
  });

  const result = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/expired"),
    kvKey: "exp-key",
    r2Key: "settled/v1/exp-key",
    freshness: "settled",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"fresh":true}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "upstream;dur=1.00",
    }),
  });
  assert.equal(cancelled, true);
  assert.equal(result.ok, true);
  assert.equal(result.source, "engine");
  assert.equal(result.body, '{"fresh":true}');
});

test("swr mode deduplicates background refreshes, tracks failures as last-good, and honors tags", async () => {
  const a = createAdapters();
  const edgeKey = new Request("https://data.yesid.dev/__cache/v2/index/demo");
  const kvKey = "index-demo";
  let version = 1;
  let shouldFail = false;
  let fetchCalls = 0;
  let releaseRefresh: Promise<void> | null = null;

  const spec = (tag: string, overrides: Partial<ReadSwrOptions> = {}): ReadSwrOptions & { textBody: true } => ({
    edgeKey,
    kvKey,
    freshness: { class: "index", freshMs: 60_000, tag },
    fetch: async () => {
      fetchCalls += 1;
      if (releaseRefresh) await releaseRefresh;
      if (shouldFail) {
        return { ok: false, response: new Response("down", { status: 503 }), failed: true };
      }
      return {
        ok: true,
        body: JSON.stringify({ version }),
        contentType: "application/json",
        cacheable: true,
        timing: "upstream;dur=1.00",
      };
    },
    ...overrides,
    textBody: true,
  });

  // Initial miss populates Edge and KV.
  const first = await a.cache.readSwr(spec("v1"));
  assert.equal(first.ok, true);
  assert.equal(first.stale, false);
  assert.equal(first.lastGood, false);
  assert.equal(first.body, '{"version":1}');
  await a.flush();
  assert.ok(Number(a.edgeEntries.get(edgeKey.url)?.response.headers.get(FRESH_UNTIL_HEADER)) > a.now());

  // Age past freshMs: two concurrent stale reads trigger only one background refresh.
  a.tick(61_000);
  shouldFail = true;
  let unblock: (() => void) | undefined;
  releaseRefresh = new Promise<void>((resolve) => {
    unblock = resolve;
  });

  const stale1 = await a.cache.readSwr(spec("v1"));
  const stale2 = await a.cache.readSwr(spec("v1"));
  assert.equal(stale1.ok, true);
  assert.equal(stale2.ok, true);
  assert.equal(stale1.stale, true);
  assert.equal(stale1.lastGood, false);
  assert.equal(stale2.stale, true);
  assert.equal(stale2.lastGood, false);
  assert.equal(fetchCalls, 2);

  assert.ok(unblock);
  unblock();
  releaseRefresh = null;
  await a.flush();

  // After the background refresh fails, the next read reports lastGood: true.
  const afterFailure = await a.cache.readSwr(spec("v1"));
  assert.equal(afterFailure.ok, true);
  assert.equal(afterFailure.stale, true);
  assert.equal(afterFailure.lastGood, true);
  await a.flush();

  // Admission denial during background refresh does not poison a fresh generation.
  a.tick((OPEN_TTL + 1) * 1000);
  a.setAdmitResult(new Response("busy", { status: 503 }));
  const deniedRefresh = await a.cache.readSwr(spec("v1"));
  assert.equal(deniedRefresh.ok, true);
  assert.equal(deniedRefresh.lastGood, false);
  await a.flush();
  a.setAdmitResult(null);

  // Recovery updates Edge and KV, then tag mismatch triggers SWR even while freshMs has not elapsed.
  shouldFail = false;
  version = 2;
  await a.cache.readSwr(spec("v1"));
  await a.flush();
  const freshV2 = await a.cache.readSwr(spec("v1"));
  assert.equal(freshV2.ok, true);
  assert.equal(freshV2.stale, false);
  assert.equal(freshV2.lastGood, false);
  assert.equal(freshV2.body, '{"version":2}');

  version = 3;
  const tagMismatch = await a.cache.readSwr(spec("v2"));
  assert.equal(tagMismatch.ok, true);
  assert.equal(tagMismatch.stale, true);
  assert.equal(tagMismatch.body, '{"version":2}');
  await a.flush();
  const refreshedV3 = await a.cache.readSwr(spec("v2"));
  assert.equal(refreshedV3.ok, true);
  assert.equal(refreshedV3.stale, false);
  assert.equal(refreshedV3.body, '{"version":3}');

  // forceRefresh bypasses cached copies immediately.
  version = 4;
  const forced = await a.cache.readSwr(spec("v2", { forceRefresh: true }));
  assert.equal(forced.ok, true);
  assert.equal(forced.source, "engine");
  assert.equal(forced.body, '{"version":4}');
  await a.flush();
});

test("readCachedSwr returns fresh and stale snapshots from Edge or KV without calling origin", async () => {
  const a = createAdapters();
  const edgeKey = new Request("https://data.yesid.dev/__cache/v2/index/cache-only");
  const kvKey = "cache-only-kv";

  assert.equal(await a.cache.readCachedSwr({ edgeKey, kvKey }), null);

  await a.cache.readSwr({
    edgeKey,
    kvKey,
    freshness: { class: "index", freshMs: 30_000, tag: "cut-1" },
    fetch: async () => ({ ok: true, body: '{"vehicles":["101"]}', contentType: "application/json", cacheable: true }),
  });
  await a.flush();

  const fromEdge = await a.cache.readCachedSwr({ edgeKey, kvKey });
  assert.deepEqual(fromEdge, { raw: '{"vehicles":["101"]}', stale: false, source: "edge" });

  a.tick(31_000);
  const staleEdge = await a.cache.readCachedSwr({ edgeKey, kvKey });
  assert.deepEqual(staleEdge, { raw: '{"vehicles":["101"]}', stale: true, source: "edge" });

  a.edgeEntries.clear();
  const staleKv = await a.cache.readCachedSwr({ edgeKey, kvKey });
  assert.deepEqual(staleKv, { raw: '{"vehicles":["101"]}', stale: true, source: "kv" });
  assert.equal(a.admitCalls, 1);
});

test("parseEngineDurationMs prefers engine duration and falls back to upstream duration", () => {
  assert.equal(parseEngineDurationMs("upstream;dur=420.5, queue;dur=100, engine;dur=12.25"), 12.25);
  assert.equal(parseEngineDurationMs("upstream;dur=310.00"), 310);
  assert.equal(parseEngineDurationMs("queue;dur=50.00"), null);
  assert.equal(parseEngineDurationMs(undefined), null);
});

function holdsLiveHandle(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Promise || value instanceof Response || value instanceof ReadableStream) return true;
  const children = value instanceof Map ? [...value.keys(), ...value.values()] : value instanceof Set ? [...value] : Object.values(value);
  return children.some((child) => holdsLiveHandle(child, seen));
}

test("concurrent misses never share an Engine call, a promise or a Response body across requests", async () => {
  const a = createAdapters();
  const refreshState = createRefreshState();
  let fetchCalls = 0;
  const gate = Promise.withResolvers<void>();
  // One answer cache per request over shared isolate state, as questions.ts builds them.
  const requestCache = () => createAnswerCache({
    edgeCache: a.edgeCache,
    kvStore: a.kvStore,
    r2Store: a.r2Store,
    waitUntil: (promise) => {
      a.tasks.push(promise);
    },
    now: a.now,
    refreshState,
  });

  const spec: ReadVersionedOptions = {
    freshness: "settled",
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/own-flight"),
    kvKey: "own-flight",
    r2Key: "settled/v1/own-flight",
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => {
      fetchCalls += 1;
      await gate.promise;
      // Isolate memory holds no live handle while an Engine call is pending.
      assert.equal(holdsLiveHandle(refreshState), false);
      return {
        ok: true,
        body: '{"own":true}',
        contentType: "application/json",
        cacheable: true,
        settled: true,
        timing: "upstream;dur=400.00, engine;dur=350.00",
      };
    },
  };
  const pending = [requestCache().readVersioned(spec), requestCache().readVersioned(spec), requestCache().readVersioned(spec)];
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(fetchCalls, 3);
  assert.equal(holdsLiveHandle(refreshState), false);
  gate.resolve();
  const results = await Promise.all(pending);
  await a.flush();
  for (const result of results) {
    assert.equal(result.ok, true);
    assert.equal(result.body, '{"own":true}');
  }
  assert.equal(holdsLiveHandle(refreshState), false);
  assert.equal(a.r2Entries.has("settled/v1/own-flight"), true);

  // Once one request kept it, the next request reads the kept copy instead of asking again.
  const later = await requestCache().readVersioned(spec);
  assert.equal(later.ok, true);
  assert.equal(later.source, "edge");
  assert.equal(fetchCalls, 3);

  // Each request gets the error Response its own Engine call made, so reading one leaves the other unread.
  const errSpec: ReadVersionedOptions = {
    freshness: "open",
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/own-error"),
    kvKey: "own-error",
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => ({ ok: false, response: new Response("busy", { status: 503, headers: { "retry-after": "5" } }) }),
  };
  const [e1, e2] = await Promise.all([requestCache().readVersioned(errSpec), requestCache().readVersioned(errSpec)]);
  assert.equal(e1.ok, false);
  assert.equal(e2.ok, false);
  assert.notEqual(e1.response, e2.response);
  assert.equal(await e1.response.text(), "busy");
  assert.equal(e2.response.bodyUsed, false);
  assert.equal(await e2.response.text(), "busy");
  assert.equal(e2.response.headers.get("retry-after"), "5");
});

test("a visitor who leaves gets the fallback while its own Engine call still keeps the answer", async () => {
  const a = createAdapters();
  const gate = Promise.withResolvers<void>();
  const leave = new AbortController();
  let fetchCalls = 0;
  const left = a.cache.readVersioned({
    freshness: "settled",
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/visitor-left"),
    kvKey: "visitor-left",
    r2Key: "settled/v1/visitor-left",
    signal: leave.signal,
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => {
      fetchCalls += 1;
      await gate.promise;
      return {
        ok: true,
        body: '{"kept":true}',
        contentType: "application/json",
        cacheable: true,
        settled: true,
        timing: "upstream;dur=400.00, engine;dur=350.00",
      };
    },
  });
  leave.abort();
  const result = await left;
  assert.equal(result.ok, false);
  assert.equal(result.response.status, 503);
  gate.resolve();
  await a.flush();
  assert.equal(fetchCalls, 1);
  assert.equal(a.r2Entries.has("settled/v1/visitor-left"), true);
  assert.equal(a.edgeEntries.has("https://data.yesid.dev/__cache/v2/visitor-left"), true);
});

test("freshness classes keep the lifetimes the call sites used to wire by hand", () => {
  assert.deepEqual(
    { settled: VERSIONED_POLICIES.settled.settledEdgeTtl, open: VERSIONED_POLICIES.open.settledEdgeTtl },
    { settled: CLOSED_TTL, open: OPEN_TTL },
  );
  assert.equal(VERSIONED_POLICIES.settled.openEdgeTtl, OPEN_TTL);
  assert.equal(VERSIONED_POLICIES.settled.shared, true);
  assert.equal(VERSIONED_POLICIES.open.shared, false);
  assert.equal(VERSIONED_POLICIES.settled.sharedTtl, SHARED_ANSWER_TTL);
  for (const policy of [...Object.values(VERSIONED_POLICIES), ...Object.values(SWR_POLICIES)]) {
    assert.equal(policy.kvTtl, LAST_GOOD_TTL);
  }
  assert.equal(SWR_POLICIES.catalogue.freshMs, OPEN_TTL * 1000);
  assert.equal(SWR_POLICIES.catalogue.edgeTtl, SHARED_ANSWER_TTL);
  assert.equal(SWR_POLICIES.catalogue.backfillEdgeOnStale, false);
  assert.equal(SWR_POLICIES.index.freshMs, null);
  assert.equal(SWR_POLICIES.index.edgeTtl, SHARED_ANSWER_TTL);
  assert.equal(SWR_POLICIES.index.backfillEdgeOnStale, true);
});

test("readVersioned gates R2 and KV writes by engine duration and write-rate cap while keeping Edge Cache and warm bypass", async () => {
  const a = createAdapters();
  const refreshState = createRefreshState();
  const cache = createAnswerCache({
    edgeCache: a.edgeCache,
    kvStore: a.kvStore,
    r2Store: a.r2Store,
    waitUntil: (promise) => {
      a.tasks.push(promise);
    },
    now: a.now,
    refreshState,
    minSharedWriteEngineMs: 250,
    maxSharedWritesPerWindow: 2,
    sharedWriteWindowMs: 60_000,
  });

  // 1. Fast settled query (<250ms): written to Edge Cache only; 0 R2 puts, 0 KV puts.
  const fastEdge = new Request("https://data.yesid.dev/__cache/v2/fast-settled");
  const fastRes = await cache.readVersioned({
    edgeKey: fastEdge,
    kvKey: "fast-settled",
    r2Key: "settled/v1/fast-settled",
    freshness: "settled",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"fast":true}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "upstream;dur=40.00, engine;dur=20.00",
    }),
  });
  await a.flush();
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.timing, "upstream;dur=40.00, engine;dur=20.00");
  assert.equal(a.edgeEntries.has(fastEdge.url), true);
  assert.equal(a.r2Entries.size, 0);
  assert.equal(a.kvEntries.size, 0);

  // 2. Fast open-period query (<250ms): Edge Cache only; 0 KV puts.
  const fastOpen = new Request("https://data.yesid.dev/__cache/v2/fast-open");
  await cache.readVersioned({
    edgeKey: fastOpen,
    kvKey: "fast-open",
    freshness: "open",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"open":true}',
      contentType: "application/json",
      cacheable: true,
      settled: false,
      timing: "upstream;dur=35.00, engine;dur=15.00",
    }),
  });
  await a.flush();
  assert.equal(a.edgeEntries.has(fastOpen.url), true);
  assert.equal(a.kvEntries.size, 0);

  // 3. Slow queries (>=250ms): persist up to the per-window budget (2), then cap to Edge-only.
  for (let i = 1; i <= 3; i++) {
    const key = new Request(`https://data.yesid.dev/__cache/v2/slow-${i}`);
    await cache.readVersioned({
      edgeKey: key,
      kvKey: `slow-${i}`,
      r2Key: `settled/v1/slow-${i}`,
      freshness: "settled",
      fallbackResponse: () => new Response("down", { status: 503 }),
      fetch: async () => ({
        ok: true,
        body: JSON.stringify({ i }),
        contentType: "application/json",
        cacheable: true,
        settled: true,
        timing: "upstream;dur=320.00, engine;dur=300.00",
      }),
    });
    await a.flush();
    assert.equal(a.edgeEntries.has(key.url), true);
  }
  assert.equal(a.r2Entries.size, 2);
  assert.equal(a.r2Entries.has("settled/v1/slow-3"), false);

  // 4. Awaited persistence (warm): bypasses BOTH engine duration threshold and exhausted rate budget.
  const warmKey = new Request("https://data.yesid.dev/__cache/v2/warm-bypass");
  await cache.readVersioned({
    edgeKey: warmKey,
    kvKey: "warm-bypass",
    r2Key: "settled/v1/warm-bypass",
    freshness: "settled",
    persist: "awaited",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"warm":true}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "upstream;dur=5.00, engine;dur=2.00",
    }),
  });
  await a.flush();
  assert.equal(a.r2Entries.has("settled/v1/warm-bypass"), true);

  // 5. After window expires, budget resets and slow KV/R2 writes succeed again.
  a.tick(61_000);
  const afterWindow = new Request("https://data.yesid.dev/__cache/v2/slow-open-after");
  await cache.readVersioned({
    edgeKey: afterWindow,
    kvKey: "slow-open-after",
    freshness: "open",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"slowOpen":true}',
      contentType: "application/json",
      cacheable: true,
      settled: false,
      timing: "upstream;dur=500.00, engine;dur=400.00",
    }),
  });
  await a.flush();
  assert.equal(a.kvEntries.has("slow-open-after"), true);
});

function countKv(a: ReturnType<typeof createAdapters>) {
  const counts = { reads: 0, writes: 0 };
  const { getWithMetadata, put } = a.kvStore;
  a.kvStore.getWithMetadata = (async (key: string, type?: "stream") => {
    counts.reads += 1;
    return type === "stream" ? getWithMetadata(key, type) : getWithMetadata(key);
  }) as KvStore["getWithMetadata"];
  a.kvStore.put = async (key, value, options) => {
    counts.writes += 1;
    return put(key, value, options);
  };
  return counts;
}

/** A fresh isolate: its own RefreshState over the same Edge, KV and R2. */
function isolateOf(a: ReturnType<typeof createAdapters>, refreshState = createRefreshState()) {
  return {
    refreshState,
    cache: createAnswerCache({
      edgeCache: a.edgeCache,
      kvStore: a.kvStore,
      r2Store: a.r2Store,
      waitUntil: (promise) => {
        a.tasks.push(promise);
      },
      now: a.now,
      refreshState,
    }),
  };
}

let openReads = 0;
function readOpen(
  cache: ReturnType<typeof createAdapters>["cache"],
  body: string,
  overrides: Partial<ReadVersionedOptions> = {},
  contentType = "application/json",
) {
  openReads += 1;
  return cache.readVersioned({
    edgeKey: new Request(`https://data.yesid.dev/__cache/v2/open-${openReads}`),
    kvKey: "open-kv",
    freshness: "open",
    persist: "always",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: true, body, contentType, cacheable: true, settled: false, timing: "engine;dur=900" }),
    ...overrides,
  });
}

test("KV last-good and settled R2 answers each live 7 days", () => {
  assert.equal(LAST_GOOD_TTL, 7 * 24 * 60 * 60);
  assert.equal(SHARED_ANSWER_TTL, 7 * 24 * 60 * 60);
});

test("persist none keeps slow settled answers in free Edge Cache only with zero R2 or KV writes", async () => {
  const a = createAdapters();
  const kv = countKv(a);
  const res = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/crawler-only"),
    kvKey: "crawler-only-kv",
    r2Key: "settled/v1/crawler-only",
    freshness: "settled",
    persist: "none",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"v":1}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "engine;dur=900",
    }),
  });
  await a.flush();
  assert.equal(res.ok, true);
  assert.equal(a.edgeEntries.size, 1);
  assert.equal(a.r2Entries.size, 0);
  assert.equal(kv.writes, 0);
});

test("admitBeforeShared rejects denied callers before touching R2", async () => {
  let r2Gets = 0;
  const a = createAdapters();
  a.setAdmitResult(new Response("busy", { status: 503, headers: { "retry-after": "60" } }));
  const baseGet = a.r2Store.get.bind(a.r2Store);
  a.r2Store.get = async (key) => {
    r2Gets += 1;
    return baseGet(key);
  };
  const denied = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/denied-crawler"),
    kvKey: "denied-crawler-kv",
    r2Key: "settled/v1/denied-crawler",
    freshness: "settled",
    admitBeforeShared: true,
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => {
      throw new Error("should not reach engine");
    },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.response.status, 503);
  assert.equal(r2Gets, 0);
});

test("an unchanged open answer is written to KV once per isolate and then costs no KV read or write", async () => {
  const a = createAdapters();
  const kv = countKv(a);

  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 1 });
  assert.equal(a.kvEntries.get("open-kv")?.expirationTtl, LAST_GOOD_TTL);
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.writtenAt, a.now());

  a.edgeEntries.clear();
  a.tick(31_000);
  await readOpen(a.cache, '{"v":1}');
  await readOpen(a.cache, '{"v":1}', { kvKey: "open-kv" });
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 1 });
});

test("an unchanged answer in a fresh isolate costs one KV read and no write, then nothing", async () => {
  const a = createAdapters();
  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  const kv = countKv(a);
  const writtenAt = a.kvEntries.get("open-kv")?.metadata?.writtenAt;

  const other = isolateOf(a);
  a.tick(31_000);
  await readOpen(other.cache, '{"v":1}');
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 0 });
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.writtenAt, writtenAt);
  assert.equal(other.refreshState.kvWrites.get("open-kv")?.writtenAt, writtenAt);

  await readOpen(other.cache, '{"v":1}');
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 0 });
});

test("a changed answer, content type or settled flag is written and refreshes the memo", async () => {
  const a = createAdapters();
  const kv = countKv(a);
  await readOpen(a.cache, '{"v":1}');
  await a.flush();

  a.tick(1_000);
  await readOpen(a.cache, '{"v":2}');
  await a.flush();
  assert.equal(kv.writes, 2);
  assert.equal(a.kvEntries.get("open-kv")?.value, '{"v":2}');
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.writtenAt, a.now());

  // The memo now holds v2, so v2 again is skipped and v1 is written again.
  await readOpen(a.cache, '{"v":2}');
  await a.flush();
  assert.equal(kv.writes, 2);
  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.equal(kv.writes, 3);

  // Same bytes under another content type are a different answer, in this isolate and in a fresh one.
  await readOpen(a.cache, '{"v":1}', {}, "text/csv");
  await a.flush();
  assert.equal(kv.writes, 4);
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.contentType, "text/csv");
  await readOpen(isolateOf(a).cache, '{"v":1}');
  await a.flush();
  assert.equal(kv.writes, 5);
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.contentType, "application/json");
});

test("an unchanged answer is rewritten once half its KV life has passed so last-good never lapses", async () => {
  const a = createAdapters();
  const kv = countKv(a);
  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  const first = a.now();

  a.tick((LAST_GOOD_TTL * 1000) / 2 - 1_000);
  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.equal(kv.writes, 1);

  a.tick(2_000);
  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.equal(kv.writes, 2);
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.writtenAt, first + (LAST_GOOD_TTL * 1000) / 2 + 1_000);

  // A fresh isolate judges by the age stored in KV, not by its own empty memo.
  a.tick((LAST_GOOD_TTL * 1000) / 2 + 1_000);
  await readOpen(isolateOf(a).cache, '{"v":1}');
  await a.flush();
  assert.equal(kv.writes, 3);
});

test("a legacy KV entry without writtenAt is rewritten once, and an unreadable KV never blocks the write", async () => {
  const a = createAdapters();
  await a.kvStore.put("open-kv", '{"v":1}', { metadata: { contentType: "application/json", settled: false } });
  const kv = countKv(a);

  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 1 });
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.writtenAt, a.now());

  await readOpen(isolateOf(a).cache, '{"v":1}');
  await a.flush();
  assert.deepEqual(kv, { reads: 2, writes: 1 });

  const b = createAdapters();
  const broken = countKv(b);
  b.kvStore.getWithMetadata = (async () => {
    broken.reads += 1;
    throw new Error("kv down");
  }) as KvStore["getWithMetadata"];
  const result = await readOpen(b.cache, '{"v":1}');
  await b.flush();
  assert.equal(result.ok, true);
  assert.equal(result.body, '{"v":1}');
  assert.equal(broken.writes, 1);
  assert.equal(b.kvEntries.get("open-kv")?.value, '{"v":1}');
});

test("a failed KV put is not remembered, so the next unchanged answer tries again", async () => {
  const a = createAdapters();
  const realPut = a.kvStore.put;
  let failing = true;
  let attempts = 0;
  a.kvStore.put = async (key, value, options) => {
    attempts += 1;
    if (failing) throw new Error("kv write limit");
    return realPut(key, value, options);
  };

  const result = await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.equal(result.ok, true);
  assert.equal(attempts, 1);
  assert.equal(a.kvEntries.has("open-kv"), false);

  failing = false;
  await readOpen(a.cache, '{"v":1}');
  await a.flush();
  assert.equal(attempts, 2);
  assert.equal(a.kvEntries.get("open-kv")?.value, '{"v":1}');
});

test("the KV write memo stays small and keeps the most recent keys", async () => {
  const a = createAdapters();
  const state = createRefreshState();
  const isolate = isolateOf(a, state);
  for (let i = 0; i < 600; i += 1) {
    await readOpen(isolate.cache, `{"v":${i}}`, { kvKey: `many-${i}` });
  }
  await a.flush();
  assert.equal(state.kvWrites.size, 512);
  assert.equal(state.kvWrites.has("many-0"), false);
  assert.equal(state.kvWrites.has("many-599"), true);
});

test("last-good fallback still marks a deduplicated answer stale byte for byte", async () => {
  const a = createAdapters();
  const body = '{"value":9007199254740993,"nested":{"count":42}}';
  await readOpen(a.cache, body);
  await readOpen(isolateOf(a).cache, body);
  await a.flush();

  const fallback = await isolateOf(a).cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/open-fallback"),
    kvKey: "open-kv",
    freshness: "open",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: false, fallback: true }),
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.lastGood, true);
  assert.equal(fallback.body, '{"stale":true,"value":9007199254740993,"nested":{"count":42}}');
});

test("settled R2 answers serve within their 7-day life and expire afterward", async () => {
  const a = createAdapters();
  const r2Key = "settled/v1/ttl-split";
  const spec = (body: string): ReadVersionedOptions => ({
    edgeKey: new Request(`https://data.yesid.dev/__cache/v2/ttl-split-${body.length}`),
    kvKey: "ttl-split-kv",
    r2Key,
    freshness: "settled",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body,
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "engine;dur=900",
    }),
  });
  const kv = countKv(a);

  const first = await a.cache.readVersioned(spec('{"v":1}'));
  await a.flush();
  assert.ok(first.ok);
  assert.equal(first.source, "engine");
  assert.equal(a.r2Entries.has(r2Key), true);
  assert.equal(kv.writes, 0);

  // Inside R2's 7-day life: served from R2 on a cold edge.
  a.tick((SHARED_ANSWER_TTL - 60) * 1000);
  const hit = await a.cache.readVersioned(spec('{"v":12}'));
  assert.ok(hit.ok);
  assert.equal(hit.source, "r2");
  assert.equal(await new Response(hit.body).text(), '{"v":1}');
  await a.flush();

  // Past the R2 life it is a miss and the Engine answers again.
  a.tick(120 * 1000);
  const expired = await a.cache.readVersioned(spec('{"v":123}'));
  assert.ok(expired.ok);
  assert.equal(expired.source, "engine");
  assert.equal(kv.writes, 0);
});

test("a settled answer whose R2 put fails falls back to one deduplicated KV write", async () => {
  const a = createAdapters();
  a.r2Store.put = async () => {
    throw new Error("r2 down");
  };
  const kv = countKv(a);
  const settled = (cache: typeof a.cache) => cache.readVersioned({
    edgeKey: new Request(`https://data.yesid.dev/__cache/v2/settled-fallback-${kv.reads}`),
    kvKey: "settled-kv",
    r2Key: "settled/v1/settled-kv",
    freshness: "settled",
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({
      ok: true,
      body: '{"v":1}',
      contentType: "application/json",
      cacheable: true,
      settled: true,
      timing: "engine;dur=900",
    }),
  });

  await settled(a.cache);
  await a.flush();
  assert.equal(kv.writes, 1);
  assert.equal(a.kvEntries.get("settled-kv")?.metadata?.settled, true);

  await settled(isolateOf(a).cache);
  await a.flush();
  assert.equal(kv.writes, 1);
});

test("swr skips an unchanged KV copy but writes when the tag or body changes", async () => {
  const a = createAdapters();
  const kv = countKv(a);
  let body = '{"version":1}';
  const read = (tag: string, cache = a.cache) => cache.readSwr({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/index/dedup"),
    kvKey: "index-dedup",
    freshness: { class: "index", freshMs: 30_000, tag },
    forceRefresh: true,
    textBody: true,
    fetch: async () => ({ ok: true, body, contentType: "application/json", cacheable: true }),
  });

  await read("t1");
  await a.flush();
  assert.equal(kv.writes, 1);
  assert.equal(a.kvEntries.get("index-dedup")?.expirationTtl, LAST_GOOD_TTL);

  a.tick(31_000);
  await read("t1");
  await read("t1", isolateOf(a).cache);
  await a.flush();
  assert.equal(kv.writes, 1);
  // The edge copy still carries the new freshness; KV's older freshUntil can only read as staler.
  assert.ok(Number(a.edgeEntries.get("https://data.yesid.dev/__cache/v2/index/dedup")?.response.headers.get(FRESH_UNTIL_HEADER)) > a.now());

  await read("t2");
  await a.flush();
  assert.equal(kv.writes, 2);
  assert.equal(a.kvEntries.get("index-dedup")?.metadata?.tag, "t2");

  body = '{"version":2}';
  await read("t2");
  await a.flush();
  assert.equal(kv.writes, 3);
  assert.equal(a.kvEntries.get("index-dedup")?.value, '{"version":2}');
});

test("a fresh isolate confirms an unchanged multi-megabyte answer by its stored hash without reading the body", async () => {
  const a = createAdapters();
  const big = JSON.stringify({ rows: "x".repeat(3 * 1024 * 1024) });
  await readOpen(a.cache, big);
  await a.flush();
  const first = a.kvEntries.get("open-kv");
  const firstHash = first?.metadata?.sha256;
  assert.match(firstHash ?? "", /^[0-9a-f]{64}$/);

  let pulls = 0;
  let cancels = 0;
  let textReads = 0;
  const original = a.kvStore.getWithMetadata.bind(a.kvStore);
  a.kvStore.getWithMetadata = (async (key: string, type?: "stream") => {
    if (type !== "stream") {
      textReads += 1;
      return original(key);
    }
    const entry = a.kvEntries.get(key);
    if (!entry) return { value: null, metadata: null };
    const value = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new TextEncoder().encode(entry.value));
        controller.close();
      },
      cancel() {
        cancels += 1;
      },
    }, { highWaterMark: 0 });
    return { value, metadata: entry.metadata };
  }) as KvStore["getWithMetadata"];
  const kv = countKv(a);

  a.tick(31_000);
  await readOpen(isolateOf(a).cache, big);
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 0 });
  assert.equal(pulls, 0);
  assert.equal(cancels, 1);
  assert.equal(textReads, 0);
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.writtenAt, first?.metadata?.writtenAt);

  // A changed body under the same key is written with its own hash.
  const changed = JSON.stringify({ rows: "y".repeat(3 * 1024 * 1024) });
  await readOpen(isolateOf(a).cache, changed);
  await a.flush();
  assert.deepEqual(kv, { reads: 2, writes: 1 });
  assert.equal(pulls, 0);
  assert.equal(a.kvEntries.get("open-kv")?.value, changed);
  assert.notEqual(a.kvEntries.get("open-kv")?.metadata?.sha256, firstHash);
});

test("a KV entry written before hashes were kept is compared byte for byte, so the check stays exact", async () => {
  const a = createAdapters();
  a.kvEntries.set("open-kv", {
    value: '{"v":1}',
    expirationTtl: LAST_GOOD_TTL,
    metadata: { contentType: "application/json", settled: false, writtenAt: a.now() },
  });
  const kv = countKv(a);
  a.tick(1_000);

  await readOpen(isolateOf(a).cache, '{"v":1}');
  await a.flush();
  assert.deepEqual(kv, { reads: 1, writes: 0 });
  assert.equal(a.kvEntries.get("open-kv")?.metadata?.sha256, undefined);

  await readOpen(isolateOf(a).cache, '{"v":2}');
  await a.flush();
  assert.deepEqual(kv, { reads: 2, writes: 1 });
  assert.equal(a.kvEntries.get("open-kv")?.value, '{"v":2}');
  assert.match(a.kvEntries.get("open-kv")?.metadata?.sha256 ?? "", /^[0-9a-f]{64}$/);
});

test("readSwr with revalidateWaitMs bounds stale revalidation, finishes in waitUntil, and falls back on failure", async () => {
  const a = createAdapters();
  const edgeKey = new Request("https://data.yesid.dev/__cache/v2/cities-sync");
  const kvKey = "cities-sync-kv";
  let version = 1;
  let fetchCalls = 0;
  let failOrigin = false;
  let pendingFetch: PromiseWithResolvers<void> | null = null;

  const read = (revalidateWaitMs = 700) =>
    a.cache.readSwr({
      edgeKey,
      kvKey,
      freshness: { class: "catalogue" },
      revalidateWaitMs,
      textBody: true,
      fetch: async () => {
        fetchCalls += 1;
        if (pendingFetch) await pendingFetch.promise;
        if (failOrigin) return { ok: false, response: new Response("down", { status: 503 }), failed: true };
        return { ok: true, body: `{"version":${version}}`, contentType: "application/json", cacheable: true };
      },
    });

  const initial = await read();
  assert.equal(initial.ok, true);
  assert.equal(initial.body, '{"version":1}');
  await a.flush();
  assert.equal(fetchCalls, 1);

  // Inside the 30 s freshness window, cached edge copy answers with zero origin calls.
  version = 2;
  a.tick(10_000);
  const freshHit = await read();
  assert.equal(freshHit.ok, true);
  assert.equal(freshHit.source, "edge");
  assert.equal(freshHit.stale, false);
  assert.equal(freshHit.body, '{"version":1}');
  assert.equal(fetchCalls, 1);

  // Past 30 s, fast origin answers within the wait budget and returns version 2 on the first ask.
  a.tick(21_000);
  const edgeRefreshed = await read();
  assert.equal(edgeRefreshed.ok, true);
  assert.equal(edgeRefreshed.source, "engine");
  assert.equal(edgeRefreshed.stale, false);
  assert.equal(edgeRefreshed.body, '{"version":2}');
  assert.equal(fetchCalls, 2);
  await a.flush();

  // Evict edge and age past 30 s: stale KV copy also revalidates within the wait budget.
  a.edgeEntries.clear();
  version = 3;
  a.tick(31_000);
  const kvRefreshed = await read();
  assert.equal(kvRefreshed.ok, true);
  assert.equal(kvRefreshed.source, "engine");
  assert.equal(kvRefreshed.stale, false);
  assert.equal(kvRefreshed.body, '{"version":3}');
  assert.equal(fetchCalls, 3);
  await a.flush();

  // Slow origin exceeds the bounded wait: returns the kept copy once the budget expires and
  // finishes updating edge + KV in waitUntil so the next read gets version 4 immediately.
  version = 4;
  a.tick(31_000);
  pendingFetch = Promise.withResolvers<void>();
  const timedOut = await read(25);
  assert.equal(timedOut.ok, true);
  assert.equal(timedOut.source, "edge");
  assert.equal(timedOut.stale, true);
  assert.equal(timedOut.lastGood, false);
  assert.equal(timedOut.body, '{"version":3}');
  assert.equal(fetchCalls, 4);
  pendingFetch.resolve();
  pendingFetch = null;
  await a.flush();

  const afterBackground = await read(0);
  assert.equal(afterBackground.ok, true);
  assert.equal(afterBackground.source, "edge");
  assert.equal(afterBackground.stale, false);
  assert.equal(afterBackground.body, '{"version":4}');
  assert.equal(fetchCalls, 4);

  // Origin failure on a stale copy falls back immediately with lastGood: true.
  failOrigin = true;
  a.tick(31_000);
  const fallback = await read();
  assert.equal(fallback.ok, true);
  assert.equal(fallback.source, "edge");
  assert.equal(fallback.stale, true);
  assert.equal(fallback.lastGood, true);
  assert.equal(fallback.body, '{"version":4}');
  await a.flush();

  // Admission refusal on a stale copy falls back without poisoning lastGood.
  failOrigin = false;
  a.setAdmitResult(new Response("busy", { status: 503 }));
  const denied = await read();
  assert.equal(denied.ok, true);
  assert.equal(denied.source, "edge");
  assert.equal(denied.stale, true);
  assert.equal(denied.lastGood, false);
  assert.equal(denied.body, '{"version":4}');
});
