import assert from "node:assert/strict";
import test from "node:test";
import { KPI_AGGREGATE_KEY, KPI_CADENCE_SECONDS, serveLiveKpis } from "../src/live-kpis.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

const NOW_ISO = "2026-12-08T22:00:00Z";

interface KpiResponse {
  snapshotAt: string | null;
  freshnessS: number | null;
  vehicles: number | null;
  avgDelayS: number | null;
  coverage: number | null;
  routesLive: number | null;
  routesTotal: number | null;
  topRoutes: Array<{ route: string; vehicles: number; avgDelayS: number | null }>;
  citiesLive: number | null;
  citiesTotal: number | null;
}

function makeLimiter(hits: string[]) {
  return {
    async limit({ key }: { key: string }) {
      hits.push(key);
      return { success: true };
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  const encoded = JSON.stringify(body);
  return new Response(encoded, {
    status,
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(encoded)),
    },
  });
}

test("serveLiveKpis reads compact origin aggregate in one subrequest, caches for 30s, and rechecks timestamps", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  const originRequests: Array<{ url: string; auth: string | null }> = [];
  const limitHits: string[] = [];

  const aggregateBody = {
    version: 2,
    generated_at: NOW_ISO,
    snapshot_at: "2026-12-08T21:59:55Z",
    expires_at: "2026-12-08T22:00:50Z",
    delays_expires_at: "2026-12-08T22:01:20Z",
    cities_live: 38,
    cities_total: 39,
    vehicles: 4084,
    avg_delay_s: 127,
    coverage: 0.9427,
    routes_live: 1159,
    routes_total: 2293,
    top_routes: [
      { route: "504", vehicles: 52, avg_delay_s: 140 },
      { route: "80", vehicles: 41, avg_delay_s: 95 },
    ],
  };

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["stm", "ttc", "octranspo"]),
    defaultCity: "stm",
    env: {
      LIVE_ORIGIN: "https://live.example.internal",
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-secret",
      TRANSIT1_ENGINE_ACCESS_TOKEN: "engine-secret",
      QUESTION_LIMIT: makeLimiter(limitHits),
    },
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      originRequests.push({ url, auth: headers.get("authorization") });
      return jsonResponse(aggregateBody);
    },
  });

  const call = async (method = "GET") => {
    const response = await serveLiveKpis(
      new Request("https://data.yesid.dev/api/v1/kpis", {
        method,
        headers: { "cf-connecting-ip": "192.0.2.10" },
      }),
      harness.ctx,
    );
    await harness.flush();
    return response;
  };

  // Cold miss: 1 subrequest to live/v2/kpis.json, 1 admission charge, compact <2 KB body.
  const firstResponse = await call();
  assert.equal(firstResponse.status, 200);
  const firstText = await firstResponse.text();
  assert.ok(Buffer.byteLength(firstText) < 2048);
  const first = JSON.parse(firstText) as KpiResponse;
  assert.equal(originRequests.length, 1);
  assert.equal(originRequests[0]?.url, `https://live.example.internal/${KPI_AGGREGATE_KEY}`);
  assert.equal(originRequests[0]?.auth, "Bearer origin-secret");
  assert.equal(limitHits.length, 1);
  assert.deepEqual(first, {
    snapshotAt: "2026-12-08T21:59:55Z",
    freshnessS: 5,
    vehicles: 4084,
    avgDelayS: 127,
    coverage: 0.9427,
    routesLive: 1159,
    routesTotal: 2293,
    topRoutes: [
      { route: "504", vehicles: 52, avgDelayS: 140 },
      { route: "80", vehicles: 41, avgDelayS: 95 },
    ],
    citiesLive: 38,
    citiesTotal: 39,
  });

  // Cache hit 15 seconds later: 0 new subrequests, 0 new admission charges, freshnessS advances.
  t.mock.timers.tick(15_000);
  const second = (await (await call()).json()) as KpiResponse;
  assert.equal(originRequests.length, 1);
  assert.equal(limitHits.length, 1);
  assert.equal(second.freshnessS, 20);
  assert.equal(second.vehicles, 4084);
  assert.equal(second.citiesLive, 38);
  assert.equal(second.citiesTotal, 39);

  // HEAD request succeeds with empty body and uses cache.
  const head = await call("HEAD");
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal(originRequests.length, 1);

  // After 30s TTL elapses, next request refreshes from origin.
  t.mock.timers.tick((KPI_CADENCE_SECONDS - 15) * 1000);
  await call();
  assert.equal(originRequests.length, 2);
});

test("serveLiveKpis treats expired cached aggregate and all-stale origin response as honest nulls", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  let originBody: Record<string, unknown> = {
    version: 2,
    generated_at: NOW_ISO,
    snapshot_at: "2026-12-08T21:59:50Z",
    expires_at: "2026-12-08T22:00:10Z",
    delays_expires_at: "2026-12-08T22:00:05Z",
    cities_live: 39,
    cities_total: 39,
    vehicles: 1200,
    avg_delay_s: 85,
    coverage: 0.9,
    routes_live: 400,
    routes_total: 2293,
    top_routes: [{ route: "80", vehicles: 25, avg_delay_s: 85 }],
  };

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["stm"]),
    defaultCity: "stm",
    env: {
      LIVE_ORIGIN: "https://live.example.internal",
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-secret",
      QUESTION_LIMIT: makeLimiter([]),
    },
    fetch: async () => jsonResponse(originBody),
  });

  const call = async (): Promise<KpiResponse> => {
    const response = await serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx);
    await harness.flush();
    return response.json() as Promise<KpiResponse>;
  };

  // At t=0: live vehicles + live delays.
  const at0 = await call();
  assert.equal(at0.vehicles, 1200);
  assert.equal(at0.avgDelayS, 85);
  assert.equal(at0.coverage, 0.9);
  assert.equal(at0.topRoutes[0]?.avgDelayS, 85);

  // At t=6s (still cached): delays expired, vehicles still fresh.
  t.mock.timers.tick(6_000);
  const at6 = await call();
  assert.equal(at6.vehicles, 1200);
  assert.equal(at6.avgDelayS, null);
  assert.equal(at6.coverage, null);
  assert.equal(at6.topRoutes[0]?.avgDelayS, null);
  assert.equal(at6.citiesLive, 39);

  // At t=12s (still cached): vehicles expired -> honest nulls, citiesLive drops to 0.
  t.mock.timers.tick(6_000);
  const at12 = await call();
  assert.equal(at12.snapshotAt, null);
  assert.equal(at12.freshnessS, null);
  assert.equal(at12.vehicles, null);
  assert.equal(at12.routesLive, null);
  assert.equal(at12.routesTotal, 2293);
  assert.deepEqual(at12.topRoutes, []);
  assert.equal(at12.citiesLive, 0);
  assert.equal(at12.citiesTotal, 39);

  // Authoritative all-stale answer from origin (cities_live: 0) does NOT fall back to defaultCity.
  harness.cache?.entries.clear();
  originBody = {
    version: 2,
    generated_at: new Date(Date.now()).toISOString(),
    snapshot_at: null,
    expires_at: null,
    delays_expires_at: null,
    cities_live: 0,
    cities_total: 39,
    vehicles: null,
    avg_delay_s: null,
    coverage: null,
    routes_live: null,
    routes_total: 2293,
    top_routes: [],
  };
  const allStale = await call();
  assert.equal(allStale.snapshotAt, null);
  assert.equal(allStale.vehicles, null);
  assert.equal(allStale.routesTotal, 2293);
  assert.equal(allStale.citiesLive, 0);
  assert.equal(allStale.citiesTotal, 39);
});

test("serveLiveKpis falls back to defaultCity when live/v2/kpis.json returns 404", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  const feedStamp = new Date(Date.now() - 8_000).toISOString();

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["stm", "ttc"]),
    defaultCity: "stm",
    env: {
      LIVE_ORIGIN: "https://live.example.internal",
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-secret",
      TRANSIT1_ENGINE_ACCESS_TOKEN: "engine-secret",
      QUESTION_LIMIT: makeLimiter([]),
      ENGINE: {
        async fetch(input) {
          const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
          if (url.pathname === "/cities") {
            return Response.json({
              cleaning_version: 12,
              answer_revision: "0123456789abcdef",
              default_provider: "stm",
              providers: [{ id: "stm", timezone: "America/Toronto" }],
            });
          }
          if (url.pathname === "/schedule-index") {
            return Response.json(
              { schedule: { routes: [{ type: 3 }, { type: 3 }, { type: 1 }] } },
              {
                headers: {
                  "x-transit-cleaning-version": "12",
                  "x-transit-answer-revision": "0123456789abcdef",
                },
              },
            );
          }
          return new Response(null, { status: 404 });
        },
      },
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/live/v2/kpis.json")) return new Response(null, { status: 404 });
      if (url.endsWith("/live/v2/stm.json")) {
        return jsonResponse({
          version: 2,
          city: "stm",
          feeds: {
            vehicle_positions: {
              family: "vehicle_positions",
              captured_at: feedStamp,
              source_at: feedStamp,
              fresh_for_seconds: 60,
              source_lag_seconds: 0,
              read_failed: false,
            },
            trip_updates: {
              family: "trip_updates",
              captured_at: feedStamp,
              source_at: feedStamp,
              fresh_for_seconds: 90,
              source_lag_seconds: 0,
              read_failed: false,
            },
          },
          vehicle_positions: [
            { route_id: "80", delay: 120 },
            { route_id: "80", delay: 60 },
          ],
          published_at_utc: feedStamp,
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  const response = await serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx);
  await harness.flush();
  const body = (await response.json()) as KpiResponse;
  assert.equal(body.vehicles, 2);
  assert.equal(body.avgDelayS, 90);
  assert.equal(body.coverage, 1);
  assert.equal(body.routesLive, 1);
  assert.equal(body.routesTotal, 2);
  assert.equal(body.citiesLive, 1);
  assert.equal(body.citiesTotal, 2);
});

test("serveLiveKpis matches direct /v2/{city}/live pooled sums across fresh public cities", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(NOW_ISO) });
  const freshAt = new Date(Date.now() - 8_000).toISOString();
  const staleAt = new Date(Date.now() - 120_000).toISOString();

  const snapshots: Record<string, {
    version: 2;
    city: string;
    feeds: Record<string, {
      family: string;
      captured_at: string;
      source_at: string;
      fresh_for_seconds: number;
      source_lag_seconds: number;
      read_failed: boolean;
    }>;
    vehicle_positions: Array<{ route_id: string; delay: number | null }>;
    schedule: { captured_at: string; effective_date: string; bytes: number; routes_total: number };
    published_at_utc: string;
  }> = {
    stm: {
      version: 2,
      city: "stm",
      feeds: {
        vehicle_positions: {
          family: "vehicle_positions",
          captured_at: freshAt,
          source_at: freshAt,
          fresh_for_seconds: 60,
          source_lag_seconds: 0,
          read_failed: false,
        },
        trip_updates: {
          family: "trip_updates",
          captured_at: freshAt,
          source_at: freshAt,
          fresh_for_seconds: 90,
          source_lag_seconds: 0,
          read_failed: false,
        },
      },
      vehicle_positions: [
        { route_id: "80", delay: 120 },
        { route_id: "80", delay: 60 },
        { route_id: "10", delay: null },
      ],
      schedule: { captured_at: freshAt, effective_date: "2026-12-08", bytes: 100, routes_total: 220 },
      published_at_utc: freshAt,
    },
    ttc: {
      version: 2,
      city: "ttc",
      feeds: {
        vehicle_positions: {
          family: "vehicle_positions",
          captured_at: freshAt,
          source_at: freshAt,
          fresh_for_seconds: 60,
          source_lag_seconds: 0,
          read_failed: false,
        },
        trip_updates: {
          family: "trip_updates",
          captured_at: freshAt,
          source_at: freshAt,
          fresh_for_seconds: 90,
          source_lag_seconds: 0,
          read_failed: false,
        },
      },
      vehicle_positions: [
        { route_id: "10", delay: 300 },
        { route_id: "504", delay: 0 },
      ],
      schedule: { captured_at: freshAt, effective_date: "2026-12-08", bytes: 100, routes_total: 190 },
      published_at_utc: freshAt,
    },
    octranspo: {
      version: 2,
      city: "octranspo",
      feeds: {
        vehicle_positions: {
          family: "vehicle_positions",
          captured_at: staleAt,
          source_at: staleAt,
          fresh_for_seconds: 60,
          source_lag_seconds: 0,
          read_failed: false,
        },
        trip_updates: {
          family: "trip_updates",
          captured_at: freshAt,
          source_at: freshAt,
          fresh_for_seconds: 90,
          source_lag_seconds: 0,
          read_failed: false,
        },
      },
      vehicle_positions: [{ route_id: "11", delay: 900 }],
      schedule: { captured_at: freshAt, effective_date: "2026-12-08", bytes: 100, routes_total: 130 },
      published_at_utc: freshAt,
    },
  };

  // Compute direct sums across fresh cities from raw /v2/{city}/live snapshots.
  const freshCities = ["stm", "ttc"] as const;
  let directVehicles = 0;
  let directDelaySum = 0;
  let directDelayCount = 0;
  let directRoutesLive = 0;
  for (const city of freshCities) {
    const snap = snapshots[city]!;
    directVehicles += snap.vehicle_positions.length;
    const routes = new Set<string>();
    for (const v of snap.vehicle_positions) {
      routes.add(v.route_id);
      if (v.delay !== null) {
        directDelaySum += v.delay;
        directDelayCount += 1;
      }
    }
    directRoutesLive += routes.size;
  }
  const directAvgDelay = Math.sign(directDelaySum) * Math.round(Math.abs(directDelaySum) / directDelayCount);
  const directCoverage = directDelayCount / directVehicles;
  const directRoutesTotal = 220 + 190 + 130;

  const harness = createTestContext({
    now: () => Date.now(),
    publicCities: new Set(["stm", "ttc", "octranspo"]),
    defaultCity: "stm",
    env: {
      LIVE_ORIGIN: "https://live.example.internal",
      TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-secret",
      QUESTION_LIMIT: makeLimiter([]),
    },
    fetch: async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith(`/${KPI_AGGREGATE_KEY}`)) {
        return jsonResponse({
          version: 2,
          generated_at: NOW_ISO,
          snapshot_at: freshAt.replace(/\.\d{3}Z$/, "Z"),
          expires_at: new Date(Date.now() + 52_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
          delays_expires_at: new Date(Date.now() + 82_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
          cities_live: freshCities.length,
          cities_total: 3,
          vehicles: directVehicles,
          avg_delay_s: directAvgDelay,
          coverage: directCoverage,
          routes_live: directRoutesLive,
          routes_total: directRoutesTotal,
          top_routes: [
            { route: "80", vehicles: 2, avg_delay_s: 90 },
            { route: "10", vehicles: 1, avg_delay_s: null },
            { route: "10", vehicles: 1, avg_delay_s: 300 },
            { route: "504", vehicles: 1, avg_delay_s: 0 },
          ],
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  const kpis = (await (await serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx)).json()) as KpiResponse;
  await harness.flush();
  assert.equal(kpis.vehicles, directVehicles);
  assert.equal(kpis.avgDelayS, directAvgDelay);
  assert.equal(kpis.coverage, directCoverage);
  assert.equal(kpis.routesLive, directRoutesLive);
  assert.equal(kpis.routesTotal, directRoutesTotal);
  assert.equal(kpis.citiesLive, 2);
  assert.equal(kpis.citiesTotal, 3);
});

test("serveLiveKpis returns unavailable (citiesLive null) instead of single-city fallback on origin errors", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(NOW_ISO) });

  const cases: Array<{ name: string; respond: () => Response }> = [
    { name: "503 error", respond: () => new Response("down", { status: 503 }) },
    { name: "401 unauthorized", respond: () => new Response("denied", { status: 401 }) },
    {
      name: "invalid schema",
      respond: () => jsonResponse({ version: 2, cities_live: "broken" }),
    },
    {
      name: "oversize payload",
      respond: () => {
        const huge = "x".repeat(70 * 1024);
        return new Response(huge, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(huge)),
          },
        });
      },
    },
  ];

  for (const scenario of cases) {
    let fallbackCalled = false;
    const harness = createTestContext({
      now: () => Date.now(),
      publicCities: new Set(["stm", "ttc"]),
      defaultCity: "stm",
      env: {
        LIVE_ORIGIN: "https://live.example.internal",
        TRANSIT1_LIVE_ORIGIN_TOKEN: "origin-secret",
        QUESTION_LIMIT: makeLimiter([]),
      },
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith(`/${KPI_AGGREGATE_KEY}`)) return scenario.respond();
        fallbackCalled = true;
        return new Response(null, { status: 404 });
      },
    });

    const response = await serveLiveKpis(new Request("https://data.yesid.dev/api/v1/kpis"), harness.ctx);
    await harness.flush();
    assert.equal(response.status, 200, scenario.name);
    assert.equal(fallbackCalled, false, `${scenario.name} must not fall back to single-city`);
    const body = (await response.json()) as KpiResponse;
    assert.equal(body.citiesLive, null, scenario.name);
    assert.equal(body.citiesTotal, 2, scenario.name);
    assert.equal(body.vehicles, null, scenario.name);
    assert.equal(body.snapshotAt, null, scenario.name);
  }
});
