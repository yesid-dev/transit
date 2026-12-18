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
    async getWithMetadata(key) {
      kvGetCalls += 1;
      const entry = kvEntries.get(key);
      return entry ? { value: entry.value, metadata: entry.metadata } : { value: null, metadata: null };
    },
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
    reusable: false,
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
    reusable: true,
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
    reusable: true,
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

test("versioned cache awaits R2 write and reports duration when awaitSharedWrite is enabled", async () => {
  const a = createAdapters();
  const result = await a.cache.readVersioned({
    edgeKey: new Request("https://data.yesid.dev/__cache/v2/warm"),
    kvKey: "warm-key",
    r2Key: "settled/v1/warm-key",
    reusable: true,
    awaitSharedWrite: true,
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
    reusable: false,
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
    reusable: false,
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
    reusable: false,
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
    reusable: true,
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
    freshMs: 60_000,
    tag,
    backfillEdgeOnStale: true,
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
    freshMs: 30_000,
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

test("readVersioned coalesces concurrent misses per isolate and avoids duplicate R2/KV puts", async () => {
  const a = createAdapters();
  const refreshState = createRefreshState();
  let r2Puts = 0;
  let fetchCalls = 0;
  const gate = Promise.withResolvers<void>();
  const originalPut = a.r2Store.put;
  a.r2Store.put = async (key, body, opts) => {
    r2Puts += 1;
    return originalPut(key, body, opts);
  };

  const makeCache = () => createAnswerCache({
    edgeCache: a.edgeCache,
    kvStore: a.kvStore,
    r2Store: a.r2Store,
    waitUntil: (promise) => {
      a.tasks.push(promise);
    },
    now: a.now,
    refreshState,
    minSharedWriteEngineMs: 250,
  });

  const edgeKey = new Request("https://data.yesid.dev/__cache/v2/singleflight-1");
  const spec: ReadVersionedOptions = {
    edgeKey,
    kvKey: "sf-1",
    r2Key: "settled/v1/sf-1",
    reusable: true,
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => {
      fetchCalls += 1;
      await gate.promise;
      return {
        ok: true,
        body: '{"coalesced":true}',
        contentType: "application/json",
        cacheable: true,
        settled: true,
        timing: "upstream;dur=400.00, engine;dur=350.00",
      };
    },
  };

  const p1 = makeCache().readVersioned(spec);
  const p2 = makeCache().readVersioned(spec);
  const p3 = makeCache().readVersioned(spec);
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  await a.flush();

  assert.equal(fetchCalls, 1);
  assert.equal(r2Puts, 1);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r1.body, '{"coalesced":true}');
  assert.equal(r2.body, '{"coalesced":true}');
  assert.equal(r3.body, '{"coalesced":true}');
  assert.equal(refreshState.inFlight.size, 0);

  // Error responses are serialized to plain values and materialized fresh per waiter (no cross-request Response.clone).
  const errGate = Promise.withResolvers<void>();
  let errCalls = 0;
  const errKey = new Request("https://data.yesid.dev/__cache/v2/singleflight-err");
  const errSpec: ReadVersionedOptions = {
    edgeKey: errKey,
    kvKey: "sf-err",
    reusable: false,
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => {
      errCalls += 1;
      await errGate.promise;
      const leaderResponse = new Response("busy", { status: 503, headers: { "retry-after": "5" } });
      leaderResponse.clone = () => {
        throw new Error("cross-request Response.clone forbidden");
      };
      return { ok: false, response: leaderResponse };
    },
  };
  const e1 = makeCache().readVersioned(errSpec);
  const e2 = makeCache().readVersioned(errSpec);
  errGate.resolve();
  const [er1, er2] = await Promise.all([e1, e2]);
  assert.equal(errCalls, 1);
  assert.equal(er1.ok, false);
  assert.equal(er2.ok, false);
  assert.notEqual(er1.response, er2.response);
  assert.equal(er1.response.status, 503);
  assert.equal(er2.response.status, 503);
  assert.equal(er1.response.headers.get("retry-after"), "5");
  assert.equal(er2.response.headers.get("retry-after"), "5");
  assert.equal(await er1.response.text(), "busy");
  assert.equal(await er2.response.text(), "busy");
  assert.equal(refreshState.inFlight.size, 0);

  // Leader disconnect does not abort coalesced followers or prevent cache persistence.
  const disconnectGate = Promise.withResolvers<void>();
  let disconnectCalls = 0;
  const disconnectKey = new Request("https://data.yesid.dev/__cache/v2/singleflight-disconnect");
  const leaderAbort = new AbortController();
  const followerAbort = new AbortController();
  const disconnectSpec = (signal: AbortSignal): ReadVersionedOptions => ({
    edgeKey: disconnectKey,
    kvKey: "sf-disconnect",
    r2Key: "settled/v1/sf-disconnect",
    reusable: true,
    signal,
    fallbackResponse: () => new Response("unavailable", { status: 503 }),
    fetch: async () => {
      disconnectCalls += 1;
      await disconnectGate.promise;
      return {
        ok: true,
        body: '{"survived":true}',
        contentType: "application/json",
        cacheable: true,
        settled: true,
        timing: "upstream;dur=400.00, engine;dur=350.00",
      };
    },
  });
  const d1 = makeCache().readVersioned(disconnectSpec(leaderAbort.signal));
  const d2 = makeCache().readVersioned(disconnectSpec(followerAbort.signal));
  leaderAbort.abort();
  const dr1 = await d1;
  assert.equal(dr1.ok, false);
  disconnectGate.resolve();
  const dr2 = await d2;
  await a.flush();
  assert.equal(disconnectCalls, 1);
  assert.equal(dr2.ok, true);
  assert.equal(dr2.body, '{"survived":true}');
  assert.equal(a.r2Entries.has("settled/v1/sf-disconnect"), true);
  assert.equal(refreshState.inFlight.size, 0);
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
    reusable: true,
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
    reusable: false,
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
      reusable: true,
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

  // 4. alwaysPersist (warm): bypasses BOTH engine duration threshold and exhausted rate budget.
  const warmKey = new Request("https://data.yesid.dev/__cache/v2/warm-bypass");
  await cache.readVersioned({
    edgeKey: warmKey,
    kvKey: "warm-bypass",
    r2Key: "settled/v1/warm-bypass",
    reusable: true,
    alwaysPersist: true,
    awaitSharedWrite: true,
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
    reusable: false,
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
  a.kvStore.getWithMetadata = async (key) => {
    counts.reads += 1;
    return getWithMetadata(key);
  };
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
    reusable: false,
    alwaysPersist: true,
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: true, body, contentType, cacheable: true, settled: false, timing: "engine;dur=900" }),
    ...overrides,
  });
}

test("KV last-good lives a week while settled R2 answers keep their own 30-day life", () => {
  assert.equal(LAST_GOOD_TTL, 7 * 24 * 60 * 60);
  assert.equal(SHARED_ANSWER_TTL, 30 * 24 * 60 * 60);
  assert.ok(LAST_GOOD_TTL < SHARED_ANSWER_TTL);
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
  b.kvStore.getWithMetadata = async () => {
    broken.reads += 1;
    throw new Error("kv down");
  };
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
    reusable: false,
    fallbackResponse: () => new Response("down", { status: 503 }),
    fetch: async () => ({ ok: false, fallback: true }),
  });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.lastGood, true);
  assert.equal(fallback.body, '{"stale":true,"value":9007199254740993,"nested":{"count":42}}');
});

test("settled R2 answers outlive KV last-good: a shorter kvTtl does not expire them", async () => {
  const a = createAdapters();
  const r2Key = "settled/v1/ttl-split";
  const spec = (body: string): ReadVersionedOptions => ({
    edgeKey: new Request(`https://data.yesid.dev/__cache/v2/ttl-split-${body.length}`),
    kvKey: "ttl-split-kv",
    r2Key,
    reusable: true,
    kvTtl: 60,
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

  // Well past kvTtl and past the 7-day KV life, still inside R2's 30 days: served from R2.
  a.tick((LAST_GOOD_TTL + 60) * 1000);
  const hit = await a.cache.readVersioned(spec('{"v":12}'));
  assert.ok(hit.ok);
  assert.equal(hit.source, "r2");
  assert.equal(await new Response(hit.body).text(), '{"v":1}');
  await a.flush();

  // Past the R2 life it is a miss and the Engine answers again.
  a.tick((SHARED_ANSWER_TTL - LAST_GOOD_TTL) * 1000);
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
    reusable: true,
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
    freshMs: 30_000,
    tag,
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
