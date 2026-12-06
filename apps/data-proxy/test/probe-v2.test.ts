import assert from "node:assert/strict";
import test from "node:test";
import { probeV2, probeWebHealth } from "../scripts/probe-v2.mjs";

type ProbeFetch = typeof fetch;

const day = "2026-11-24";
const captured = "2026-11-26T17:00:00Z";
const feed = {
  family: "trip_updates",
  captured_at: captured,
  fresh_for_seconds: 90,
  source_lag_seconds: 0,
  read_failed: false,
};

function fixture(path?: string, response?: () => Response): ProbeFetch {
  return async (url, options) => {
    const target = new URL(url instanceof Request ? url.url : url);
    assert.equal(target.origin, "https://data.example");
    assert.equal(options?.redirect, "manual");
    const key = target.pathname + target.search;
    if (key === path && response) return response();
    switch (key) {
      case "/v2/cities":
        return Response.json({
          default_provider: "fixture",
          providers: [
            {
              id: "fixture",
              inputs: { trip_updates: true },
              basemap_v2_url: "/v2/fixture/basemap/city.pmtiles",
              record_through: day,
              download_licence: {},
            },
            { id: "schedule_only", inputs: { static_schedule: true } },
          ],
        });
      case "/v2/fixture/live":
        return Response.json({ version: 2, city: "fixture", feeds: { trip_updates: feed } });
      case "/v2/fixture/live-trips?stop=1":
        return Response.json({ version: 2, city: "fixture", feed, trip_updates: [] });
      case "/v2/fixture/basemap/city.pmtiles":
        assert.equal(new Headers(options?.headers).get("range"), "bytes=0-6");
        return new Response("PMTiles", {
          status: 206,
          headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
        });
      case `/v2/fixture/download?date=${day}`:
        return Response.json({ city: "fixture", service_date: day, status: "complete", files: [{}] });
      case `/v2/fixture/data-health?from=${day}&to=${day}`:
        return Response.json({ city: "fixture", from: day, to: day, days: [{ service_date: day }] });
      default:
        assert.fail(`Unexpected public request ${key}`);
    }
  };
}

const run = (fetchFn: ProbeFetch, seconds = 30, requireFresh = false) => probeV2({
  fetchFn,
  dataOrigin: "https://data.example",
  requireFresh,
  now: () => Date.parse(captured) + seconds * 1_000,
});

test("discovers cities, respects capabilities, and checks the announced record date", async () => {
  assert.deepEqual(await run(fixture()), []);
});

test("stale, well-formed live answers pass deploy verification and fail scheduled monitoring", async () => {
  assert.deepEqual(await run(fixture(), 120), []);
  assert.deepEqual(await run(fixture(), 120, true), [
    "v2 fixture fresh live failed",
    "v2 fixture live trips failed",
  ]);
});

const markedStale = (headers: Record<string, string> = {}): ProbeFetch => {
  const fetchFn = fixture();
  return async (url, init) => {
    const response = await fetchFn(url, init);
    const target = new URL(url instanceof Request ? url.url : url);
    if (!target.pathname.startsWith("/v2/fixture/live")) return response;
    const body = await response.json() as Record<string, unknown>;
    return Response.json({ ...body, stale: true }, { headers });
  };
};

test("deploy verification permits explicit stale markers only for valid live answers", async () => {
  assert.deepEqual(await run(markedStale()), []);
  assert.deepEqual(await run(markedStale({ "x-transit-answer": "last-good" })), [
    "v2 fixture live answer failed",
    "v2 fixture live trips failed",
  ]);
});

test("scheduled monitoring rejects live answers explicitly marked stale", async () => {
  assert.deepEqual(await run(markedStale(), 30, true), [
    "v2 fixture fresh live failed",
    "v2 fixture live trips failed",
  ]);
});

test("unparseable feed timestamps fail deploy verification", async () => {
  const corrupted = { ...feed, captured_at: "unavailable" };
  const fetchFn = fixture("/v2/fixture/live-trips?stop=1", () =>
    Response.json({ version: 2, city: "fixture", feed: corrupted, trip_updates: [] }));
  assert.deepEqual(await run(fetchFn), ["v2 fixture live trips failed"]);
});

test("a legacy tile source, missing downloads and last-good Record answers fail independently", async () => {
  const cases: Array<[string, () => Response, string]> = [
    ["/v2/fixture/basemap/city.pmtiles", () => new Response("private detail", { status: 206 }), "clean PMTiles range"],
    [`/v2/fixture/download?date=${day}`, () => Response.json({ city: "fixture", service_date: day, status: "missing", files: [] }), "dated downloads"],
    [`/v2/fixture/data-health?from=${day}&to=${day}`, () => Response.json({ city: "fixture", from: day, to: day, days: [{ service_date: day }] }, { headers: { "x-transit-answer": "last-good" } }), "Record answer"],
  ];
  for (const [path, response, name] of cases) {
    assert.deepEqual(await run(fixture(path, response)), [`v2 fixture ${name} failed`]);
  }
});

test("web health requires the new worker and the deployed SHA when supplied", async () => {
  const commit = "a".repeat(40);
  const health = { status: "ok", engine: "ok", proxy: "ok", branch: "main", service: "transit1-web", commit };
  assert.equal(await probeWebHealth({ fetchFn: async () => Response.json(health), commit }), null);
  for (const change of [{ service: "transit-web" }, { commit: "b".repeat(40) }]) {
    assert.equal(await probeWebHealth({ fetchFn: async () => Response.json({ ...health, ...change }), commit }), "transit1-web health failed");
  }
});

test("multi-endpoint live feeds match by family and reject any failed endpoint", async () => {
  const split = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, trip_updates_rail: feed },
    }));
  assert.deepEqual(await run(split), []);

  const brokenFresh = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, trip_updates_rail: { ...feed, read_failed: true } },
    }));
  assert.deepEqual(await run(brokenFresh, 30, true), ["v2 fixture fresh live failed"]);

  const corrupt = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, trip_updates_rail: { ...feed, captured_at: "unavailable" } },
    }));
  assert.deepEqual(await run(corrupt), ["v2 fixture live answer failed"]);

  const noMatch = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { alerts: { ...feed, family: "alerts" } },
    }));
  assert.deepEqual(await run(noMatch), ["v2 fixture live answer failed"]);

  const arrayFeeds = fixture("/v2/fixture/live", () =>
    Response.json({ version: 2, city: "fixture", feeds: [feed] }));
  assert.deepEqual(await run(arrayFeeds), ["v2 fixture live answer failed"]);

  const extraWithoutFamily = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, metadata: { captured_at: "2026-11-26T12:00:00Z" } },
    }));
  assert.deepEqual(await run(extraWithoutFamily), []);
});

test("first-day cities without record_through skip Record and download checks for 48 hours only", async () => {
  const dayOne: ProbeFetch = async (url) => {
    const key = new URL(url instanceof Request ? url.url : url).pathname;
    if (key === "/v2/cities") {
      return Response.json({
        default_provider: "newcity",
        providers: [
          {
            id: "newcity",
            inputs: { static_schedule: true },
            record_from: "2026-11-26",
            record_through: null,
            download_licence: {},
          },
        ],
      });
    }
    assert.fail(`Unexpected request ${key}`);
  };
  assert.deepEqual(await run(dayOne), []);
  // After 48 hours from record_from, a missing record_through fails closed.
  assert.deepEqual(
    await probeV2({
      fetchFn: dayOne,
      dataOrigin: "https://data.example",
      now: () => Date.parse("2026-11-28T01:00:00Z"),
    }),
    ["v2 newcity dated downloads failed", "v2 newcity Record answer failed"],
  );
  // Future record_from (declared clean_days_from not yet reached) skips Record checks.
  assert.deepEqual(
    await probeV2({
      fetchFn: dayOne,
      dataOrigin: "https://data.example",
      now: () => Date.parse("2026-11-25T12:00:00Z"),
    }),
    [],
  );
  // Impossible calendar date (e.g. Feb 30) fails closed instead of rolling into March.
  const badCalendar: ProbeFetch = async () =>
    Response.json({
      default_provider: "newcity",
      providers: [
        {
          id: "newcity",
          inputs: { static_schedule: true },
          record_from: "2026-02-30",
          record_through: null,
          download_licence: {},
        },
      ],
    });
  assert.deepEqual(
    await probeV2({
      fetchFn: badCalendar,
      dataOrigin: "https://data.example",
      now: () => Date.parse("2026-03-02T12:00:00Z"),
    }),
    ["v2 newcity dated downloads failed", "v2 newcity Record answer failed"],
  );
});
