import assert from "node:assert/strict";
import { test } from "node:test";
import { KPI_AGGREGATE_KEY, KPI_CADENCE_SECONDS, serveLiveKpis } from "../src/live-kpis.ts";
import { createLivePublicationCache, LIVE_STALE_MS, LIVE_TTL } from "../src/live-publication.ts";
import worker from "../src/worker.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

const LIVE_ORIGIN = "https://live-origin.test";
const NOW_ISO = "2026-12-09T12:00:00Z";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function snapshotBody(publishedAt: string, vehicles: number, city = "demo"): string {
  return JSON.stringify({
    city,
    version: 2,
    vehicle_positions: Array.from({ length: vehicles }, (_, index) => ({ id: `v${index}` })),
    published_at: publishedAt,
    published_at_utc: publishedAt,
  });
}

function jsonResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
  });
}

test("concurrent cold misses for /v2/{city}/live each load for themselves and never share a pending load", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  const gate = deferred<void>();
  let tunnelCalls = 0;
  let r2Calls = 0;
  const body = snapshotBody(new Date(Date.now() - 5_000).toISOString(), 3);

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["demo"]),
    env: {
      LIVE_ORIGIN,
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-token",
      TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
      TRANSIT1_R2_READ_ACCESS_KEY_ID: "fixture-key",
      TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "fixture-secret",
      QUESTION_LIMIT: {
        async limit() {
          return { success: true };
        },
      },
    },
    fetch: async (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.origin === LIVE_ORIGIN) {
        tunnelCalls += 1;
        // Every call gets its own Response, as a real origin does.
        return gate.promise.then(() => jsonResponse(body));
      }
      r2Calls += 1;
      return new Response(null, { status: 404 });
    },
  });

  const pending = Array.from({ length: 10 }, () =>
    worker.fetch(new Request("https://data.yesid.dev/v2/demo/live"), harness.ctx),
  );

  // Let all 10 requests pass Edge Cache lookup and admission. None waits on another's load: a pending
  // load is tied to the request that started it, and the Workers runtime fails any other request
  // awaiting it once that request ends.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tunnelCalls, 10);
  assert.equal(r2Calls, 0);

  gate.resolve();
  const responses = await Promise.all(pending);
  await harness.flush();

  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
    assert.match(response.headers.get("server-timing") ?? "", /^src;desc=tunnel, cache;desc=miss/);
  }
  assert.equal(tunnelCalls, 10);
  assert.equal(r2Calls, 0);

  // Once one load is kept, later requests read it without asking the origin.
  const later = await worker.fetch(new Request("https://data.yesid.dev/v2/demo/live"), harness.ctx);
  assert.equal(await later.text(), body);
  assert.equal(tunnelCalls, 10);
  assert.equal(
    harness.cache?.entries.get("https://data.yesid.dev/__transit_question_cache/v2/live/demo/live")?.ttl,
    LIVE_TTL,
  );
});

test("stale /v2/{city}/live returns immediately while deduplicating background refresh via waitUntil", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  const v1 = snapshotBody(new Date(Date.now() - 5_000).toISOString(), 2);
  let v2 = "";
  let refreshGate: ReturnType<typeof deferred<Response>> | null = null;
  let tunnelCalls = 0;

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["demo"]),
    env: {
      LIVE_ORIGIN,
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-token",
      QUESTION_LIMIT: {
        async limit() {
          return { success: true };
        },
      },
    },
    fetch: async () => {
      tunnelCalls += 1;
      if (tunnelCalls === 1) return jsonResponse(v1);
      assert.ok(refreshGate !== null);
      return refreshGate.promise;
    },
  });

  // Cold miss populates Edge Cache (5s) and in-memory SWR copy (15s).
  const initial = await worker.fetch(new Request("https://data.yesid.dev/v2/demo/live"), harness.ctx);
  await harness.flush();
  assert.equal(initial.status, 200);
  assert.equal(await initial.text(), v1);
  assert.equal(initial.headers.get("x-transit-cache"), null);
  assert.equal(tunnelCalls, 1);

  // Advance past the 5s Edge Cache TTL while staying inside the 15s SWR window.
  t.mock.timers.tick(LIVE_TTL * 1000);
  v2 = snapshotBody(new Date(Date.now() - 2_000).toISOString(), 7);
  refreshGate = deferred<Response>();

  // Burst of 6 concurrent requests must resolve immediately with v1 before the origin replies.
  const staleBurst = await Promise.all(
    Array.from({ length: 6 }, () =>
      worker.fetch(new Request("https://data.yesid.dev/v2/demo/live"), harness.ctx),
    ),
  );
  for (const response of staleBurst) {
    assert.equal(response.status, 200);
    assert.equal(await response.text(), v1);
    assert.equal(response.headers.get("x-transit-cache"), "stale");
    assert.equal(response.headers.get("cache-status"), "Transit; hit");
    assert.match(response.headers.get("server-timing") ?? "", /^src;desc=edge, cache;desc=stale/);
  }
  // Background refresh was scheduled via waitUntil and deduplicated to exactly 1 origin call.
  assert.ok(harness.tasks.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tunnelCalls, 2);

  // Completing the background refresh updates Edge Cache with v2 for subsequent visitors.
  refreshGate.resolve(jsonResponse(v2));
  await harness.flush();

  const refreshed = await worker.fetch(new Request("https://data.yesid.dev/v2/demo/live"), harness.ctx);
  assert.equal(refreshed.status, 200);
  assert.equal(await refreshed.text(), v2);
  assert.equal(refreshed.headers.get("x-transit-cache"), null);
  assert.equal(refreshed.headers.get("cache-status"), "Transit; hit");
  assert.equal(tunnelCalls, 2);

  // Advancing past the full stale window (15s) drops the stale entry and performs a blocking refresh.
  t.mock.timers.tick(LIVE_STALE_MS);
  const v3 = snapshotBody(new Date(Date.now() - 1_000).toISOString(), 9);
  refreshGate = deferred<Response>();
  const expiredPromise = worker.fetch(new Request("https://data.yesid.dev/v2/demo/live"), harness.ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tunnelCalls, 3);
  refreshGate.resolve(jsonResponse(v3));
  const expired = await expiredPromise;
  await harness.flush();
  assert.equal(expired.status, 200);
  assert.equal(await expired.text(), v3);
  assert.equal(expired.headers.get("x-transit-cache"), null);
});

test("serveLiveKpis loads per request on a cold miss and serves stale while one refresh runs on 30s expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  let originCalls = 0;
  let gate = deferred<void>();
  let vehicles = 4000;

  const makeAggregate = (vehicles: number) => JSON.stringify({
    version: 2,
    generated_at: new Date(Date.now()).toISOString(),
    snapshot_at: new Date(Date.now() - 5_000).toISOString(),
    expires_at: new Date(Date.now() + 55_000).toISOString(),
    delays_expires_at: new Date(Date.now() + 85_000).toISOString(),
    cities_live: 38,
    cities_total: 39,
    vehicles,
    avg_delay_s: 90,
    coverage: 0.92,
    routes_live: 900,
    routes_total: 2000,
    top_routes: [{ route: "80", vehicles: 25, avg_delay_s: 90 }],
  });

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["stm"]),
    defaultCity: "stm",
    env: {
      LIVE_ORIGIN,
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-token",
      QUESTION_LIMIT: {
        async limit() {
          return { success: true };
        },
      },
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.ok(url.endsWith(`/${KPI_AGGREGATE_KEY}`));
      originCalls += 1;
      const pending = gate;
      return pending.promise.then(() => jsonResponse(makeAggregate(vehicles)));
    },
  });

  // 8 concurrent cold misses each load for themselves: none awaits another request's load.
  const coldBurst = Array.from({ length: 8 }, () =>
    serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx),
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(originCalls, 8);
  gate.resolve();
  const coldResponses = await Promise.all(coldBurst);
  await harness.flush();
  for (const response of coldResponses) {
    assert.equal(((await response.json()) as { vehicles: number }).vehicles, 4000);
  }

  // At 30s expiry, concurrent requests return immediately with 4000 while 1 refresh runs in waitUntil.
  t.mock.timers.tick(KPI_CADENCE_SECONDS * 1000);
  gate = deferred<void>();
  vehicles = 4123;
  const staleBurst = await Promise.all(
    Array.from({ length: 5 }, () =>
      serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx),
    ),
  );
  for (const response of staleBurst) {
    assert.equal(((await response.json()) as { vehicles: number }).vehicles, 4000);
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(originCalls, 9);

  gate.resolve();
  await harness.flush();
  const next = await serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx);
  assert.equal(((await next.json()) as { vehicles: number }).vehicles, 4123);
  assert.equal(originCalls, 9);
});

test("createLivePublicationCache enforces bounded LRU memory cap", async () => {
  let nowMs = 1_000;
  const cache = createLivePublicationCache({
    maxEntries: 2,
    maxBytes: 100,
    now: () => nowMs,
  });
  let loads = 0;
  const load = (body: string) => async () => {
    loads += 1;
    return { body, source: "tunnel" as const };
  };

  await cache.read({ memoKey: "a", freshMs: 5_000, staleMs: 30_000, load: load("aaaaaaaaaa") });
  await cache.read({ memoKey: "b", freshMs: 5_000, staleMs: 30_000, load: load("bbbbbbbbbb") });
  // Touch "a" so "b" is evicted when "c" arrives.
  const hitA = await cache.read({ memoKey: "a", freshMs: 5_000, staleMs: 30_000, load: load("unused") });
  assert.equal(hitA.kind, "ok");
  assert.equal(hitA.cached, true);
  assert.equal(loads, 2);

  await cache.read({ memoKey: "c", freshMs: 5_000, staleMs: 30_000, load: load("cccccccccc") });
  assert.equal(loads, 3);

  // "a" and "c" are cached; "b" was evicted and must reload.
  await cache.read({ memoKey: "a", freshMs: 5_000, staleMs: 30_000, load: load("unused") });
  await cache.read({ memoKey: "c", freshMs: 5_000, staleMs: 30_000, load: load("unused") });
  assert.equal(loads, 3);
  await cache.read({ memoKey: "b", freshMs: 5_000, staleMs: 30_000, load: load("bbbbbbbbbb") });
  assert.equal(loads, 4);

  // Oversized single entry (> maxBytes) returns cleanly without being stored in memory.
  const huge = "x".repeat(60); // 120 UTF-16 bytes > 100 byte cap
  await cache.read({ memoKey: "huge", freshMs: 5_000, staleMs: 30_000, load: load(huge) });
  await cache.read({ memoKey: "huge", freshMs: 5_000, staleMs: 30_000, load: load(huge) });
  assert.equal(loads, 6);
  nowMs += 1_000;
});
