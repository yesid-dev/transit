import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { isRecord, parsePublicCityCatalog } from "../../../contracts/v2.ts";
import { LAST_GOOD_TTL } from "../src/answer-cache.ts";
import { createProxyContext, type ProxyContext } from "../src/context.ts";
import { resetShedding, SHED_SECONDS, startShedding } from "../src/engine-shed.ts";
import { KPI_CADENCE_SECONDS, KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS } from "../src/live-kpis.ts";
import { parseQuestion, QUESTION_PARAMS } from "../src/question-params.ts";
import { admit, admitOnce, probeEngine, resetKvWriteMemo, serveBoundQuestion } from "../src/questions.ts";
import type {
  EngineFetcher,
  FetchFn,
  KvMetadata,
  KvStore,
  ProxyBindings,
  PublicCityCatalog,
  PublicCityProvider,
  RateLimiter,
} from "../src/types.ts";
import type { LiveTripsResult } from "../src/live-trips.ts";
import type { LiveArrivalsBoard } from "../src/live-arrivals.ts";
import worker from "../src/worker.ts";
import { probeV2 } from "../scripts/probe-v2.mjs";
import { fetchEngine } from "../../engine/upstream.ts";

function at<T>(items: readonly T[], index: number): T {
  const item = items.at(index);
  assert.ok(item !== undefined, `Expected item at index ${index}`);
  return item;
}

function hdr(response: Response, name: string): string {
  const value = response.headers.get(name);
  assert.ok(value !== null, `Expected header ${name}`);
  return value;
}

async function readJson<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

const WINDOW = "from=2020-01-01&to=2020-01-02";
const HEALTH = `/v2/demo/data-health?${WINDOW}`;
const MEASURE = `/v2/demo/measure?measure=on_time&${WINDOW}`;
const RANKING = `/v2/demo/ranking?measure=on_time&kind=line&${WINDOW}`;
const REVISION = "0123456789abcdef";
const NEXT_REVISION = "fedcba9876543210";
const ANSWER = {
  value: { on_time: 0 },
  state_text: { en: "Measured", fr: "Mesuré" },
  evidence: { cleaning_versions: [6], days_pending: [], counts: { scheduled: 100 } },
};

test("separates compact answers from the full method in both cache keys and upstream requests", () => {
  const question = (suffix: string) => parseQuestion(new URL(MEASURE + suffix, "https://data.example.test"));
  assert.deepEqual(question("&include_method=1"), question(""));
  const compact = question("&include_method=0");
  assert.notDeepEqual(compact, question(""));
  assert.match(JSON.stringify(compact), /include_method=0/);
  assert.throws(() => question("&format=csv&include_method=0"), /requires JSON/);
});

test("cache-only vehicle identity reads neither the catalog nor the engine", async (t) => {
  const vehicles = [{ id: "101" }];
  const f = fixture(t, () => Response.json({ schedule: { routes: [] }, vehicles, vehicle_state: "ready" }));
  const path = "/v2/demo/search-index";
  const cached = path + "?cache=only";
  assert.equal((await f.fetch(cached)).status, 504);
  assert.equal(f.requests.length, 0);
  assert.equal(f.cityRequests.length, 0);
  assert.equal(f.visitors.length, 0);
  assert.equal((await f.fetch(path)).status, 200);
  const fromEdge = await f.fetch(cached, {}, "GET", true);
  assert.equal(fromEdge.headers.get("cache-status"), "Transit; hit");
  assert.deepEqual(await fromEdge.json(), { vehicles, vehicle_state: "ready" });
  f.answers.clear();
  delete f.env.ENGINE;
  assert.deepEqual(await (await f.fetch(cached)).json(), { vehicles, vehicle_state: "ready" });
  assert.equal((await f.fetch("/v2/private-city/search-index?cache=only")).status, 404);
  assert.equal(f.requests.length, 1);
  assert.equal(f.cityRequests.length, 1);
});

test("passes schedule map line sets upstream and caches each cut independently", async (t) => {
  const base = "/v2/demo/schedule-map";
  const requestFor = (lines: unknown) => base + "?" + new URLSearchParams({ lines: JSON.stringify(lines) });
  const f = fixture(t, (request) => {
    const lines = new URL(request.url).searchParams.get("lines");
    return Response.json({ lines: lines ? JSON.parse(lines) : null });
  });
  assert.deepEqual(await (await f.fetch(base)).json(), { lines: null });
  assert.deepEqual(await (await f.fetch(requestFor(["B", "A/B,é"]))).json(), { lines: ["A/B,é", "B"] });
  assert.deepEqual(await (await f.fetch(requestFor(["A/B,é", "B", "B"]))).json(), { lines: ["A/B,é", "B"] });
  assert.deepEqual(await (await f.fetch(requestFor(["B"]))).json(), { lines: ["B"] });
  assert.equal(f.requests.length, 3);
  for (const invalid of [[], [4], [" A"], ["A\n"], ["A".repeat(257)], Array(257).fill("A")]) {
    assert.equal((await f.fetch(requestFor(invalid))).status, 400);
  }
  assert.equal(f.requests.length, 3);
});

test("serves an edition's cut corridor map independently of the schedule shapes", async (t) => {
  const schedule = {
    date: "2026-11-26",
    paths: [["24", 0, "a", "b", [[-73.6, 45.5], [-73.59, 45.51]]]],
  };
  const f = fixture(t, (request) => {
    assert.equal(new URL(request.url).pathname, "/corridor-map");
    return Response.json({ schedule });
  });
  const path = "/v2/demo/corridor-map";
  assert.deepEqual(await (await f.fetch(path)).json(), { schedule });
  assert.deepEqual(await (await f.fetch(path)).json(), { schedule });
  assert.equal(f.requests.length, 1);
  assert.equal((await f.fetch(path + "?lines=%5B%2224%22%5D")).status, 400);
});

test("feed audits forward the city and optional date and are checked again after ten minutes", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-05T14:00:00Z") });
  let audited = "2026-12-05T13:30:00Z";
  const f = fixture(t, (request) => {
    const url = new URL(request.url);
    assert.equal(url.pathname, "/feed-validation");
    return Response.json({
      city: url.searchParams.get("city"),
      validation: url.searchParams.has("date") ? null : { schema_version: 1, audited_at_utc: audited },
    });
  });
  const latest = "/v2/demo/feed-validation";
  const first = await f.fetch(latest);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(await first.json(), {
    city: "demo",
    validation: { schema_version: 1, audited_at_utc: "2026-12-05T13:30:00Z" },
  });
  assert.equal(new URL(at(f.requests, -1).url).search, "?city=demo");

  // An absent audit is a null answer, kept apart from the latest one by its date.
  const dated = await f.fetch(latest + "?date=2026-12-04");
  assert.deepEqual(await dated.json(), { city: "demo", validation: null });
  assert.equal(new URL(at(f.requests, -1).url).search, "?city=demo&date=2026-12-04");
  await f.fetch(latest);
  await f.fetch(latest + "?date=2026-12-04");
  assert.equal(f.requests.length, 2);

  audited = "2026-12-05T14:05:00Z";
  t.mock.timers.tick(9 * 60 * 1000);
  assert.equal((await readJson<{ validation: { audited_at_utc: string } }>(await f.fetch(latest))).validation.audited_at_utc, "2026-12-05T13:30:00Z");
  assert.equal(f.requests.length, 2);
  t.mock.timers.tick(2 * 60 * 1000);
  const aging = await f.fetch(latest);
  assert.equal(aging.headers.get("x-transit-cache"), "stale");
  const current = await f.fetch(latest);
  assert.equal(current.headers.get("x-transit-cache"), null);
  assert.equal((await readJson<{ validation: { audited_at_utc: string } }>(current)).validation.audited_at_utc, "2026-12-05T14:05:00Z");

  const engineCalls = f.requests.length;
  for (const invalid of [
    latest + "?date=2026-13-40",
    latest + "?date=20261204",
    latest + "?date=",
    latest + "?date=2026-12-04&date=2026-12-05",
    latest + "?day=2026-12-04",
    "/v2/Bad%20City/feed-validation",
    "/v2/private-city/feed-validation",
  ]) {
    assert.equal((await f.fetch(invalid)).status, 400, invalid);
  }
  assert.equal(f.requests.length, engineCalls);
  assert.deepEqual(QUESTION_PARAMS["feed-validation"], { required: [], optional: ["date"] });
});

function stubLiveStorage(f: ReturnType<typeof fixture>, respond: (request: Request) => Response | Promise<Response>) {
  Object.assign(f.env, {
    TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "fixture-key",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "fixture-secret",
  });
  let calls = 0;
  f.setFetch(async (input, init) => {
    calls += 1;
    const request = new Request(input, init);
    assert.equal(request.method, "GET");
    assert.equal(new URL(request.url).host, "fixture.r2.cloudflarestorage.com");
    assert.match(request.headers.get("authorization") ?? "", /^AWS4-HMAC-SHA256 Credential=fixture-key\//);
    return respond(request);
  });
  return { mock: { callCount: () => calls } };
}

test("serves the per-city live object with a short edge cache through public and bound routes", async (t) => {
  const f = fixture(t);
  const snapshot = { city: "demo", version: 2, vehicle_positions: null };
  const body = JSON.stringify(snapshot);
  const get = stubLiveStorage(f, (request) => {
    assert.equal(new URL(request.url).pathname, "/transit-clean/live/v2/demo.json");
    return new Response(body, { headers: { "content-length": String(Buffer.byteLength(body)) } });
  });
  const path = "/v2/demo/live";
  const first = await f.fetch(path);
  assert.equal(first.headers.get("cache-control"), "no-store");
  assert.deepEqual(await first.json(), snapshot);
  const second = await f.fetch(path, {}, "GET", true);
  assert.deepEqual(await second.json(), snapshot);
  assert.equal(at([...f.answers.values()], 0).ttl, 5);
  assert.equal(get.mock.callCount(), 1);
  assert.equal(f.requests.length, 0);
  assert.equal(f.saved.size, 0);
  f.env.TRANSIT1_LIVE_ENABLED = "0";
  assert.equal((await f.fetch(path)).status, 503);
  assert.equal(get.mock.callCount(), 1);
});

test("brand KPIs derive their contract from the declared city's v2 capture and schedule", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-26T17:00:00Z") });
  const f = fixture(t, (request) => {
    assert.equal(new URL(request.url).pathname, "/schedule-index");
    assert.equal(new URL(request.url).searchParams.get("city"), "other-city");
    return Response.json({ schedule: { routes: [{ type: 3 }, { type: 3 }, { type: 1 }] } });
  });
  const feed = (family: string, age: number, limit: number) => ({
    family,
    captured_at: new Date(Date.now() - age * 1000).toISOString(),
    source_at: null,
    source_lag_seconds: 0,
    fresh_for_seconds: limit,
    read_failed: false,
  });
  const body = JSON.stringify({
    city: "other-city", version: 2,
    feeds: {
      vehicle_positions: feed("vehicle_positions", 37, 60),
      trip_updates: feed("trip_updates", 85, 90),
    },
    vehicle_positions: [
      { route_id: "10", delay: -16 },
      { route_id: "10", delay: -5 },
      { route_id: "22", delay: null },
    ],
  });
  const read = stubLiveStorage(f, (request) => {
    assert.equal(new URL(request.url).pathname, "/transit-clean/live/v2/other-city.json");
    return new Response(body, { headers: { "content-length": String(Buffer.byteLength(body)) } });
  });
  const request = async (method = "GET") => {
    const tasks: Promise<unknown>[] = [];
    const response = await worker.fetch(new Request("https://transit.yesid.dev/api/v1/kpis", {
      method, headers: { origin: "https://yesid.dev" },
    }), f.context({ waitUntil: (task) => { tasks.push(task); }, defaultCity: "other-city" }));
    await Promise.all(tasks);
    return response;
  };
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const live = {
    snapshotAt: "2026-11-26T16:59:23Z", freshnessS: 37, vehicles: 3,
    avgDelayS: -11, coverage: 2 / 3, routesLive: 2, routesTotal: 2,
    topRoutes: [
      { route: "10", vehicles: 2, avgDelayS: -11 },
      { route: "22", vehicles: 1, avgDelayS: null },
    ],
    citiesLive: 1,
    citiesTotal: 2,
  };
  assert.deepEqual(await response.json(), live);
  const aggregate = f.answers.get("https://transit.yesid.dev/__transit_live_kpis/v2/all");
  assert.equal(aggregate?.ttl, 30);
  assert.equal((await request("OPTIONS")).status, 204);
  assert.equal(await (await request("HEAD")).text(), "");
  t.mock.timers.tick(6_000);
  assert.deepEqual(await (await request()).json(), {
    ...live, freshnessS: 43, avgDelayS: null, coverage: null,
    topRoutes: live.topRoutes.map((route) => ({ ...route, avgDelayS: null })),
  });
  t.mock.timers.tick(18_000);
  assert.deepEqual(await (await request()).json(), {
    snapshotAt: null, freshnessS: null, vehicles: null, avgDelayS: null,
    coverage: null, routesLive: null, routesTotal: 2, topRoutes: [],
    citiesLive: 0, citiesTotal: 2,
  });
  assert.equal(read.mock.callCount(), 1);
});

test("keeps the live edge cache independent of engine revision and availability", async (t) => {
  const f = fixture(t);
  delete f.env.ENGINE;
  delete f.env.TRANSIT1_ENGINE_ACCESS_TOKEN;
  const snapshot = JSON.stringify({ city: "demo", version: 2, vehicle_positions: [] });
  const get = stubLiveStorage(f, () => new Response(snapshot, {
    headers: { "content-length": String(Buffer.byteLength(snapshot)) },
  }));
  const path = "/v2/demo/live";
  assert.equal(await (await f.fetch(path)).text(), snapshot);
  assert.equal(await (await f.fetch(path, {}, "GET", true)).text(), snapshot);
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual([...f.answers.keys()], [
    "https://data.yesid.dev/__transit_question_cache/v2/live/demo/live",
  ]);
  assert.equal(f.cityRequests.length, 0);
  assert.equal(f.saved.size, 0);
});

test("private live objects and cached answers are as inaccessible as unknown cities", async (t) => {
  const f = fixture(t);
  const stored = '{"city":"private-city"}';
  const get = stubLiveStorage(f, () => new Response(stored, {
    headers: { "content-length": String(Buffer.byteLength(stored)) },
  }));
  for (const path of ["/live", "/live-trips?trip=t1"]) {
    for (const bound of [false, true]) {
      const requestFor = (city: string) => new Request(`https://data.yesid.dev/v2/${city}${path}`);
      const handler = bound ? serveBoundQuestion : worker.fetch;
      const fetch = (city: string) => handler(requestFor(city), f.context());
      const key = requestFor("private-city").url.replace("/v2/", "/__transit_question_cache/v2/live/");
      f.answers.set(key, { response: Response.json({ city: "private-city" }), expiresAt: Infinity });
      const unknown = await fetch("unknown");
      const hidden = await fetch("private-city");
      assert.equal(hidden.status, 404);
      assert.equal(hidden.status, unknown.status);
      assert.deepEqual([...hidden.headers], [...unknown.headers]);
      assert.equal(await hidden.text(), await unknown.text());
    }
  }
  assert.equal(get.mock.callCount(), 0);
});

test("reads only the ranges for a live scope and rejects mixed publications", async (t) => {
  const f = fixture(t);
  const first = [{
    trip_id: "t1", route_id: "a/b", trip_headsign: "Terminus Est",
    stops: [{ stop_id: "s", scheduled_arrival: null, scheduled_departure: 120 }, { stop_id: "other" }],
  }];
  const second = { trip_id: "t2", route_id: null, stops: [{ stop_id: "s" }] };
  const stopCalls = [
    ["t1", "a/b", null, null, null, 0, null, 1, null, 123, null, 0, 0, null, 120, "Terminus Est"],
    ["t2", null, null, null, null, 0, null, 1, null, 124, null, null, 0],
  ];
  const chunks = [first, second, stopCalls].map((value) => Buffer.from(JSON.stringify(value)));
  const chunk0 = at(chunks, 0);
  const chunk1 = at(chunks, 1);
  const chunk2 = at(chunks, 2);
  const bundle = Buffer.concat(chunks);
  const etag = '"live-trip-42"';
  const feed = { family: "trip_updates", captured_at: "2026-11-23T19:10:00Z" };
  const index = JSON.stringify({
    version: 2, city: "demo", etag, feed,
    ranges: {
      "line:a/b": [0, chunk0.length],
      "trip:t2": [chunk0.length, chunk1.length],
      "stop:s": [chunk0.length + chunk1.length, chunk2.length],
    },
  });
  let changed = false;
  const ranges: number[] = [];
  stubLiveStorage(f, (request) => {
    const path = new URL(request.url).pathname;
    if (path === "/transit-clean/live/v2/demo/trips.json") {
      return new Response(index, { headers: { "content-length": String(Buffer.byteLength(index)) } });
    }
    assert.equal(path, "/transit-clean/live/v2/demo/trips.bin");
    assert.equal(request.headers.get("if-match"), etag);
    assert.match(request.headers.get("authorization") ?? "", /SignedHeaders=host;if-match;range;x-amz-/);
    const rangeMatch = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
    assert.ok(rangeMatch?.[1] !== undefined && rangeMatch[2] !== undefined);
    const start = rangeMatch[1];
    const last = rangeMatch[2];
    ranges.push(Number(start));
    if (changed) return new Response(null, { status: 412 });
    const body = bundle.subarray(Number(start), Number(last) + 1);
    return new Response(body, { status: 206, headers: {
      "content-length": String(body.length),
      "content-range": `bytes ${start}-${last}/${bundle.length}`,
      etag,
    } });
  });
  const base = "/v2/demo/live-trips";
  assert.equal((await f.fetch(base)).status, 400);
  assert.equal((await f.fetch(base + "?line=a&trip=t1")).status, 400);
  const line = await readJson<LiveTripsResult>(await f.fetch(base + "?line=a%2Fb", {}, "GET", true));
  assert.deepEqual(line, { version: 2, city: "demo", feed, trip_updates: first });
  assert.deepEqual(ranges, [0]);
  const stop = await readJson<LiveTripsResult>(await f.fetch(base + "?stop=s"));
  assert.deepEqual(stop.trip_updates.map(({ trip_id, stops }) => [trip_id, stops?.[0]?.stop_id, stops?.[0]?.departure]),
    [["t1", "s", 123], ["t2", "s", 124]]);
  assert.equal(stop.trip_updates[0]?.trip_headsign, "Terminus Est");
  assert.deepEqual(stop.trip_updates[0]?.stops?.[0], {
    stop_id: "s", sequence: 1, arrival: null, departure: 123,
    arrival_delay: null, departure_delay: 0, relationship: 0,
    scheduled_arrival: null, scheduled_departure: 120,
  });
  assert.deepEqual(stop.trip_updates[1], {
    trip_id: "t2", route_id: null, direction_id: null, start_date: null, start_time: null,
    relationship: 0, delay: null,
    stops: [{
      stop_id: "s", sequence: 1, arrival: null, departure: 124,
      arrival_delay: null, departure_delay: null, relationship: 0,
    }],
  });
  assert.deepEqual(ranges, [0, chunk0.length + chunk1.length]);
  const trip = await readJson<LiveTripsResult>(await f.fetch(base + "?trip=t2"));
  assert.deepEqual(trip.trip_updates, [second]);
  assert.deepEqual(ranges, [0, chunk0.length + chunk1.length, chunk0.length]);
  changed = true;
  f.answers.clear();
  const refreshing = await f.fetch(base + "?trip=t2");
  assert.equal(refreshing.status, 503);
  assert.equal(refreshing.headers.get("retry-after"), "1");
  assert.equal(refreshing.headers.get("cache-control"), "no-store");
  assert.equal((await readJson<{ state: string }>(refreshing)).state, "refreshing");
  assert.equal(f.answers.size, 0);
  assert.equal(f.saved.size, 0);
});

test("rejects live writes and malformed city paths or parameters, and leaves misses uncached", async (t) => {
  const f = fixture(t);
  const path = "/v2/demo/live";
  assert.equal((await f.fetch(path)).status, 503);
  const get = stubLiveStorage(f, () => new Response(null, { status: 404 }));
  assert.equal((await f.fetch(path, {}, "POST")).status, 405);
  assert.equal((await f.fetch("/v2/%2fprivate/live")).status, 400);
  assert.equal((await f.fetch(path + "?limit=1")).status, 400);
  assert.equal(get.mock.callCount(), 0);
  assert.equal((await f.fetch(path)).status, 404);
  assert.equal((await f.fetch(path)).headers.get("cache-control"), "no-store");
  assert.equal(get.mock.callCount(), 2);
  assert.equal(f.answers.size, 0);
});

test("forwards the opt-in agency message detail and rejects invalid values", async (t) => {
  const harness = fixture(t);
  const base = `/v2/demo/measure?measure=alert_counts&${WINDOW}`;
  assert.equal((await harness.fetch(`${base}&alert_details=1`)).status, 200);
  assert.equal(new URL(at(harness.requests, 0).url).searchParams.get("alert_details"), "1");
  assert.equal((await harness.fetch(`${base}&alert_details=true`)).status, 400);
  assert.equal((await harness.fetch(`${base}&alert_details=1&group=day`)).status, 400);
  assert.equal(harness.requests.length, 1);
});

test("caps agency message detail at seven inclusive service dates", async (t) => {
  const harness = fixture(t);
  const base = "/v2/demo/measure?measure=alert_counts&from=2020-01-28";
  const accepted = await harness.fetch(`${base}&to=2020-02-03&alert_details=1`);
  assert.equal(accepted.status, 200);
  const denied = await harness.fetch(`${base}&to=2020-02-04&alert_details=1`);
  assert.equal(denied.status, 400);
  assert.equal((await readJson<{ message: string }>(denied)).message, "alert_details supports at most 7 service dates");
  assert.equal(harness.requests.length, 1);
  assert.equal((await harness.fetch(`${base}&to=2020-02-04`)).status, 200);
});

test("forwards alert effect and cause groups with the published-value cuts", async (t) => {
  const harness = fixture(t);
  const base = `/v2/demo/measure?measure=alert_counts&${WINDOW}`;
  const cuts = { effect: "DETOUR", cause: "CONSTRUCTION" };
  for (const [index, [group, value]] of Object.entries(cuts).entries()) {
    assert.equal((await harness.fetch(`${base}&group=${group}&${group}=${value}`)).status, 200);
    const { searchParams } = new URL(at(harness.requests, index).url);
    assert.equal(searchParams.get("group"), group);
    assert.equal(searchParams.get(group), value);
  }
});

interface StoredEdgeEntry {
  ttl?: number;
  expiresAt: number;
  bytes?: ArrayBuffer;
  status?: number;
  headers?: Headers;
  response: Response;
}

interface StoredKvEntry {
  value: string;
  expirationTtl?: number;
  metadata: KvMetadata | null;
}

function fixture(_t: unknown, respond: (request: Request) => Response | Promise<Response> = () => Response.json(ANSWER, {
  headers: { "x-transit-days-pending": "0" },
})) {
  resetShedding();
  resetKvWriteMemo();
  const answers = new Map<string, StoredEdgeEntry>();
  const saved = new Map<string, StoredKvEntry>();
  const requests: Request[] = [];
  const cityRequests: Request[] = [];
  const cities: PublicCityCatalog = parsePublicCityCatalog(JSON.stringify({
    answer_revision: REVISION,
    cleaning_version: 6,
    default_provider: "demo",
    providers: [
      { id: "demo", timezone: "America/Toronto" },
      { id: "other-city", timezone: "Europe/Paris" },
    ],
  }))!;
  const visitors: string[] = [];
  const engine: { revision: string | null; version: number } = { revision: REVISION, version: 6 };
  let fetchHandler: FetchFn = async () => {
    throw new Error("unexpected outbound fetch in questions fixture");
  };
  const cache = {
    async match(key: Request | string) {
      const url = typeof key === "string" ? key : key.url;
      const entry = answers.get(url);
      if (!entry || entry.expiresAt <= Date.now()) return undefined;
      if (entry.bytes !== undefined) {
        return new Response(entry.bytes, { status: entry.status, headers: entry.headers });
      }
      const bytes = await entry.response.clone().arrayBuffer();
      return new Response(bytes, { status: entry.response.status, headers: entry.response.headers });
    },
    async put(key: Request | string, response: Response) {
      const url = typeof key === "string" ? key : key.url;
      const ttl = Number((response.headers.get("cache-control") ?? "").split("=")[1]);
      const bytes = await response.arrayBuffer();
      const headers = new Headers(response.headers);
      const status = response.status;
      answers.set(url, {
        ttl,
        expiresAt: Date.now() + ttl * 1000,
        bytes,
        status,
        headers,
        response: new Response(bytes, { status, headers }),
      });
    },
    async delete(key: Request | string) {
      return answers.delete(typeof key === "string" ? key : key.url);
    },
  };
  const env: ProxyBindings & {
    QUESTION_LIMIT: RateLimiter;
    CRAWLER_QUESTION_LIMIT: RateLimiter;
    QUESTION_LAST_GOOD: KvStore;
  } = {
    ENGINE: {
      async fetch(request) {
        if (new URL(request.url).pathname === "/cities") {
          cityRequests.push(request);
          return Response.json(cities);
        }
        requests.push(request);
        const response = await respond(request);
        if (engine.revision) response.headers.set("x-transit-answer-revision", engine.revision);
        if (!response.headers.has("x-transit-cleaning-version")) {
          response.headers.set("x-transit-cleaning-version", String(engine.version));
        }
        return response;
      },
    },
    TRANSIT1_ENGINE_ACCESS_TOKEN: "fixture-token",
    QUESTION_LIMIT: {
      async limit({ key }) {
        visitors.push(key);
        return { success: true };
      },
    },
    CRAWLER_QUESTION_LIMIT: { limit: async () => ({ success: true }) },
    QUESTION_LAST_GOOD: {
      async put(key, value, options) {
        saved.set(key, {
          value: typeof value === "string" ? value : await new Response(value as BodyInit).text(),
          expirationTtl: options?.expirationTtl,
          metadata: options?.metadata ?? null,
        });
      },
      getWithMetadata: (async (key: string, type?: "stream") => {
        const entry = saved.get(key);
        if (!entry) return { value: null, metadata: null };
        return { value: type === "stream" ? new Response(entry.value).body : entry.value, metadata: entry.metadata };
      }) as KvStore["getWithMetadata"],
    },
  };

  function context(overrides: {
    waitUntil?: (promise: Promise<unknown>) => void;
    publicCities?: ReadonlySet<string>;
    defaultCity?: string;
  } = {}): ProxyContext {
    return createProxyContext({
      env,
      cache,
      fetch: (input, init) => fetchHandler(input, init),
      waitUntil: overrides.waitUntil ?? (() => {}),
      publicCities: overrides.publicCities ?? new Set(["demo", "other-city"]),
      defaultCity: overrides.defaultCity,
    });
  }

  async function fetch(path: string, headers: Record<string, string> = {}, method = "GET", bound = false) {
    const tasks: Promise<unknown>[] = [];
    const handler = bound ? serveBoundQuestion : worker.fetch;
    const response = await handler(new Request(`https://data.yesid.dev${path}`, {
      method,
      headers: { origin: "https://transit1.yesid.dev", ...headers },
    }), context({ waitUntil: (task) => { tasks.push(task); } }));
    // A scheduled task can schedule more (a refresh that then writes KV): wait for all of them.
    while (tasks.length) await Promise.all(tasks.splice(0));
    return response;
  }
  return {
    fetch,
    env,
    cache,
    context,
    setFetch(fn: FetchFn) {
      fetchHandler = fn;
    },
    answers,
    saved,
    requests,
    cityRequests,
    cities,
    visitors,
    engine,
  };
}

test("only authenticated warming bypasses visitor admission and fills the public cache", async (t) => {
  const f = fixture(t);
  let visitorAdmissions = 0;
  f.env.QUESTION_LIMIT.limit = async () => {
    visitorAdmissions++;
    return { success: false };
  };
  const warm = (path: string) => path.replace("/v2/", "/v2/internal/warm/");
  const valid = { authorization: "Bearer fixture-token" };

  assert.equal((await f.fetch(warm(MEASURE))).status, 401);
  assert.equal((await f.fetch(warm(MEASURE), { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await f.fetch(warm(MEASURE), valid, "POST")).status, 405);
  assert.equal((await f.fetch(warm(MEASURE.replace("/demo/", "/private/")), valid)).status, 404);
  assert.equal((await f.fetch(warm("/v2/demo/live"), valid)).status, 404);
  assert.equal(f.cityRequests.length + f.requests.length + visitorAdmissions, 0);

  assert.equal((await f.fetch(MEASURE, valid)).status, 503);
  assert.equal(visitorAdmissions, 1);
  assert.deepEqual(await (await f.fetch(warm(MEASURE), valid)).json(), ANSWER);
  assert.equal(f.cityRequests.length, 1);
  assert.equal(f.requests.length, 1);
  assert.equal(at(f.requests, 0).headers.get("x-transit-warm"), "1");
  assert.equal(visitorAdmissions, 1);
  const fromPublicCache = await f.fetch(MEASURE);
  assert.equal(fromPublicCache.headers.get("cache-status"), "Transit; hit");
  assert.deepEqual(await fromPublicCache.json(), ANSWER);
  assert.equal(visitorAdmissions, 1);
});

test("public callers cannot forge x-transit-warm upstream", async (t) => {
  const f = fixture(t);
  const publicResponse = await f.fetch(MEASURE, { "x-transit-warm": "1" });
  assert.equal(publicResponse.status, 200);
  assert.equal(at(f.requests, 0).headers.get("x-transit-warm"), null);

  const warmIndex = await f.fetch("/v2/internal/warm/demo/schedule-index", {
    authorization: "Bearer fixture-token",
  });
  assert.equal(warmIndex.status, 200);
  assert.equal(at(f.requests, 1).headers.get("x-transit-warm"), "1");
});

test("warming is still subject to engine backpressure", async (t) => {
  const f = fixture(t, () => Response.json({ message: "busy" }, {
    status: 503, headers: { "retry-after": "3" },
  }));
  const result = await f.fetch(MEASURE.replace("/v2/", "/v2/internal/warm/"), {
    authorization: "Bearer fixture-token",
  });
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("retry-after"), "3");
  assert.equal(f.visitors.length, 0);
});

test("a concurrent visitor does not inherit a warm request's 503 Retry-After", async (t) => {
  let releaseWarm!: () => void;
  const warmGate = new Promise<void>((resolve) => {
    releaseWarm = resolve;
  });
  let warmStarted!: () => void;
  const warmInFlight = new Promise<void>((resolve) => {
    warmStarted = resolve;
  });
  const f = fixture(t, async (request) => {
    if (request.headers.get("x-transit-warm") === "1") {
      warmStarted();
      await warmGate;
      return Response.json({ message: "busy, try again" }, {
        status: 503, headers: { "retry-after": "2", "x-transit-warm-reason": "visitor_active" },
      });
    }
    return Response.json(ANSWER);
  });

  const warmPromise = f.fetch(MEASURE.replace("/v2/", "/v2/internal/warm/"), {
    authorization: "Bearer fixture-token",
  });
  let warmResponse: Response;
  try {
    await warmInFlight;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const visitorResponse = await Promise.race([
      f.fetch(MEASURE),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("visitor waited on in-flight warm request")),
          500,
        );
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });
    assert.equal(visitorResponse.status, 200);
    assert.deepEqual(await visitorResponse.json(), ANSWER);
  } finally {
    releaseWarm();
    warmResponse = await warmPromise;
  }
  assert.equal(warmResponse.status, 503);
  assert.equal(warmResponse.headers.get("retry-after"), "2");
  assert.equal(warmResponse.headers.get("x-transit-warm-reason"), "visitor_active");
  assert.equal(f.requests.length, 2);
  assert.equal(at(f.requests, 0).headers.get("x-transit-warm"), "1");
  assert.equal(at(f.requests, 1).headers.get("x-transit-warm"), null);
});

test("warm 503 forwards valid x-transit-warm-reason on index reads and omits it on public reads", async (t) => {
  const f = fixture(t, () => Response.json({ message: "busy, try again" }, {
    status: 503,
    headers: { "retry-after": "2", "x-transit-warm-reason": "cooldown" },
  }));
  const warmIndex = await f.fetch("/v2/internal/warm/demo/schedule-index", {
    authorization: "Bearer fixture-token",
  });
  assert.equal(warmIndex.status, 503);
  assert.equal(warmIndex.headers.get("retry-after"), "2");
  assert.equal(warmIndex.headers.get("x-transit-warm-reason"), "cooldown");

  const publicMeasure = await f.fetch(MEASURE);
  assert.equal(publicMeasure.status, 503);
  assert.equal(publicMeasure.headers.get("retry-after"), "2");
  assert.equal(publicMeasure.headers.get("x-transit-warm-reason"), null);
});

test("dated warm reads can finish beyond the public origin timeout", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    timeouts.push(ms);
    // Simulate a 26-second measured origin response without waiting in the test.
    return ms < 26_000 ? AbortSignal.abort() : new AbortController().signal;
  });
  const f = fixture(t, (request) => fetchEngine(request, {
    origin: "https://local-engine.invalid",
    fetch: async (upstream, init) => {
      if (new URL(upstream.url).pathname === "/how-we-measure") return Response.json([]);
      init?.signal?.throwIfAborted();
      return Response.json(ANSWER);
    },
  }));
  const forgedDeadline = { "x-transit-record-deadline": String(now + 100_000) };
  const publicResponse = await f.fetch(MEASURE, forgedDeadline);
  assert.equal(publicResponse.status, 503);
  assert.equal(publicResponse.headers.get("retry-after"), "30");
  assert.equal(at(f.requests, 0).headers.get("x-transit-record-deadline"), null);

  const warmHeaders = { ...forgedDeadline, authorization: "Bearer fixture-token" };
  const warmResponse = await f.fetch(MEASURE.replace("/v2/", "/v2/internal/warm/"), warmHeaders);
  assert.equal(warmResponse.status, 200);
  assert.deepEqual(await warmResponse.json(), ANSWER);
  assert.equal(at(f.requests, 1).headers.get("x-transit-record-deadline"), String(now + 45_000));
  assert.equal((await f.fetch("/v2/internal/warm/how-we-measure", warmHeaders)).status, 200);
  assert.equal(at(f.requests, 2).headers.get("x-transit-record-deadline"), null);
  assert.deepEqual(timeouts, [25_000, 45_000, 45_000, 25_000]);
  assert.equal(f.visitors.length, 1);
});

test("a dated warm read uses the engine Worker's one bounded busy retry", async (t) => {
  const starts: string[] = [];
  const f = fixture(t, (request) => fetchEngine(request, {
    origin: "https://local-engine.invalid",
    fetch: async (upstream) => {
      starts.push(upstream.url);
      return new Response(null, { status: 503, headers: { "retry-after": "0" } });
    },
  }));
  const response = await f.fetch(RANKING.replace("/v2/", "/v2/internal/warm/"), {
    authorization: "Bearer fixture-token",
  });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "0");
  assert.equal(f.requests.length, 1);
  assert.equal(starts.length, 2);
  assert.equal(starts[0], starts[1]);
  assert.equal(f.visitors.length, 0);
});

test("forwards map layer cuts", async (t) => {
  const f = fixture(t, () => Response.json({ state: ["measured"], value: [30] }));
  const period = "/v2/demo/measure?from=2020-01-01&to=2020-01-02&view=map";
  const clear = `${period}&measure=clear_run_time_lost&group=segment`;
  const waits = `${period}&measure=excess_wait_time&group=line_stop`;
  const lines = encodeURIComponent(JSON.stringify(["B", "A", "A"]));
  assert.equal((await f.fetch(`${clear}&lines=${lines}&route_type=03&hour_from=06&hour_to=24`)).status, 200);
  assert.deepEqual(Object.fromEntries(new URL(at(f.requests, -1).url).searchParams), {
    city: "demo", from: "2020-01-01", to: "2020-01-02", view: "map",
    measure: "clear_run_time_lost", group: "segment", lines: '["A","B"]',
    route_type: "3", hour_from: "6", hour_to: "24",
  });
  assert.equal((await f.fetch(`${waits}&stop=12&time_band=evening&direction=0`)).status, 200);
  const forwarded = new URL(at(f.requests, -1).url).searchParams;
  assert.equal(forwarded.get("group"), "line_stop");
  assert.equal(forwarded.get("time_band"), "evening");
  assert.equal(forwarded.get("stop"), "12");
  assert.equal((await f.fetch(`${clear}&hour_from=22&hour_to=7`)).status, 200);
  assert.equal((await f.fetch(`${waits}&hour_from=22&hour_to=7`)).status, 200);
  assert.equal(new URL(at(f.requests, -1).url).searchParams.get("hour_from"), "22");

  const requestCount = f.requests.length;
  assert.equal((await f.fetch(`${clear}&hour_from=6&hour_to=6`)).status, 400);
  assert.equal((await f.fetch(`${clear}&line=A&lines=${lines}`)).status, 400);
  assert.equal((await f.fetch(`${waits}&hour=9&time_band=midday`)).status, 400);
  assert.equal(f.requests.length, requestCount);
});

test("forwards stretch timing layers", async (t) => {
  const f = fixture(t, () => Response.json({ state: ["measured"], value: [12] }));
  const period = "/v2/demo/measure?from=2020-01-01&to=2020-01-30&view=map";
  const lost = `${period}&measure=stretch_time_lost&group=stretch`;
  const speed = `${period}&measure=stretch_clear_run_speed&group=stretch`;
  const lines = encodeURIComponent(JSON.stringify(["B", "A"]));
  assert.equal((await f.fetch(`${lost}&lines=${lines}&direction=1&time_band=evening`)).status, 200);
  assert.deepEqual(Object.fromEntries(new URL(at(f.requests, -1).url).searchParams), {
    city: "demo", from: "2020-01-01", to: "2020-01-30", view: "map",
    measure: "stretch_time_lost", group: "stretch", lines: '["A","B"]',
    direction: "1", time_band: "evening",
  });
  assert.equal((await f.fetch(`${speed}&route_type=3&hour_from=7&hour_to=9`)).status, 200);
  assert.equal((await f.fetch(`${lost}&hour_from=22&hour_to=6`)).status, 200);

  const requestCount = f.requests.length;
  for (const path of [
    `${lost}&stop=12`,
    `${lost}&line=A&lines=${lines}`,
    `${speed}&hour=8&time_band=midday`,
    `${lost}&hour_from=6&hour_to=6`,
    lost.replace("&view=map", ""),
    `${period}&measure=stretch_time_lost&group=segment`,
    `${period}&measure=mean_time_lost&group=stretch`,
  ]) {
    assert.equal((await f.fetch(path)).status, 400, path);
  }
  assert.equal(f.requests.length, requestCount);
});

test("stretch-only repairs bypass old answers while Record keeps shared reuse", async (t) => {
  const measures = ["stretch_timing", "stretch_time_lost", "stretch_clear_run_speed"];
  const answer = (measure: string, passes: number) => ({ measure, passes: [passes], state: ["measured"] });
  const receiptsRevision = "d".repeat(64);
  const headers = {
    "x-transit-days-pending": "0",
    "x-transit-record-receipts": receiptsRevision,
    "server-timing": "engine;dur=300",
  };
  let stretchReceipt = { passes: 30 };
  const f = fixture(t, (request) => {
    const measure = new URL(request.url).searchParams.get("measure") ?? "";
    return Response.json(measures.includes(measure) ? answer(measure, stretchReceipt.passes) : ANSWER, { headers });
  });
  const ordinaryReceipts = { "2020-01-01": "a".repeat(64), "2020-01-02": "b".repeat(64) };
  at(f.cities.providers, 0).record_receipts = ordinaryReceipts;
  f.cities.record_receipts_revision = receiptsRevision;
  const objects = new Map<string, { body: string | ReadableStream | ArrayBuffer | ArrayBufferView; httpMetadata?: { contentType?: string }; uploaded: Date }>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const saved = objects.get(key);
      if (saved) {
        const body = new Response(saved.body as BodyInit).body;
        assert.ok(body);
        return { ...saved, body, json: <T = unknown>() => new Response(saved.body as BodyInit).json() as Promise<T> };
      }
      return null;
    },
    async put(key, body, options) {
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };

  assert.deepEqual(await (await f.fetch(MEASURE)).json(), ANSWER);
  const origin = "https://data.yesid.dev";
  const ordinaryParsed = parseQuestion(new URL(MEASURE, origin));
  assert.ok(ordinaryParsed);
  const ordinaryKey = ordinaryParsed.key;
  const matchedKey = [...f.answers.keys()].find((key) => key.endsWith(ordinaryKey));
  assert.ok(matchedKey);
  const prefix = matchedKey.slice(0, -ordinaryKey.length);
  const paths = measures.map((measure) => `/v2/demo/measure?${WINDOW}&view=map&group=stretch&measure=${measure}`);
  for (const [index, path] of paths.entries()) {
    // A previous Worker could leave a closed answer under the ordinary receipt identity.
    const parsedPath = parseQuestion(new URL(path, origin));
    assert.ok(parsedPath);
    const legacyKey = prefix + parsedPath.key;
    f.answers.set(legacyKey, { expiresAt: Date.now() + 60_000, response: Response.json(answer(at(measures, index), 20)) });
    const first = await f.fetch(path);
    assert.deepEqual(await first.json(), answer(at(measures, index), 30));
    assert.equal(first.headers.get("cache-control"), "no-store");
  }

  // Only the stretch source is published again. The ordinary manifest and both revisions stay put.
  stretchReceipt = { passes: 42 };
  for (const [index, path] of paths.entries()) {
    const repaired = await f.fetch(path);
    assert.match(hdr(repaired, "server-timing"), /src;desc=engine, cache;desc=miss/);
    assert.deepEqual(await repaired.json(), answer(at(measures, index), 42));
  }
  assert.equal(objects.size, 1);
  assert.deepEqual([...f.saved.keys()], ["transit-city-catalog"]);

  f.answers.clear();
  const ordinary = await f.fetch(MEASURE);
  assert.equal(ordinary.headers.get("server-timing"), "src;desc=r2, cache;desc=hit");
  assert.deepEqual(await ordinary.json(), ANSWER);
  assert.equal(f.requests.length, 1 + 2 * measures.length);
});

test("only the bound entrypoint uses the forwarded visitor IP", async (t) => {
  const f = fixture(t);
  const edge = "192.0.2.1";
  const visitor = "192.0.2.2";
  const headers = { "cf-connecting-ip": edge, "x-transit-visitor-ip": visitor };
  await f.fetch(MEASURE, headers);
  await f.fetch(MEASURE + "&line=24", headers, "GET", true);
  await f.fetch(MEASURE + "&line=31", { "cf-connecting-ip": visitor });
  await f.fetch(MEASURE + "&line=32", { "cf-connecting-ip": edge });
  assert.equal(f.visitors.length, 4);
  assert.notEqual(f.visitors[0], f.visitors[1]);
  assert.equal(f.visitors[0], f.visitors[3]);
  assert.equal(f.visitors[1], f.visitors[2]);
  assert.equal(at(f.requests, 1).headers.get("x-transit-visitor-ip"), null);
});

test("forwards Line and Stop Record groups and departure ranking cuts", async (t) => {
  const f = fixture(t);
  for (const question of [
    MEASURE + "&line=24&group=stop",
    MEASURE.replace("measure=on_time", "measure=trips_run") + "&line=24&group=departure",
    MEASURE + "&stop=S1&group=line",
  ]) {
    assert.equal((await f.fetch(question)).status, 200);
  }
  assert.equal(
    (await f.fetch(`/v2/demo/ranking?measure=late&kind=departure&line=24&direction=1&${WINDOW}`)).status,
    200,
  );
  const params = f.requests.map((request) => new URL(request.url).searchParams);
  assert.deepEqual(params.slice(0, 3).map((entry) => entry.get("group")), ["stop", "departure", "line"]);
  assert.equal(at(params, 2).get("stop"), "S1");
  assert.equal(at(params, 3).get("kind"), "departure");
  assert.equal(at(params, 3).get("line"), "24");
  assert.equal(at(params, 3).get("direction"), "1");
});

test("forwards a service-delivered stop and its daily grouping", async (t) => {
  const f = fixture(t);
  for (const group of ["", "&group=day"]) {
    assert.equal(
      (await f.fetch(`/v2/demo/measure?measure=service_delivered&stop=S1&${WINDOW}${group}`)).status,
      200,
    );
  }
  const params = f.requests.map((request) => new URL(request.url).searchParams);
  const period = at(params, 0);
  const daily = at(params, 1);
  assert.equal(period.get("measure"), "service_delivered");
  assert.equal(period.get("stop"), "S1");
  assert.equal(daily.get("stop"), "S1");
  assert.equal(daily.get("group"), "day");
});

test("forwards the fleet and per-vehicle line breakdown through the public route", async (t) => {
  const f = fixture(t, (request) =>
    new URL(request.url).searchParams.get("format") === "csv"
      ? new Response("Ligne,Valeur\n", { headers: { "content-type": "text/csv" } })
      : Response.json(ANSWER));
  assert.equal((await f.fetch(`/v2/demo/measure?measure=vehicle_days_in_service&group=vehicle&${WINDOW}`)).status, 200);
  assert.equal((await f.fetch(`/v2/demo/measure?measure=vehicle_trips_run&vehicle=40061&group=line&format=csv&lang=fr&${WINDOW}`)).status, 200);
  const params = f.requests.map((request) => new URL(request.url).searchParams);
  const fleet = at(params, 0);
  const detail = at(params, 1);
  assert.equal(fleet.get("group"), "vehicle");
  assert.equal(detail.get("group"), "line");
  assert.equal(detail.get("vehicle"), "40061");
  assert.equal(detail.get("format"), "csv");
  assert.equal(detail.get("lang"), "fr");
});

test("forwards the finders' network groups without ranking limits", async (t) => {
  const f = fixture(t);
  for (const question of [
    MEASURE + "&group=line",
    MEASURE.replace("measure=on_time", "measure=trips_run") + "&group=line",
    MEASURE + "&group=stop_id",
  ]) {
    assert.equal((await f.fetch(question)).status, 200);
  }
  const params = f.requests.map((request) => new URL(request.url).searchParams);
  assert.deepEqual(params.map((entry) => [entry.get("measure"), entry.get("group")]), [
    ["on_time", "line"],
    ["trips_run", "line"],
    ["on_time", "stop_id"],
  ]);
  assert.ok(params.every((entry) => !["limit", "line", "stop", "vehicle"].some((key) => entry.has(key))));
});

test("validates and forwards map questions", async (t) => {
  const f = fixture(t, () => Response.json({ state: ["measured"], value: [1] }));
  const base = "/v2/demo/measure?from=2026-10-17&to=2026-10-23";
  assert.equal((await f.fetch(`${base}&view=map&measure=late&group=stop_id`)).status, 200);
  const corridor = `${base}&view=map&measure=mean_time_lost&group=segment`;
  assert.equal((await f.fetch(corridor)).status, 200);
  assert.equal((await f.fetch(`${corridor}&direction=0`)).status, 200);
  assert.equal((await f.fetch(`${corridor}&line=51&direction=0`)).status, 200);
  assert.deepEqual(f.requests.map(({ url }) => new URL(url).searchParams.get("line")), [null, null, null, "51"]);
  assert.ok(f.requests.every(({ url }) => new URL(url).searchParams.get("view") === "map"));
});

test("normalizes map viewing filters and keeps them scoped to map questions", async (t) => {
  const f = fixture(t, () => Response.json({ state: ["measured"], value: [1] }));
  const base = "/v2/demo/measure?from=2026-10-17&to=2026-10-23&measure=late&group=stop_id";
  const lines = encodeURIComponent('["51","24","51"]');
  const filters = `&lines=${lines}&route_type=0&direction=1&hour_from=22&hour_to=06`;
  assert.equal((await f.fetch(`${base}${filters}`)).status, 400);
  assert.equal((await f.fetch(`${base}&view=map&hour_from=7`)).status, 400);
  assert.equal((await f.fetch(`${base}&view=map${filters}`)).status, 200);
  const query = new URL(at(f.requests, 0).url).searchParams;
  assert.equal(query.get("lines"), '["24","51"]');
  assert.equal(query.get("route_type"), "0");
  assert.equal(query.get("direction"), "1");
  assert.equal(query.get("hour_to"), "6");
});

test("preserves a network corridor refusal from an engine without complete clean facts", async (t) => {
  const payload = { reason: "segment_runs_missing", message: "Clean segment runs are unavailable" };
  const f = fixture(t, () => Response.json(payload, { status: 409 }));
  const result = await f.fetch(
    "/v2/demo/measure?from=2026-10-17&to=2026-10-23&view=map&measure=mean_time_lost&group=segment",
  );
  assert.equal(result.status, 409);
  assert.deepEqual(await result.json(), payload);
});

test("keeps an invalid network corridor question a client error", async (t) => {
  const f = fixture(t, () => Response.json({ message: "invalid date range" }, { status: 400 }));
  const result = await f.fetch(
    "/v2/demo/measure?from=2026-10-17&to=2026-10-23&view=map&measure=mean_time_lost&group=segment",
  );
  assert.equal(result.status, 400);
});

test("rejects invalid questions before spending an engine slot or visitor budget", async (t) => {
  const f = fixture(t);
  for (const path of [
    MEASURE.replace("2020-01-01", "2020-02-30"),
    MEASURE.replace("2020-01-01", "20200101"),
    MEASURE.replace("2020-01-01", "0000-01-01"),
    MEASURE.replace("2020-01-02", "2019-12-31"),
    MEASURE.replace("2020-01-02", "2021-02-04"),
    MEASURE.replace("measure=on_time&", ""),
    MEASURE + "&measure=late",
    MEASURE + "&debug=1",
    MEASURE + "&city=demo",
    MEASURE + "&direction=2",
    MEASURE + "&departure=25:30:00",
    MEASURE + "&line=1&direction=0&departure=25:61:00",
    MEASURE + "&line=%20X",
    MEASURE + "&stop=",
    MEASURE + "&stop=%C3",
    MEASURE + "&stop=%FF",
    MEASURE + "&from_stop=%20A&to_stop=B",
    MEASURE + "&hour=24",
    MEASURE + "&day_type=holiday",
    MEASURE + "&group=month",
    MEASURE + "&vehicle=43%00",
    MEASURE + "&effect=%20DETOUR",
    MEASURE + "&format=xml",
    MEASURE + "&lang=es",
    RANKING + "&limit=0",
    RANKING + "&limit=501",
    RANKING + "&limit=1e2",
    RANKING + "&class=frequent",
    RANKING.replace("kind=line", "kind=stop") + "&class=all",
    RANKING.replace("kind=line", "kind=trip"),
    RANKING + "&group=day",
    RANKING + "&direction=2",
    HEALTH + "&line=1",
    "/v2/how-we-measure?format=csv",
  ]) {
    assert.equal((await f.fetch(path)).status, 400, path);
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.visitors.length, 0);
  assert.equal((await f.fetch(HEALTH.replace("2020-01-02", "2021-02-03"))).status, 200);
});

test("canonical questions reuse the versioned edge answer and bypass the engine and limiter", async (t) => {
  const f = fixture(t);
  const first = await f.fetch(MEASURE + "&hour=07&format=json&lang=fr&line=A%2FB");
  assert.equal(first.headers.get("access-control-allow-origin"), "*");
  assert.equal(first.headers.get("cache-status"), null);
  assert.match(hdr(first, "server-timing"), /^src;desc=engine, cache;desc=miss, upstream;dur=[\d.]+$/);
  assert.deepEqual(await first.json(), ANSWER);
  const second = await f.fetch(
    "/v2/demo/measure?line=A%2fB&to=2020-01-02&hour=7&measure=on_time&from=2020-01-01",
  );
  assert.deepEqual(await second.json(), ANSWER);
  assert.equal(second.headers.get("cache-status"), "Transit; hit");
  assert.equal(second.headers.get("server-timing"), "src;desc=edge, cache;desc=hit");
  assert.equal(f.requests.length, 1);
  assert.equal(f.visitors.length, 1);
  const forwarded = at(f.requests, 0);
  assert.equal(forwarded.headers.get("authorization"), "Bearer fixture-token");
  assert.equal(forwarded.headers.get("origin"), null);
  const upstream = new URL(forwarded.url);
  assert.equal(upstream.pathname, "/measure");
  assert.deepEqual(Object.fromEntries(upstream.searchParams), {
    city: "demo", from: "2020-01-01", hour: "7", line: "A/B", measure: "on_time", to: "2020-01-02",
  });
  const foundMeasure = [...f.answers].find(([key]) => key.includes("/measure?"));
  assert.ok(foundMeasure);
  const [key, entry] = foundMeasure;
  assert.match(key, /\/6\/0123456789abcdef\/demo\/measure\?from=2020-01-01&hour=7&line=A%2FB&measure=on_time&to=2020-01-02$/);
  assert.equal(entry.ttl, 604800);
});

test("forwards only engine and queue durations from a new engine", async (t) => {
  const f = fixture(t, () => Response.json(ANSWER, {
    headers: {
      "x-transit-days-pending": "0",
      "server-timing": 'queue;dur=17.04, engine;dur=300.01, visitor;desc="private", engine;desc="private"',
    },
  }));
  const response = await f.fetch(MEASURE, {}, "GET", true);
  assert.match(hdr(response, "server-timing"),
    /^src;desc=engine, cache;desc=miss, upstream;dur=[\d.]+, queue;dur=17\.04, engine;dur=300\.01$/);
  assert.deepEqual(await response.json(), ANSWER);
});

test("a refreshed catalog separates answers by cleaning version and engine revision", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let value = 1;
  const f = fixture(t, () => Response.json({ value }, {
    headers: { "x-transit-days-pending": "0" },
  }));
  await f.fetch(MEASURE);
  f.cities.answer_revision = f.engine.revision = NEXT_REVISION;
  t.mock.timers.tick(31_000);
  value = 2;
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), { value: 2 });
  f.cities.cleaning_version = f.engine.version = 7;
  t.mock.timers.tick(31_000);
  value = 3;
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), { value: 3 });
  assert.equal(f.requests.length, 3);
});

test("answers with a mismatched or missing engine revision are never stored", async (t) => {
  const f = fixture(t);
  for (const revision of [NEXT_REVISION, null]) {
    f.engine.revision = revision;
    assert.deepEqual(await (await f.fetch(MEASURE)).json(), ANSWER);
    assert.ok(![...f.answers.keys()].some((key) => key.includes("/measure?")));
    assert.ok(![...f.saved.values()].some(({ metadata }) => metadata?.contentType));
  }
  assert.equal(f.requests.length, 2);
});

test("an unknown catalog revision allows answers without storing them", async (t) => {
  const f = fixture(t);
  delete f.cities.answer_revision;
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), ANSWER);
  assert.ok(![...f.answers.keys()].some((key) => key.includes("/measure?")));
  assert.ok(![...f.saved.values()].some(({ metadata }) => metadata?.contentType));
  let supportsPublicCityCheck = true;
  assert.ok(f.env.ENGINE);
  f.env.ENGINE.fetch = async (request) => {
    if (new URL(request.url).pathname === "/cities") throw new Error("catalog offline");
    assert.equal(request.headers.get("x-transit-require-public-city"), "1");
    return Response.json(ANSWER, {
      headers: supportsPublicCityCheck ? { "x-transit-answer-revision": REVISION } : {},
    });
  };
  f.answers.clear();
  f.saved.clear();
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), ANSWER);
  assert.equal(f.answers.size, 0);
  assert.equal(f.saved.size, 0);
  supportsPublicCityCheck = false;
  assert.equal((await f.fetch(MEASURE)).status, 503);
});

test("last-good answers are scoped to the catalog cleaning version and answer revision", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let offline = false;
  const f = fixture(t, () => offline
    ? new Response(null, { status: 500 })
    : Response.json(ANSWER, { headers: { "server-timing": "engine;dur=300" } }));
  await f.fetch(MEASURE);
  offline = true;
  f.answers.clear();
  assert.equal((await f.fetch(MEASURE)).headers.get("x-transit-answer"), "last-good");
  f.cities.answer_revision = NEXT_REVISION;
  t.mock.timers.tick(31_000);
  assert.equal((await f.fetch(MEASURE)).headers.get("x-transit-answer"), "last-good");
  assert.equal((await f.fetch(MEASURE)).status, 503);
  f.cities.answer_revision = REVISION;
  f.cities.cleaning_version = 7;
  t.mock.timers.tick(31_000);
  // A foreground catalogue refresh is visible immediately after a mirror copy.
  await f.fetch("/v2/cities", { "cache-control": "no-cache" });
  assert.equal((await f.fetch(MEASURE)).status, 503);
});

test("ranking and health pass the approved parameters to their engine routes", async (t) => {
  const rank = { rows: [], state_text: ANSWER.state_text, evidence: ANSWER.evidence };
  const health = { cleaning_version: "6", days: [] };
  const f = fixture(t, (request) => Response.json(request.url.includes("/ranking?") ? rank : health));
  assert.deepEqual(await (await f.fetch(RANKING + "&class=003:frequent&limit=050")).json(), rank);
  assert.deepEqual(await (await f.fetch(HEALTH)).json(), health);
  const urls = f.requests.map((request) => new URL(request.url));
  const ranking = at(urls, 0);
  const dataHealth = at(urls, 1);
  assert.equal(ranking.pathname, "/ranking");
  assert.equal(ranking.searchParams.get("class"), "003:frequent");
  assert.equal(ranking.searchParams.get("limit"), "50");
  assert.equal(dataHealth.pathname, "/data-health");
  assert.equal(dataHealth.searchParams.get("city"), "demo");
  assert.match([...f.answers.keys()].find((key) => key.includes("/data-health?")) ?? "", /\/6\//);
});

test("today in the provider timezone gets a short TTL even after UTC midnight", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2020-01-03T01:30:00Z") });
  const f = fixture(t);
  await f.fetch(MEASURE);
  assert.equal([...f.answers].find(([key]) => key.includes("/measure?"))?.[1].ttl, 30);
  t.mock.timers.tick(31_000);
  await f.fetch(MEASURE);
  assert.equal(f.requests.length, 2);
});

test("forwards series, vehicle, alert and corridor cuts and localized ranking CSV", async (t) => {
  const f = fixture(t, (request) => {
    return new URL(request.url).searchParams.get("format") === "csv"
      ? new Response("classe,valeur\n", { headers: { "content-type": "text/csv" } })
      : Response.json(ANSWER);
  });
  await f.fetch(MEASURE + "&group=weekday_hour");
  await f.fetch(MEASURE.replace("on_time", "vehicles") + "&vehicle=45%2F68");
  await f.fetch(MEASURE.replace("on_time", "alert_counts") + "&effect=DETOUR&cause=CONSTRUCTION");
  const csv = await f.fetch(
    `/v2/demo/ranking?measure=mean_time_lost&kind=line&${WINDOW}` +
      "&line=123&direction=1&hour=07&day_type=weekday&format=csv&lang=fr",
  );
  assert.equal(await csv.text(), "classe,valeur\n");
  const corridor = `/v2/demo/ranking?measure=median_time_lost&kind=segment&${WINDOW}`;
  assert.equal((await f.fetch(corridor + "&from_stop=A%2F1&to_stop=B")).status, 200);
  assert.equal(f.requests.length, 5);
  const allParams = f.requests.map(
    (req) => new URL(req.url).searchParams,
  );
  const series = at(allParams, 0);
  const vehicle = at(allParams, 1);
  const alerts = at(allParams, 2);
  const ranking = at(allParams, 3);
  const segment = at(allParams, 4);
  assert.equal(series.get("group"), "weekday_hour");
  assert.equal(vehicle.get("vehicle"), "45/68");
  assert.deepEqual([alerts.get("effect"), alerts.get("cause")], ["DETOUR", "CONSTRUCTION"]);
  assert.deepEqual(
    ["line", "direction", "hour", "day_type", "format", "lang"].map((name) => ranking.get(name)),
    ["123", "1", "7", "weekday", "csv", "fr"],
  );
  assert.deepEqual(
    ["kind", "from_stop", "to_stop"].map((name) => segment.get(name)),
    ["segment", "A/1", "B"],
  );
});

for (const path of [MEASURE, RANKING + "&format=csv", HEALTH]) {
  test(`a closed window gets the long TTL only after the engine confirms settlement (${path})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2020-01-03T14:00:00Z") });
    const csv = path.includes("format=csv");
    let pending: string | undefined;
    const f = fixture(t, () => {
      const headers: Record<string, string> = {
        "content-type": csv ? "text/csv" : "application/json",
        "x-transit-cleaning-version": "6",
      };
      if (pending !== undefined) headers["x-transit-days-pending"] = pending;
      return new Response(csv ? "measure,value\n" : JSON.stringify(ANSWER), { headers });
    });
    const stages: Array<[string | undefined, number]> = [[undefined, 30], ["1", 30], ["0", 604800]];
    for (const [readiness, ttl] of stages) {
      pending = readiness;
      assert.equal((await f.fetch(path)).status, 200);
      assert.equal([...f.answers].find(([key]) => key.includes("/demo/"))?.[1].ttl, ttl);
      t.mock.timers.tick(31_000);
    }
    await f.fetch(path);
    assert.equal(f.requests.length, 3);
  });
}

test("cache eviction and upstream failures return the same question's saved answer", async (t) => {
  let result = "good";
  const exactJson = '{"value":9007199254740993,"state_text":{"en":"Measured","fr":"Mesuré"},"evidence":{}}';
  const f = fixture(t, () => {
    if (result === "throw") throw new Error("service unavailable");
    if (result === "http") return new Response(null, { status: 500 });
    return new Response(exactJson, {
      headers: { "content-type": "application/json", "server-timing": "engine;dur=300" },
    });
  });
  assert.equal(await (await f.fetch(MEASURE)).text(), exactJson);
  assert.equal([...f.saved.values()].find(({ value }) => value === exactJson)?.expirationTtl, LAST_GOOD_TTL);
  f.answers.clear();
  assert.ok(f.env.ENGINE);
  const fetchEngine = f.env.ENGINE.fetch;
  f.env.ENGINE.fetch = async (request) => {
    if (new URL(request.url).pathname === "/cities") throw new Error("catalog offline");
    return fetchEngine(request);
  };
  for (const failure of ["throw", "http"]) {
    result = failure;
    const response = await f.fetch(MEASURE);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-transit-answer"), "last-good");
    assert.equal(response.headers.get("server-timing"), "src;desc=kv, cache;desc=stale");
    assert.match(hdr(response, "access-control-expose-headers"), /X-Transit-Answer/);
    assert.match(hdr(response, "access-control-expose-headers"), /\bDate\b/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), `{"stale":true,${exactJson.slice(1)}`);
    assert.ok(![...f.answers.keys()].some((key) => key.includes("/measure?")));
  }
  assert.equal((await f.fetch(MEASURE + "&line=1")).status, 503);
});

test("the engine owns the CSV and bilingual registry representations", async (t) => {
  const csv = "Mesure,Valeur\r\nPonctualité,0\r\n";
  let offline = false;
  const methods = [{ id: "on_time", text: { en: { unit: "Share" }, fr: { unit: "Part" } } }];
  const f = fixture(t, (request) => {
    if (offline) throw new Error("unavailable");
    const { pathname, search, searchParams } = new URL(request.url);
    if (pathname === "/how-we-measure") {
      assert.equal(search, "");
      return Response.json(methods);
    }
    assert.equal(searchParams.get("format"), "csv");
    assert.equal(searchParams.get("lang"), "fr");
    return new Response(csv, { headers: {
      "content-type": "text/csv; charset=utf-8",
      "x-transit-cleaning-version": "6",
      "server-timing": "engine;dur=300",
    } });
  });
  const exportPath = MEASURE + "&format=csv&lang=fr";
  const catalogPath = "/v2/how-we-measure?lang=fr";
  assert.equal(await (await f.fetch(exportPath)).text(), csv);
  assert.match([...f.answers.keys()].find((key) => key.includes("/measure?")) ?? "", /\/6\//);
  assert.deepEqual(await (await f.fetch(catalogPath)).json(), methods);
  offline = true;
  f.answers.clear();
  const stale = await f.fetch(exportPath);
  assert.equal(stale.headers.get("x-transit-answer"), "last-good");
  assert.equal(await stale.text(), csv);
  const savedCatalog = await f.fetch(catalogPath);
  assert.equal(savedCatalog.headers.get("server-timing"), "src;desc=kv, cache;desc=hit");
  assert.deepEqual(await savedCatalog.json(), methods);
});

test("engine busy keeps Retry-After even with a last good answer", async (t) => {
  let overloaded = false;
  const f = fixture(t, () => overloaded
    ? Response.json({ message: "busy, try again" }, { status: 503, headers: { "retry-after": "3" } })
    : Response.json(ANSWER));
  await f.fetch(MEASURE);
  f.answers.clear();
  overloaded = true;
  const response = await f.fetch(MEASURE);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "3");
  assert.equal(response.headers.get("x-transit-answer"), null);
  assert.deepEqual(await response.json(), { message: "busy, try again" });
});

test("after the Engine refuses a question, crawlers wait a few seconds and people keep asking", async (t) => {
  let now = Date.parse("2026-12-17T18:00:00Z");
  t.mock.method(Date, "now", () => now);
  let overloaded = false;
  const f = fixture(t, () => overloaded
    ? Response.json({ message: "busy, try again" }, {
      status: 503, headers: { "retry-after": "1", "x-transit-busy-reason": "full" },
    })
    // Slow enough to be kept as the last good answer.
    : Response.json(ANSWER, { headers: { "server-timing": "engine;dur=400" } }));
  await f.fetch(MEASURE);
  f.answers.clear();
  overloaded = true;

  const refused = await f.fetch(MEASURE);
  assert.equal(refused.status, 503);
  assert.equal(f.requests.length, 2);

  // While held back: a kept answer is served as last good, to anyone, without asking the Engine.
  const kept = await f.fetch(MEASURE);
  assert.equal(kept.status, 200);
  assert.equal(kept.headers.get("x-transit-answer"), "last-good");
  assert.equal(f.requests.length, 2);

  // Without a kept answer a crawler gets a quick busy.
  const crawl = () => f.fetch(RANKING, {
    "x-transit-crawler": "1", "x-transit-record-deadline": String(now + 10_000),
  }, "GET", true);
  const held = await crawl();
  assert.equal(held.status, 503);
  assert.equal(held.headers.get("retry-after"), String(SHED_SECONDS));
  assert.match(held.headers.get("server-timing") ?? "", /src;desc=shed/);
  // Other isolates of the location see the pause through the edge cache.
  resetShedding();
  assert.equal((await crawl()).status, 503);
  assert.equal(f.requests.length, 2);

  // A person asks the Engine, which has room again.
  overloaded = false;
  const person = await f.fetch(RANKING, { "x-transit-record-deadline": String(now + 10_000) }, "GET", true);
  assert.equal(person.status, 200);
  assert.equal(f.requests.length, 3);
  assert.equal(at(f.requests, 2).headers.get("x-transit-crawler"), null);

  now += SHED_SECONDS * 1000;
  f.answers.clear();
  assert.equal((await crawl()).status, 200);
  assert.equal(f.requests.length, 4);
  assert.equal(at(f.requests, 3).headers.get("x-transit-crawler"), "1");
});

test("a public caller is a crawler only when Cloudflare says so", async (t) => {
  let full = true;
  const f = fixture(t, () => full
    ? Response.json({ message: "busy, try again" }, {
      status: 503, headers: { "retry-after": "1", "x-transit-busy-reason": "full" },
    })
    : Response.json(ANSWER));
  const verified = async () => {
    const request = Object.assign(new Request(`https://data.yesid.dev${RANKING}`), {
      cf: { verifiedBotCategory: "Search Engine Crawler" },
    });
    return worker.fetch(request, f.context());
  };
  assert.equal((await verified()).status, 503);
  assert.equal(at(f.requests, 0).headers.get("x-transit-crawler"), "1");

  // The verified crawler waits out the pause; a caller who only claims to be one asks as a person.
  full = false;
  const held = await verified();
  assert.equal(held.headers.get("retry-after"), String(SHED_SECONDS));
  assert.match(held.headers.get("server-timing") ?? "", /src;desc=shed/);
  assert.equal(f.requests.length, 1);
  assert.equal((await f.fetch(MEASURE, { "x-transit-crawler": "1" })).status, 200);
  assert.equal(f.requests.length, 2);
  assert.equal(at(f.requests, 1).headers.get("x-transit-crawler"), null);
});

test("during the pause a person asks the Engine when no kept answer can be read", async (t) => {
  const f = fixture(t);
  startShedding(f.cache, "https://data.yesid.dev", null);
  assert.equal((await f.fetch(MEASURE)).status, 200);
  assert.equal(f.requests.length, 1);

  f.env.QUESTION_LAST_GOOD!.getWithMetadata = async () => { throw new Error("KV is down"); };
  assert.equal((await f.fetch(RANKING)).status, 200);
  assert.equal(f.requests.length, 2);
});

test("only the Engine's full line holds the location back", async (t) => {
  let reply = () => Response.json({ message: "busy, try again" }, {
    status: 503, headers: { "retry-after": "2", "x-transit-warm-reason": "lane_busy" },
  });
  const f = fixture(t, () => reply());
  // A refused warm question is the warmer yielding, not overload.
  await f.fetch(MEASURE.replace("/v2/", "/v2/internal/warm/"), { authorization: "Bearer fixture-token" });
  reply = () => Response.json(ANSWER);
  assert.equal((await f.fetch(RANKING)).status, 200);
  assert.equal(f.requests.length, 2);

  // A question still running, a short memory or an unreachable origin is busy without a full line.
  f.answers.clear();
  reply = () => Response.json({ message: "busy, try again" }, { status: 503, headers: { "retry-after": "15" } });
  assert.equal((await f.fetch(HEALTH)).status, 503);
  assert.equal((await f.fetch(HEALTH)).status, 503);
  assert.equal(f.requests.length, 4);
});

test("warm-up asks the Engine itself while the location holds back, even beside a visitor", async (t) => {
  const now = Date.parse("2026-12-17T18:00:00Z");
  t.mock.method(Date, "now", () => now);
  const f = fixture(t, (request) => request.headers.get("x-transit-warm") === "1"
    ? Response.json(ANSWER, { headers: { "server-timing": "engine;dur=400" } })
    : Response.json({ message: "busy, try again" }, {
      status: 503, headers: { "retry-after": "1", "x-transit-busy-reason": "full" },
    }));
  assert.equal((await f.fetch(RANKING)).status, 503);
  assert.equal(f.requests.length, 1);

  // A visitor's question is held back; while it reads the shared pause, warm-up asks the same one.
  resetShedding();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let paused!: () => void;
  const pauseRead = new Promise<void>((resolve) => { paused = resolve; });
  const match = f.cache.match.bind(f.cache);
  f.cache.match = async (key) => {
    if ((typeof key === "string" ? key : key.url).includes("__transit_engine_shed")) {
      paused();
      await gate;
    }
    return match(key);
  };
  const visitor = f.fetch(MEASURE);
  await pauseRead;
  // Warm-up never waits on the visitor's Engine call: it asks for itself and finishes first.
  const warmed = await f.fetch(MEASURE.replace("/v2/", "/v2/internal/warm/"), { authorization: "Bearer fixture-token" });
  assert.equal(warmed.status, 200);
  assert.deepEqual(await warmed.json(), ANSWER);
  release();
  // The held-back visitor skips the Engine and answers from the copy warm-up just kept.
  const held = await visitor;
  assert.equal(held.status, 200);
  assert.equal(held.headers.get("x-transit-answer"), "last-good");
  assert.deepEqual(await held.json(), { stale: true, ...ANSWER });
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1]?.headers.get("x-transit-warm"), "1");
});

test("a bound record read retries engine contention under its original admission", async (t) => {
  let attempts = 0;
  const f = fixture(t, (request) => fetchEngine(request, {
    origin: "https://local-engine.invalid",
    fetch: async () => ++attempts === 1
      ? new Response(null, { status: 503, headers: { "retry-after": "0" } })
      : Response.json(ANSWER),
  }));
  let admissions = 0;
  f.env.QUESTION_LIMIT.limit = async () => ({ success: ++admissions === 1 });
  const response = await f.fetch(MEASURE, {
    "x-transit-record-deadline": String(Date.now() + 10_000),
  }, "GET", true);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), ANSWER);
  assert.equal(f.requests.length, 1);
  assert.equal(attempts, 2);
  assert.equal(admissions, 1);
  const cached = await f.fetch(MEASURE, {
    "x-transit-record-deadline": String(Date.now() + 10_000),
  }, "GET", true);
  assert.equal(cached.headers.get("cache-status"), "Transit; hit");
  assert.equal(attempts, 2);
  assert.equal(admissions, 1);
});

test("public callers cannot opt in to retries and short record budgets are respected", async (t) => {
  const f = fixture(t, () =>
    new Response(null, { status: 503, headers: { "retry-after": "2" } }));
  const headers = { "x-transit-record-deadline": String(Date.now() + 10_000) };
  assert.equal((await f.fetch(MEASURE, headers)).status, 503);
  assert.equal(f.requests.length, 1);
  const short = { "x-transit-record-deadline": String(Date.now() + 1_000) };
  assert.equal((await f.fetch(MEASURE, short, "GET", true)).status, 503);
  assert.equal(f.requests.length, 2);
});

test("rate limiting keys on hashed client IP and only runs for cache misses", async (t) => {
  const f = fixture(t);
  const config = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8");
  const limit = Number(config.match(/simple = \{ limit = (\d+), period = 60 \}/)?.[1]);
  // Three Line records of 16 questions, each on two periods, plus the catalog and timetable reads.
  assert.ok(limit >= 3 * 2 * 16 + 4);
  const counts = new Map();
  f.env.QUESTION_LIMIT.limit = async ({ key }) => {
    assert.match(key, /^[a-f0-9]{64}$/);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return { success: counts.get(key) <= limit };
  };
  const ip = { "cf-connecting-ip": "192.0.2.1" };
  for (let question = 1; question <= limit; question += 1) {
    assert.equal((await f.fetch(MEASURE + "&line=" + question, ip)).status, 200);
  }
  assert.equal((await f.fetch(MEASURE + "&line=1", ip)).status, 200);
  const next = MEASURE + "&line=" + (limit + 1);
  const rejected = await f.fetch(next, ip);
  assert.equal(rejected.status, 503);
  assert.equal(rejected.headers.get("retry-after"), "60");
  assert.deepEqual(await rejected.json(), { message: "busy, try again" });
  assert.equal(f.requests.length, limit);
  assert.equal((await f.fetch(next, { "cf-connecting-ip": "192.0.2.2" })).status, 200);
  assert.equal(counts.size, 2);
});

test("a verified crawler and the people behind the same address never use up each other's limit", async (t) => {
  const f = fixture(t);
  const config = readFileSync(resolve(import.meta.dirname, "../wrangler.toml"), "utf8");
  const limitOf = (name: string) =>
    Number(config.match(new RegExp(`name = "${name}"\\n[^[]*?limit = (\\d+)`))?.[1]);
  // Twenty people who open two pages a minute ask 190 new questions. A crawler's burst of 450 stays cut.
  assert.ok(limitOf("QUESTION_LIMIT") > 190);
  assert.ok(limitOf("CRAWLER_QUESTION_LIMIT") < 450);
  assert.ok(limitOf("CRAWLER_QUESTION_LIMIT") <= limitOf("QUESTION_LIMIT"));

  const asked: string[] = [];
  const full = new Set<string>();
  const limiter = (name: string): RateLimiter => ({
    async limit() {
      asked.push(name);
      return { success: !full.has(name) };
    },
  });
  f.env.QUESTION_LIMIT = limiter("people");
  f.env.CRAWLER_QUESTION_LIMIT = limiter("crawlers");
  const ip = "192.0.2.1";
  let line = 0;
  const page = async (crawler: boolean) => (await f.fetch(`${MEASURE}&line=${++line}`, {
    "x-transit-visitor-ip": ip, ...(crawler && { "x-transit-crawler": "1" }),
  }, "GET", true)).status;

  full.add("crawlers");
  assert.equal(await page(true), 503);
  assert.equal(await page(false), 200);
  full.clear();
  full.add("people");
  assert.equal(await page(true), 200);
  assert.equal(await page(false), 503);
  assert.deepEqual(asked, ["crawlers", "people", "crawlers", "people"]);

  // A direct caller who only claims to be a crawler is counted with people; one that Cloudflare verified is not.
  asked.length = 0;
  const claims = { "cf-connecting-ip": ip, "x-transit-crawler": "1", "user-agent": "Googlebot/2.1" };
  assert.equal((await f.fetch(`${MEASURE}&line=claims`, claims)).status, 503);
  const verified = Object.assign(new Request(`https://data.yesid.dev${MEASURE}&line=verified`, {
    headers: { "cf-connecting-ip": ip },
  }), { cf: { verifiedBotCategory: "Search Engine Crawler" } });
  assert.equal((await worker.fetch(verified, f.context())).status, 200);
  assert.deepEqual(asked, ["people", "crawlers"]);
});

test("question rate keys are secret-derived, rotate at UTC midnight and share an anonymous fallback", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T23:59:59Z") });
  const keys: string[] = [];
  const env: ProxyBindings = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "fixture-engine-secret",
    QUESTION_LIMIT: { async limit({ key }) { keys.push(key); return { success: true }; } },
  };
  const ip = "192.0.2.1";
  assert.equal(await admit(env, ip), null);
  assert.equal(await admit(env, ip), null);
  assert.equal(keys[0], keys[1]);
  assert.match(at(keys, 0), /^[a-f0-9]{64}$/);
  const plain = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(ip));
  assert.notEqual(keys[0], Buffer.from(plain).toString("hex"));
  t.mock.timers.tick(1000);
  assert.equal(await admit(env, ip), null);
  assert.notEqual(keys[0], keys[2]);
  delete env.TRANSIT1_ENGINE_ACCESS_TOKEN;
  assert.equal(await admit(env, ip), null);
  assert.equal(await admit(env, "192.0.2.2"), null);
  assert.deepEqual(keys.slice(3), ["shared", "shared"]);
});

test("one request's rate-limit refusal is decided once and handed out as a separate copy per caller", async () => {
  let checks = 0;
  const env: ProxyBindings = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "fixture-engine-secret",
    QUESTION_LIMIT: { async limit() { checks += 1; return { success: false }; } },
  };
  const authorize = admitOnce(env, "192.0.2.1");
  const first = await authorize();
  const second = await authorize();
  assert.ok(first && second);
  assert.notEqual(first, second);
  assert.equal(checks, 1);
  await first.body?.cancel();
  assert.equal(second.bodyUsed, false);
  assert.equal(second.status, 503);
  assert.deepEqual(await second.json(), { message: "busy, try again" });
  assert.equal(await admitOnce({ ...env, QUESTION_LIMIT: { async limit() { return { success: true }; } } }, null)(), null);
});

test("a refused background catalogue refresh leaves the visitor's own refusal readable", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T12:00:00Z") });
  const f = fixture(t);
  assert.equal((await f.fetch("/v2/cities")).status, 200);
  // The catalogue is now stale, so the next question refreshes it in the background under the same refusal.
  t.mock.timers.tick(31_000);
  f.env.QUESTION_LIMIT = { async limit() { return { success: false }; } };
  const refused = await f.fetch(`${MEASURE}&line=refused`);
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get("retry-after"), "60");
  assert.deepEqual(await refused.json(), { message: "busy, try again" });
});

test("missing binding and unknown registry measures get honest responses", async (t) => {
  const f = fixture(t, () => Response.json({ message: "unknown measure" }, { status: 400 }));
  assert.equal((await f.fetch(MEASURE)).status, 400);
  assert.ok(![...f.saved.values()].some(({ metadata }) => metadata?.contentType));
  delete f.env.ENGINE;
  const unavailable = await f.fetch(MEASURE);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { message: "engine not configured" });
  assert.equal((await f.fetch(MEASURE, {}, "HEAD")).status, 405);
  const preflight = await f.fetch(MEASURE, {}, "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, OPTIONS");
});

test("delay distribution validates its cuts and forwards them", async (t) => {
  const distribution = `/v2/demo/measure?measure=delay_distribution&${WINDOW}`;
  const answer = { measure: "delay_distribution", group: "delay_minute", cells: [] };
  const f = fixture(t, (request) => {
    const params = new URL(request.url).searchParams;
    if (params.get("measure") !== "delay_distribution") return Response.json(ANSWER);
    assert.equal(params.get("line"), "24");
    assert.equal(params.get("direction"), "1");
    assert.equal(params.get("stop"), "S1");
    assert.equal(params.get("hour"), "7");
    assert.equal(params.get("day_type"), "weekday");
    return Response.json(answer);
  });
  for (const path of [
    distribution + "&group=day",
    distribution + "&direction=2",
    distribution + "&vehicle=1",
    distribution + "&effect=DETOUR",
    distribution + "&departure=07:00:00",
    distribution.replace("/measure?", "/ranking?kind=line&"),
  ]) assert.equal((await f.fetch(path)).status, 400);
  assert.equal(f.requests.length, 0);
  assert.equal((await f.fetch(MEASURE)).status, 200);
  const response = await f.fetch(distribution + "&line=24&direction=1&stop=S1&hour=07&day_type=weekday");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), answer);
});


test("serves and caches the search index with the normal limit and no v1 catalog", async (t) => {
  const body = { schedule: null, vehicles: null, vehicle_state: "not_tracked" };
  const harness = fixture(t, (request) => {
    assert.equal(new URL(request.url).pathname, "/search-index");
    assert.equal(new URL(request.url).search, "?city=demo");
    return Response.json(body);
  });
  for (const path of [
    "/v2/demo/search-index?q=private-term",
    "/v2/%2e%2e%2fdemo/search-index",
  ]) assert.equal((await harness.fetch(path)).status, 400);
  assert.equal((await harness.fetch("/v2/demo/search-index", {}, "POST")).status, 405);
  for (let i = 0; i < 2; i += 1) {
    const response = await harness.fetch("/v2/demo/search-index");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), body);
  }
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.visitors.length, 1);
});

test("the city endpoint and dated questions share the declaration catalog", async (t) => {
  const f = fixture(t);
  at(f.cities.providers, 0).name_separators = {
    ends: "<>",
    languages: "~",
    language_order: ["en", "fr"],
  };
  assert.equal((await f.fetch("/v2/cities?city=demo")).status, 400);
  assert.equal(f.cityRequests.length, 0);
  assert.deepEqual(await (await f.fetch("/v2/cities")).json(), {
    ...f.cities,
    providers: f.cities.providers.map((provider) => ({ ...provider, basemap_v2_url: null })),
  });
  assert.equal((await f.fetch(MEASURE.replace("/demo/", "/private/"))).status, 400);
  assert.equal(f.requests.length, 0);
  assert.equal(f.cityRequests.length, 1);
  assert.equal(at(f.cityRequests, 0).headers.get("authorization"), "Bearer fixture-token");
  assert.equal((await f.fetch(MEASURE)).status, 200);
});

test("fresh and cached public catalogs expose only canonical v2 basemap URLs", async (t) => {
  const f = fixture(t);
  const parsed = parsePublicCityCatalog(JSON.stringify({
    default_provider: "stm",
    providers: [
      { id: "stm", timezone: "America/Toronto", basemap_url: "/data/v1/stm/static/basemap/montreal.pmtiles" },
      { id: "octranspo", timezone: "America/Toronto", basemap_url: "/data/v1/octranspo/static/basemap/ottawa.pmtiles" },
      { id: "other-city", timezone: "Europe/Paris", basemap_url: "/data/v1/stm/static/basemap/montreal.pmtiles" },
    ],
  }))!;
  f.cities.default_provider = parsed.default_provider;
  f.cities.providers = parsed.providers;
  const expected = JSON.parse(readFileSync(resolve(import.meta.dirname, "./fixtures/cities-basemaps.golden.json"), "utf8"));
  for (let request = 0; request < 2; request++) {
    assert.deepEqual(await (await f.fetch("/v2/cities")).json(), expected);
  }
  assert.equal(f.cityRequests.length, 1);
});

test("settled answer lifetime uses each declared city's local date", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2020-01-03T01:30:00Z") });
  const f = fixture(t);
  await f.fetch(MEASURE);
  await f.fetch(MEASURE.replace("/demo/", "/other-city/"));
  const ttl = (city: string) => {
    const entry = [...f.answers].find(([key]) => key.includes(`/${city}/measure?`));
    assert.ok(entry);
    return entry[1].ttl;
  };
  assert.equal(ttl("demo"), 30);
  assert.equal(ttl("other-city"), 604800);
});

test("service-binding health probes the engine directly and keeps the public endpoint closed", async () => {
  const requests: Request[] = [];
  const env: ProxyBindings = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "test-token",
    ENGINE: {
      async fetch(request: Request) {
        requests.push(request);
        return Response.json({ boot_id: "test-boot" });
      },
    },
  };
  const response = await probeEngine({ env }, new AbortController().signal);
  assert.deepEqual(await response.json(), { engine: "ok" });
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(requests[0]?.url, "https://transit-engine.internal/healthz");
  assert.equal(requests[0]?.headers.get("authorization"), "Bearer test-token");

  const publicProbe = await worker.fetch(new Request("https://data.yesid.dev/v2/health"), createProxyContext({ env }));
  assert.equal(publicProbe.status, 404);
  assert.equal(requests.length, 1);
});

test("engine health distinguishes missing configuration from an unavailable engine", async () => {
  const signal = new AbortController().signal;
  const unconfigured = await probeEngine({ env: {} }, signal);
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(await unconfigured.json(), { engine: "unconfigured" });

  const unreachable = await probeEngine({
    env: {
      TRANSIT1_ENGINE_ACCESS_TOKEN: "test-token",
      ENGINE: { fetch: async () => Response.json({ message: "internal error" }, { status: 503 }) },
    },
  }, signal);
  assert.equal(unreachable.status, 503);
  assert.deepEqual(await unreachable.json(), { engine: "unavailable" });
});

test("the catalog refresh after a mirror copy keeps each provider's record date", async (t) => {
  const f = fixture(t);
  at(f.cities.providers, 0).record_through = "2026-11-23";
  at(f.cities.providers, 1).record_through = null;
  const catalog = async (headers?: Record<string, string>) =>
    readJson<{ providers: PublicCityProvider[] }>(await f.fetch("/v2/cities", headers));
  assert.deepEqual((await catalog()).providers.map((city) => city.record_through), [
    "2026-11-23", null,
  ]);
  at(f.cities.providers, 0).record_through = "2026-11-24";
  assert.equal(at((await catalog()).providers, 0).record_through, "2026-11-23");
  assert.equal(at((await catalog({ "cache-control": "no-cache" })).providers, 0).record_through, "2026-11-24");
  assert.equal(at((await catalog()).providers, 0).record_through, "2026-11-24");
  assert.equal(f.cityRequests.length, 2);
  const savedCatalog = f.saved.get("transit-city-catalog");
  assert.ok(savedCatalog);
  assert.equal(
    at((JSON.parse(savedCatalog.value) as { providers: PublicCityProvider[] }).providers, 0).record_through,
    "2026-11-24",
  );
});

test("the deployment probe accepts an aging catalogue until a refill actually fails", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T09:00:00Z") });
  const f = fixture(t);
  for (const city of f.cities.providers) city.inputs = {};
  const engine = f.env.ENGINE;
  assert.ok(engine);
  const upstream = engine.fetch;
  const probe = () => probeV2({
    fetchFn: (url) => f.fetch(new URL(typeof url === "string" || url instanceof URL ? url : url.url).pathname),
  });
  assert.deepEqual(await probe(), []);

  engine.fetch = async () => new Response(null, { status: 502 });
  t.mock.timers.tick(31_000);
  assert.deepEqual(await probe(), []);
  assert.deepEqual(await probe(), ["v2 public cities failed (last-good)"]);

  engine.fetch = upstream;
  assert.equal((await f.fetch("/v2/cities")).headers.get("x-transit-answer"), "last-good");
  assert.deepEqual(await probe(), []);
});

type R2PutValue = Parameters<NonNullable<ProxyBindings["QUESTION_ANSWERS"]>["put"]>[1];
type StoredR2Entry = {
  body: R2PutValue;
  httpMetadata?: { contentType?: string };
  uploaded: Date;
  etag?: string;
};

function r2Response(value: R2PutValue): Response {
  if (typeof value === "string" || value instanceof ReadableStream || value instanceof ArrayBuffer) {
    return new Response(value);
  }
  return new Response(Uint8Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)));
}

function r2ObjectFrom(saved: StoredR2Entry) {
  const response = r2Response(saved.body);
  const body = response.body;
  assert.ok(body);
  return { ...saved, body, json: <T = unknown>() => response.json() as Promise<T> };
}

test("a second edge can read a settled R2 answer immediately without engine admission", async (t) => {
  const f = fixture(t, () => Response.json(ANSWER, {
    headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=300" },
  }));
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const stored = objects.get(key);
      return stored ? r2ObjectFrom(stored) : null;
    },
    async put(key, body, options) {
      assert.match(key, /^settled\/v1\/[a-f0-9]{64}$/);
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };

  assert.deepEqual(await (await f.fetch(MEASURE)).json(), ANSWER);
  assert.equal(objects.size, 1);
  assert.deepEqual([...f.saved.keys()], ["transit-city-catalog"]);
  // Another location has neither this answer's edge entry nor a visible KV write.
  f.answers.clear();
  const fromShared = await f.fetch(`${MEASURE}&include_method=1`);
  assert.equal(fromShared.headers.get("server-timing"), "src;desc=r2, cache;desc=hit");
  assert.deepEqual(await fromShared.json(), ANSWER);
  assert.equal(f.requests.length, 1);
  assert.equal(f.visitors.length, 1);

  const differentQuestion = await f.fetch(`${MEASURE}&group=day`);
  assert.match(hdr(differentQuestion, "server-timing"), /cache;desc=miss/);
  assert.equal(objects.size, 2);

  f.cities.cleaning_version = f.engine.version = 7;
  await f.fetch("/v2/cities", { "cache-control": "no-cache" });
  const fromNewData = await f.fetch(MEASURE);
  assert.match(hdr(fromNewData, "server-timing"), /cache;desc=miss.*store;desc=r2/);
  assert.equal(objects.size, 3);
});

test("replacing one clean receipt invalidates only the answers that use that date", async (t) => {
  let value = 1;
  let revision = "d".repeat(64);
  const f = fixture(t, () => Response.json({ value }, { headers: {
    "x-transit-days-pending": "0", "x-transit-record-receipts": revision,
  } }));
  const unaffected = MEASURE.replace("2020-01-01&to=2020-01-02", "2020-01-03&to=2020-01-04");
  const receipts = { "2020-01-02": "a".repeat(64), "2020-01-03": "b".repeat(64) };
  at(f.cities.providers, 0).record_receipts = receipts;
  f.cities.record_receipts_revision = revision;
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), { value: 1 });
  assert.deepEqual(await (await f.fetch(unaffected)).json(), { value: 1 });
  value = 2;
  receipts["2020-01-02"] = "c".repeat(64);
  f.cities.record_receipts_revision = "e".repeat(64);
  const publication = await f.fetch("/v2/cities", { "cache-control": "no-cache" });
  assert.equal(publication.headers.get("x-transit-record-receipts"), f.cities.record_receipts_revision);
  assert.equal(at((await readJson<{ providers: PublicCityProvider[] }>(publication)).providers, 0).record_receipts, undefined);
  // A fallback engine with a different mirror can answer, but cannot refill this cache key.
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), { value: 2 });
  revision = f.cities.record_receipts_revision;
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), { value: 2 });
  assert.deepEqual(await (await f.fetch(unaffected)).json(), { value: 1 });
  await f.fetch(MEASURE);
  assert.equal(f.requests.length, 4);
});

test("only an authorized purge rotates overlapping answers, even behind a local hit", async (t) => {
  let value = 1;
  const f = fixture(t, () => Response.json({ value }, {
    headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=300" },
  }));
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      const old = objects.get(key);
      if ((options?.onlyIf?.etagDoesNotMatch === "*" && old) ||
          (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== old?.etag)) return null;
      const entry: StoredR2Entry = {
        body,
        httpMetadata: options?.httpMetadata,
        uploaded: new Date(),
        etag: crypto.randomUUID(),
      };
      objects.set(key, entry);
      return entry;
    },
  };
  await f.fetch(MEASURE);
  const unrelated = MEASURE.replace("2020-01-01&to=2020-01-02", "2020-01-03&to=2020-01-04");
  await f.fetch(unrelated);
  const purge = "/v2/admin/purge-record?city=demo&from=2020-01-02&to=2020-01-02";
  const headers = { authorization: "Bearer fixture-token" };
  assert.equal((await f.fetch(purge)).status, 405);
  assert.equal((await f.fetch(purge, { authorization: "Bearer wrong" }, "POST")).status, 401);
  assert.equal((await f.fetch(purge.replace("=demo", "=private-city"), headers, "POST")).status, 400);
  assert.equal((await f.fetch(`${purge}&to=2020-01-03`, headers, "POST")).status, 400);
  assert.equal(objects.size, 2);

  const result = await f.fetch(purge, headers, "POST");
  assert.equal(result.status, 200);
  assert.equal((await readJson<{ days: number }>(result)).days, 1);
  value = 2;
  assert.deepEqual(await (await f.fetch(MEASURE)).json(), { value: 2 });
  assert.deepEqual(await (await f.fetch(unrelated)).json(), { value: 1 });
  assert.equal(f.requests.length, 3);
});

test("a settled period reuses a shared answer after edge eviction without spending admission", async (t) => {
  const f = fixture(t, () => Response.json(ANSWER, {
    headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=300" },
  }));
  await f.fetch(MEASURE);
  f.answers.clear();
  const shared = await f.fetch(MEASURE);
  assert.deepEqual(await shared.json(), ANSWER);
  assert.equal(shared.headers.get("x-transit-answer"), null);
  assert.equal(shared.headers.get("server-timing"), "src;desc=kv, cache;desc=hit");
  assert.equal(f.requests.length, 1);
  assert.equal(f.visitors.length, 1);
  assert.equal((await f.fetch(MEASURE)).headers.get("cache-status"), "Transit; hit");
});

test("the versioned method registry survives the live catalog TTL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const f = fixture(t, () => Response.json([{ id: "on_time" }]));
  const url = "/v2/how-we-measure";
  assert.deepEqual(await (await f.fetch(url)).json(), [{ id: "on_time" }]);
  t.mock.timers.tick(60_000);
  const shared = await f.fetch(url);
  assert.equal(shared.headers.get("cache-status"), "Transit; hit");
  assert.equal(f.requests.length, 1);
});

test("indexes retain the last response while an updated revision refreshes", async (t) => {
  let response = 1;
  const f = fixture(t, () => Response.json({ schedule: { revision: response } }));
  const url = "/v2/demo/schedule-index";
  assert.equal((await readJson<{ schedule: { revision: number } }>(await f.fetch(url))).schedule.revision, 1);
  f.answers.clear();
  assert.equal((await readJson<{ schedule: { revision: number } }>(await f.fetch(url))).schedule.revision, 1);
  assert.equal(f.requests.length, 1);
  f.cities.answer_revision = f.engine.revision = NEXT_REVISION;
  await f.fetch("/v2/cities", { "cache-control": "no-cache" });
  response = 2;
  const stale = await f.fetch(url);
  assert.equal(stale.headers.get("x-transit-answer"), null);
  assert.equal(stale.headers.get("x-transit-cache"), "stale");
  assert.equal((await readJson<{ schedule: { revision: number } }>(stale)).schedule.revision, 1);
  const current = await f.fetch(url);
  assert.equal(current.headers.get("x-transit-answer"), null);
  assert.equal(current.headers.get("x-transit-cache"), null);
  assert.equal((await readJson<{ schedule: { revision: number } }>(current)).schedule.revision, 2);
  assert.equal(f.requests.length, 2);
});

test("an aging index is last-good only after a failed engine refill", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-27T11:00:00Z") });
  let failed = false;
  const f = fixture(t, () => failed
    ? new Response(null, { status: 502 })
    : Response.json({ schedule: { date: "2026-11-26" } }));
  const url = "/v2/demo/schedule-index";
  const first = await f.fetch(url);
  assert.equal(first.headers.get("x-transit-answer"), null);
  assert.equal(first.headers.get("x-transit-cache"), null);

  t.mock.timers.tick(61 * 60 * 1000);
  failed = true;
  const refreshing = await f.fetch(url);
  assert.equal(refreshing.headers.get("x-transit-answer"), null);
  assert.equal(refreshing.headers.get("x-transit-cache"), "stale");
  const fallback = await f.fetch(url);
  assert.equal(fallback.headers.get("x-transit-answer"), "last-good");
  assert.deepEqual(await fallback.json(), { schedule: { date: "2026-11-26" } });

  failed = false;
  await f.fetch(url);
  assert.equal((await f.fetch(url)).headers.get("x-transit-answer"), null);
});

test("accepts day_type=weekend on measure, ranking, map layers, and delay distribution", async (t) => {
  const f = fixture(t, (request) => {
    const params = new URL(request.url).searchParams;
    if (params.get("view") === "map") return Response.json({ state: ["measured"], value: [10] });
    return Response.json(ANSWER, { headers: { "x-transit-days-pending": "0" } });
  });
  for (const path of [
    `${MEASURE}&day_type=weekend&hour=00`,
    `${RANKING}&day_type=weekend&hour=23`,
    `/v2/demo/measure?measure=delay_distribution&${WINDOW}&day_type=weekend`,
    `/v2/demo/measure?${WINDOW}&view=map&measure=stretch_time_lost&group=stretch&day_type=weekend&hour_from=00&hour_to=06`,
    `/v2/demo/measure?${WINDOW}&view=map&measure=clear_run_time_lost&group=segment&day_type=weekend&hour_from=19&hour_to=24`,
  ]) {
    assert.equal((await f.fetch(path)).status, 200, path);
  }
  const forwarded = f.requests.map((request) => new URL(request.url).searchParams);
  assert.ok(forwarded.every((params) => params.get("day_type") === "weekend"));
  assert.equal(at(forwarded, 0).get("hour"), "0");
  assert.equal(at(forwarded, 1).get("hour"), "23");
  assert.deepEqual([at(forwarded, 3).get("hour_from"), at(forwarded, 3).get("hour_to")], ["0", "6"]);
  assert.deepEqual([at(forwarded, 4).get("hour_from"), at(forwarded, 4).get("hour_to")], ["19", "24"]);
});

test("accepts time_band and hour_from/hour_to on non-map measure and ranking and rejects conflicts", async (t) => {
  const f = fixture(t);
  for (const path of [
    `${MEASURE}&time_band=morning&day_type=weekend`,
    `${MEASURE}&hour_from=06&hour_to=09`,
    `${MEASURE}&hour_from=22&hour_to=06`,
    `${RANKING}&time_band=afternoon&day_type=weekday`,
    `${RANKING}&hour_from=19&hour_to=24`,
    `/v2/demo/measure?measure=delay_distribution&${WINDOW}&time_band=overnight`,
  ]) {
    assert.equal((await f.fetch(path)).status, 200, path);
  }
  const forwarded = f.requests.map((request) => new URL(request.url).searchParams);
  assert.equal(at(forwarded, 0).get("time_band"), "morning");
  assert.deepEqual([at(forwarded, 1).get("hour_from"), at(forwarded, 1).get("hour_to")], ["6", "9"]);
  assert.deepEqual([at(forwarded, 2).get("hour_from"), at(forwarded, 2).get("hour_to")], ["22", "6"]);
  assert.equal(at(forwarded, 3).get("time_band"), "afternoon");
  assert.deepEqual([at(forwarded, 4).get("hour_from"), at(forwarded, 4).get("hour_to")], ["19", "24"]);
  assert.equal(at(forwarded, 5).get("time_band"), "overnight");

  const countBefore = f.requests.length;
  for (const invalid of [
    `${MEASURE}&hour=7&time_band=morning`,
    `${MEASURE}&hour=7&hour_from=6&hour_to=9`,
    `${MEASURE}&time_band=morning&hour_from=6&hour_to=9`,
    `${MEASURE}&hour_from=7`,
    `${MEASURE}&hour_from=7&hour_to=7`,
    `${MEASURE}&time_band=rush`,
    `${RANKING}&hour=7&time_band=midday`,
    `${RANKING}&hour_from=8&hour_to=8`,
    `${RANKING}&hour_to=9`,
  ]) {
    assert.equal((await f.fetch(invalid)).status, 400, invalid);
  }
  assert.equal(f.requests.length, countBefore);
});

test("record purge state is read per request on a cold edge, caches empty 404 state, and updates Edge on purge", async (t) => {
  let value = 1;
  const f = fixture(t, () => Response.json({ value }, { headers: { "x-transit-days-pending": "0" } }));
  const objects = new Map<string, StoredR2Entry>();
  let purgeGets = 0;
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      if (key === "purges/v1/demo.json") purgeGets += 1;
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      const old = objects.get(key);
      if ((options?.onlyIf?.etagDoesNotMatch === "*" && old) ||
          (options?.onlyIf?.etagMatches && options.onlyIf.etagMatches !== old?.etag)) return null;
      const entry: StoredR2Entry = {
        body,
        httpMetadata: options?.httpMetadata,
        uploaded: new Date(),
        etag: crypto.randomUUID(),
      };
      objects.set(key, entry);
      return entry;
    },
  };

  // All 16 look in the Edge Cache before any read lands, and none waits on another request's read.
  const coldResponses = await Promise.all(Array.from({ length: 16 }, (_, index) =>
    f.fetch(`${MEASURE}&line=${index + 1}`),
  ));
  assert.ok(coldResponses.every((response) => response.status === 200));
  assert.equal(purgeGets, 16);

  // Warm Edge Cache serves empty 404 purge state with 0 R2 reads.
  const warmResponses = await Promise.all(
    Array.from({ length: 16 }, (_, index) => f.fetch(`${MEASURE}&line=${index + 1}`)),
  );
  assert.ok(warmResponses.every((response) => response.headers.get("cache-status") === "Transit; hit"));
  assert.equal(purgeGets, 16);

  // Purge writes through to Edge Cache immediately so subsequent reads rotate with 0 extra R2 purge GETs.
  value = 2;
  const purgeResponse = await f.fetch(
    "/v2/admin/purge-record?city=demo&from=2020-01-01&to=2020-01-01",
    { authorization: "Bearer fixture-token" },
    "POST",
  );
  assert.equal(purgeResponse.status, 200);
  const purgeGetsAfterPurge = purgeGets;
  const rotated = await f.fetch(`${MEASURE}&line=1`);
  assert.deepEqual(await rotated.json(), { value: 2 });
  assert.equal(purgeGets, purgeGetsAfterPurge);
});

test("purgeRecord retries CAS contention, returns 409 after 3 conflicts, and 503 on malformed purge JSON", async (t) => {
  const f = fixture(t);
  let putAttempts = 0;
  let failPutsUntil = 1;
  let storedBody: string | null = null;
  let storedEtag: string | null = null;
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      if (key !== "purges/v1/demo.json" || storedBody === null) return null;
      const bodyText = storedBody;
      const response = new Response(bodyText);
      const body = response.body;
      assert.ok(body);
      return {
        etag: storedEtag ?? undefined,
        uploaded: new Date(),
        body,
        json: async <T = unknown>() => JSON.parse(bodyText) as T,
      };
    },
    async put(_key, body) {
      putAttempts += 1;
      if (putAttempts <= failPutsUntil) return null;
      assert.equal(typeof body, "string");
      storedBody = typeof body === "string" ? body : "";
      storedEtag = `etag-${putAttempts}`;
      return { etag: storedEtag };
    },
  };

  const purgeUrl = "/v2/admin/purge-record?city=demo&from=2020-01-01&to=2020-01-02";
  const auth = { authorization: "Bearer fixture-token" };

  // Succeeds on second attempt after one CAS conflict.
  const retried = await f.fetch(purgeUrl, auth, "POST");
  assert.equal(retried.status, 200);
  assert.equal(putAttempts, 2);

  // Three consecutive CAS conflicts return 409.
  putAttempts = 0;
  failPutsUntil = 3;
  const conflict = await f.fetch(purgeUrl, auth, "POST");
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { message: "concurrent purge, try again" });
  assert.equal(putAttempts, 3);

  // Malformed purge JSON or invalid revision map returns 503 and keeps dated reads uncached.
  for (const corrupt of ["{not-json", JSON.stringify({ "2020-01-01": "not-a-uuid" })]) {
    storedBody = corrupt;
    storedEtag = "etag-bad";
    f.answers.clear();
    const failedPurge = await f.fetch(purgeUrl, auth, "POST");
    assert.equal(failedPurge.status, 503);
    assert.deepEqual(await failedPurge.json(), { message: "shared answer cache unavailable" });
    const uncached = await f.fetch(MEASURE);
    assert.equal(uncached.status, 200);
    assert.ok(![...f.answers.keys()].some((key) => key.includes("/measure?")));
  }
});

test("stretch queries cache in Edge and R2 when stretch_receipts is present and strip it from /v2/cities", async (t) => {
  const path = `/v2/demo/measure?${WINDOW}&view=map&group=stretch&measure=stretch_time_lost`;
  let value = 10;
  let revision = "1".repeat(64);
  const f = fixture(t, () => Response.json({ state: ["measured"], value: [value] }, {
    headers: {
      "x-transit-days-pending": "0",
      "x-transit-record-receipts": revision,
      "server-timing": "engine;dur=300",
    },
  }));
  f.cities.record_receipts_revision = revision;
  const demoProvider = at(f.cities.providers, 0);
  demoProvider.record_receipts = { "2020-01-01": "a".repeat(64), "2020-01-02": "b".repeat(64) };
  demoProvider.stretch_receipts = {
    days: { "2020-01-01": "c".repeat(64), "2020-01-02": "d".repeat(64) },
    months: { "2020-01": "e".repeat(64) },
  };
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };

  // Public /v2/cities strips stretch_receipts and record_receipts.
  const catalog = await readJson<{ providers: PublicCityProvider[] }>(await f.fetch("/v2/cities"));
  assert.equal(Object.hasOwn(at(catalog.providers, 0), "stretch_receipts"), false);
  assert.equal(Object.hasOwn(at(catalog.providers, 0), "record_receipts"), false);

  // Cold miss populates Edge + R2, second hits Edge, Edge eviction hits R2.
  const cold = await f.fetch(path);
  assert.equal(cold.status, 200);
  assert.match(hdr(cold, "server-timing"), /src;desc=engine, cache;desc=miss.*store;desc=r2/);
  assert.deepEqual(await cold.json(), { state: ["measured"], value: [10] });

  const edgeHit = await f.fetch(path);
  assert.equal(edgeHit.headers.get("cache-status"), "Transit; hit");
  assert.equal(edgeHit.headers.get("server-timing"), "src;desc=edge, cache;desc=hit");

  f.answers.clear();
  const r2Hit = await f.fetch(path);
  assert.equal(r2Hit.headers.get("cache-status"), "Transit; hit");
  assert.equal(r2Hit.headers.get("server-timing"), "src;desc=r2, cache;desc=hit");
  assert.deepEqual(await r2Hit.json(), { state: ["measured"], value: [10] });
  assert.equal(f.requests.length, 1);

  // Ordinary Record query keeps its cache while a stretch month rollup change rotates stretch answers.
  await f.fetch(MEASURE);
  value = 25;
  demoProvider.stretch_receipts.months["2020-01"] = "f".repeat(64);
  revision = "2".repeat(64);
  f.cities.record_receipts_revision = revision;
  await f.fetch("/v2/cities", { "cache-control": "no-cache" });

  const rotatedStretch = await f.fetch(path);
  assert.match(hdr(rotatedStretch, "server-timing"), /src;desc=engine, cache;desc=miss.*store;desc=r2/);
  assert.deepEqual(await rotatedStretch.json(), { state: ["measured"], value: [25] });

  const cachedOrdinary = await f.fetch(MEASURE);
  assert.equal(cachedOrdinary.headers.get("cache-status"), "Transit; hit");
  assert.equal(f.requests.length, 3);

  // Older engine without stretch_receipts stays uncached.
  delete demoProvider.stretch_receipts;
  await f.fetch("/v2/cities", { "cache-control": "no-cache" });
  const objectsBeforeOldEngine = objects.size;
  const fromOldEngine = await f.fetch(path);
  assert.equal(fromOldEngine.status, 200);
  assert.match(hdr(fromOldEngine, "server-timing"), /src;desc=engine, cache;desc=miss/);
  assert.doesNotMatch(hdr(fromOldEngine, "server-timing"), /store;desc=r2/);
  assert.equal(objects.size, objectsBeforeOldEngine);
});

test("live-trips reads the index per request and retries once when a cached index ETag rotates", async (t) => {
  const f = fixture(t);
  let generation = 1;
  let indexGets = 0;
  let releaseIndex: Promise<void> | null = null;
  const indexStarted = Promise.withResolvers<void>();
  const makeBundle = (gen: number) => {
    const trip1 = { trip_id: `t1-v${gen}`, route_id: "10", stops: [] };
    const trip2 = { trip_id: `t2-v${gen}`, route_id: "20", stops: [] };
    const chunks = [trip1, trip2].map((value) => Buffer.from(JSON.stringify(value)));
    const bundle = Buffer.concat(chunks);
    const etag = `"live-gen-${gen}"`;
    const index = JSON.stringify({
      version: 2,
      city: "demo",
      etag,
      feed: { family: "trip_updates", captured_at: "2026-11-23T19:10:00Z" },
      ranges: {
        "trip:t1": [0, at(chunks, 0).length],
        "trip:t2": [at(chunks, 0).length, at(chunks, 1).length],
      },
    });
    return { bundle, etag, index };
  };

  stubLiveStorage(f, async (request) => {
    const current = makeBundle(generation);
    const path = new URL(request.url).pathname;
    if (path === "/transit-clean/live/v2/demo/trips.json") {
      indexGets += 1;
      if (indexGets === 1 && releaseIndex) {
        indexStarted.resolve();
        await releaseIndex;
      }
      return new Response(current.index, {
        headers: { "content-length": String(Buffer.byteLength(current.index)) },
      });
    }
    if (request.headers.get("if-match") !== current.etag) {
      return new Response(null, { status: 412 });
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
    assert.ok(match);
    const [, start, last] = match;
    const body = current.bundle.subarray(Number(start), Number(last) + 1);
    return new Response(body, {
      status: 206,
      headers: {
        "content-length": String(body.length),
        "content-range": `bytes ${start}-${last}/${current.bundle.length}`,
        etag: current.etag,
      },
    });
  });

  // Release the first index read only after both requests looked for the index in the Edge
  // Cache, so both miss it. The second reads the index itself rather than awaiting the first
  // request's read, which the Workers runtime would fail once the first request ended.
  let indexLookups = 0;
  const bothLooked = Promise.withResolvers<void>();
  const match = f.cache.match.bind(f.cache);
  f.cache.match = async (key) => {
    const found = await match(key);
    const url = typeof key === "string" ? key : key.url;
    if (url.includes("/__transit_live_index/v2/demo") && ++indexLookups === 2) bothLooked.resolve();
    return found;
  };
  const unblock = Promise.withResolvers<void>();
  releaseIndex = unblock.promise;
  const concurrent = Promise.all([
    f.fetch("/v2/demo/live-trips?trip=t1"),
    f.fetch("/v2/demo/live-trips?trip=t2"),
  ]);
  await indexStarted.promise;
  await bothLooked.promise;
  await new Promise((resolve) => setTimeout(resolve, 0));
  unblock.resolve();
  releaseIndex = null;
  const [res1, res2] = await concurrent;
  assert.equal(at((await readJson<LiveTripsResult>(res1)).trip_updates, 0).trip_id, "t1-v1");
  assert.equal(at((await readJson<LiveTripsResult>(res2)).trip_updates, 0).trip_id, "t2-v1");
  assert.equal(indexGets, 2);

  // Rotating bundle causes cached index to hit 412, evict Edge Cache, re-fetch index, and succeed cleanly.
  generation = 2;
  f.answers.delete("https://data.yesid.dev/__transit_question_cache/v2/live/demo/live-trips?trip=t1");
  const refreshed = await f.fetch("/v2/demo/live-trips?trip=t1");
  assert.equal(refreshed.status, 200);
  assert.equal(at((await readJson<LiveTripsResult>(refreshed)).trip_updates, 0).trip_id, "t1-v2");
  assert.equal(indexGets, 3);
});

function kpiSampleState(
  body: unknown,
  status: number,
  _retryAfter: string | null = null,
): "live" | "demo" | null {
  const count = (v: unknown): v is number =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const delay = (v: unknown): v is number | null =>
    v === null || (typeof v === "number" && Number.isSafeInteger(v));
  if (!isRecord(body) || status !== 200) return null;
  if (body.snapshotAt === null) {
    return body.freshnessS === null &&
      body.vehicles === null &&
      body.avgDelayS === null &&
      body.coverage === null &&
      body.routesLive === null &&
      (body.routesTotal === null || count(body.routesTotal)) &&
      Array.isArray(body.topRoutes) &&
      body.topRoutes.length === 0
      ? "demo"
      : null;
  }
  if (
    typeof body.snapshotAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(body.snapshotAt) ||
    !Number.isFinite(Date.parse(body.snapshotAt)) ||
    !count(body.freshnessS) ||
    body.freshnessS >= KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS ||
    !count(body.vehicles) ||
    !count(body.routesLive) ||
    !(body.routesTotal === null || count(body.routesTotal)) ||
    !delay(body.avgDelayS) ||
    !(
      body.coverage === null ||
      (typeof body.coverage === "number" &&
        Number.isFinite(body.coverage) &&
        body.coverage >= 0 &&
        body.coverage <= 1)
    ) ||
    !Array.isArray(body.topRoutes) ||
    !body.topRoutes.every(
      (route) =>
        isRecord(route) &&
        typeof route.route === "string" &&
        route.route.length > 0 &&
        count(route.vehicles) &&
        delay(route.avgDelayS),
    )
  ) {
    return null;
  }
  // The website shows LIVE while vehicles run, and leaves out a delay it does not get.
  return body.vehicles > 0 && body.routesLive > 0 ? "live" : "demo";
}

test("live KPIs bill admission once on cold miss and match kpis-v1 examples", async (t) => {
  assert.equal(KPI_CADENCE_SECONDS, 30);
  assert.equal(KPI_VEHICLE_LIVE_AGE_LIMIT_SECONDS, 60);

  const examples = JSON.parse(readFileSync(
    resolve(import.meta.dirname, "./fixtures/kpis-v1.examples.json"),
    "utf8",
  ));
  for (const example of examples.examples) {
    assert.equal(
      kpiSampleState(example.body, example.status, example.headers["retry-after"] ?? null),
      example.hero.mode,
      example.name,
    );
  }
  assert.equal(kpiSampleState({ snapshotAt: null }, 503), null);
  assert.equal(kpiSampleState({ snapshotAt: "2026-11-04T12:00:00Z", freshnessS: 60 }, 200), null);

  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-26T17:00:00Z") });
  const f = fixture(t, () => Response.json({ schedule: { routes: [{ type: 3 }, { type: 3 }] } }));
  const feed = (family: string, age: number, limit: number) => ({
    family,
    captured_at: new Date(Date.now() - age * 1000).toISOString(),
    source_at: null,
    source_lag_seconds: 0,
    fresh_for_seconds: limit,
    read_failed: false,
  });
  let livePayload = {
    city: "demo",
    version: 2,
    feeds: {
      vehicle_positions: feed("vehicle_positions", 10, 60),
      trip_updates: feed("trip_updates", 20, 90),
    },
    vehicle_positions: [
      { route_id: "10", delay: 30 },
      { route_id: "24", delay: null },
    ],
  };
  let liveStatus = 200;
  stubLiveStorage(f, () => {
    if (liveStatus !== 200) return new Response(null, { status: liveStatus });
    const body = JSON.stringify(livePayload);
    return new Response(body, { headers: { "content-length": String(Buffer.byteLength(body)) } });
  });

  const callKpis = async () => {
    const tasks: Promise<unknown>[] = [];
    const response = await worker.fetch(
      new Request("https://transit.yesid.dev/api/v1/kpis", {
        headers: { "cf-connecting-ip": "192.0.2.50" },
      }),
      f.context({
        waitUntil: (task) => { tasks.push(task); },
        publicCities: new Set(["demo"]),
        defaultCity: "demo",
      }),
    );
    await Promise.all(tasks);
    return response;
  };

  // Cold miss calls both /live and /schedule-index (and /cities) but bills admit() only once.
  const liveResponse = await callKpis();
  const liveBody = await readJson<{ snapshotAt: string | null; routesTotal: number | null }>(liveResponse);
  assert.equal(f.visitors.length, 1);
  assert.equal(kpiSampleState(liveBody, liveResponse.status), "live");

  // Stale vehicles with schedule stay valid demo under kpis-v1 contract.
  t.mock.timers.tick(55_000);
  const staleResponse = await callKpis();
  const staleBody = await readJson<{ snapshotAt: string | null; routesTotal: number | null }>(staleResponse);
  assert.equal(staleBody.snapshotAt, null);
  assert.equal(staleBody.routesTotal, 2);
  assert.equal(kpiSampleState(staleBody, staleResponse.status), "demo");

  // Empty network is valid demo.
  f.answers.clear();
  livePayload = {
    city: "demo",
    version: 2,
    feeds: {
      vehicle_positions: feed("vehicle_positions", 5, 60),
      trip_updates: feed("trip_updates", 5, 90),
    },
    vehicle_positions: [],
  };
  const emptyResponse = await callKpis();
  assert.equal(kpiSampleState(await emptyResponse.json(), emptyResponse.status), "demo");

  // Cold unavailable (live missing) returns all-null demo.
  f.answers.clear();
  liveStatus = 404;
  const coldResponse = await callKpis();
  const coldBody = await readJson<{ snapshotAt: string | null; routesTotal: number | null }>(coldResponse);
  assert.equal(coldBody.snapshotAt, null);
  assert.equal(coldBody.routesTotal, null);
  assert.equal(kpiSampleState(coldBody, coldResponse.status), "demo");
});

test("routes, validates and caches /v2/{city}/blocks", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let calls = 0;
  const f = fixture(t, (request) => {
    calls += 1;
    const url = new URL(request.url);
    assert.equal(url.pathname, "/blocks");
    assert.equal(url.searchParams.get("city"), "demo");
    return Response.json(
      {
        city: "demo",
        service_date: url.searchParams.get("date"),
        block: url.searchParams.get("block"),
        vehicle: url.searchParams.get("vehicle"),
        calls,
      },
      { headers: { "x-transit-days-pending": "0" } },
    );
  });

  const first = await readJson<{ calls: number }>(await f.fetch("/v2/demo/blocks?date=2020-01-01&block=BLK-1"));
  const cached = await readJson<{ calls: number }>(await f.fetch("/v2/demo/blocks?date=2020-01-01&block=BLK-1"));
  assert.equal(first.calls, 1);
  assert.equal(cached.calls, 1);
  assert.equal(f.requests.length, 1);

  const byVehicle = await readJson<{ calls: number }>(await f.fetch("/v2/demo/blocks?date=2020-01-01&vehicle=V100"));
  assert.equal(byVehicle.calls, 2);

  assert.equal((await f.fetch("/v2/demo/blocks?date=2020-01-01")).status, 400);
  assert.equal((await f.fetch("/v2/demo/blocks?date=2020-01-01&block=B1&vehicle=V1")).status, 400);
  assert.equal((await f.fetch("/v2/demo/blocks?date=bad&block=B1")).status, 400);
  assert.equal(f.requests.length, 2);

  at(f.cities.providers, 0).record_receipts = { "2020-01-01": "2026-12-04T00:00:00Z" };
  t.mock.timers.tick(31_000);
  const refreshed = await readJson<{ calls: number }>(await f.fetch("/v2/demo/blocks?date=2020-01-01&block=BLK-1"));
  assert.equal(refreshed.calls, 3);
});

test("routes, validates, canonicalizes and caches /v2/{city}/fleet-supply", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let calls = 0;
  const f = fixture(t, (request) => {
    calls += 1;
    const url = new URL(request.url);
    assert.equal(url.pathname, "/fleet-supply");
    assert.equal(url.searchParams.get("city"), "demo");
    return Response.json(
      { city: "demo", service_date: url.searchParams.get("date"), step: url.searchParams.get("step") ?? "60", calls },
      { headers: { "x-transit-days-pending": "0" } },
    );
  });

  const first = await readJson<{ calls: number }>(await f.fetch("/v2/demo/fleet-supply?date=2020-01-01"));
  const canonical = await readJson<{ calls: number }>(await f.fetch("/v2/demo/fleet-supply?date=2020-01-01&step=60"));
  assert.equal(first.calls, 1);
  assert.equal(canonical.calls, 1);
  assert.equal(f.requests.length, 1);

  const quarter = await readJson<{ calls: number }>(await f.fetch("/v2/demo/fleet-supply?date=2020-01-01&step=15"));
  assert.equal(quarter.calls, 2);
  assert.equal(f.requests.length, 2);

  assert.equal((await f.fetch("/v2/demo/fleet-supply")).status, 400);
  assert.equal((await f.fetch("/v2/demo/fleet-supply?date=not-a-date")).status, 400);
  assert.equal((await f.fetch("/v2/demo/fleet-supply?date=2020-01-01&step=30")).status, 400);
  assert.equal(f.requests.length, 2);

  // Updating that day's receipt rotates the cache key.
  at(f.cities.providers, 0).record_receipts = { "2020-01-01": "2026-12-04T00:00:00Z" };
  t.mock.timers.tick(31_000);
  const refreshed = await readJson<{ calls: number }>(await f.fetch("/v2/demo/fleet-supply?date=2020-01-01"));
  assert.equal(refreshed.calls, 3);
});

test("routes, validates and caches /v2/{city}/schedule-diff across two service dates", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const payload = {
    city: "demo",
    before: "2020-01-01",
    after: "2020-02-01",
    state: "measured",
    summary: { before_trips: 10, after_trips: 12, trips_delta: 2 },
  };
  let calls = 0;
  const f = fixture(t, (request) => {
    calls += 1;
    const url = new URL(request.url);
    assert.equal(url.pathname, "/schedule-diff");
    assert.equal(url.searchParams.get("city"), "demo");
    return Response.json({ ...payload, calls }, { headers: { "x-transit-days-pending": "0" } });
  });
  const path = "/v2/demo/schedule-diff?before=2020-01-01&after=2020-02-01";
  assert.deepEqual(await (await f.fetch(path)).json(), { ...payload, calls: 1 });
  assert.deepEqual(await (await f.fetch(path)).json(), { ...payload, calls: 1 });
  assert.equal(f.requests.length, 1);

  assert.equal((await f.fetch("/v2/demo/schedule-diff?before=2020-01-01")).status, 400);
  assert.equal((await f.fetch("/v2/demo/schedule-diff?before=2020-01-01&after=bad")).status, 400);
  assert.equal((await f.fetch("/v2/demo/schedule-diff?before=2020-02-01&after=2020-01-01")).status, 400);
  assert.equal((await f.fetch("/v2/demo/schedule-diff?before=2020-01-01&after=2020-01-01")).status, 400);
  assert.equal(
    (await f.fetch("/v2/demo/schedule-diff?before=2020-01-01&after=2020-02-01&direction=0")).status,
    400,
  );
  assert.equal(f.requests.length, 1);

  // Updating either day's receipt changes pairReceiptScope and forces a fresh read.
  at(f.cities.providers, 0).record_receipts = { "2020-02-01": "2026-12-04T00:00:00Z" };
  t.mock.timers.tick(31_000);
  assert.deepEqual(await (await f.fetch(path)).json(), { ...payload, calls: 2 });
  assert.equal(f.requests.length, 2);

  // Future after date stays unclosed (no long-term 604800s edge cache entry).
  const futurePath = "/v2/demo/schedule-diff?before=2020-01-01&after=2099-01-01";
  assert.equal((await f.fetch(futurePath)).status, 200);
  const futureKey = [...f.answers.keys()].find((key) => key.includes("2099-01-01"));
  const futureEntry = futureKey ? f.answers.get(futureKey) : undefined;
  assert.ok(!futureEntry || (futureEntry.ttl ?? 0) < 604800);
});

test("routes, validates and caches /v2/{city}/missing-data and supports group=week on measure", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let calls = 0;
  const f = fixture(t, (request) => {
    calls += 1;
    const url = new URL(request.url);
    if (url.pathname === "/measure") {
      return Response.json(
        { ...ANSWER, group: url.searchParams.get("group"), calls },
        { headers: { "x-transit-days-pending": "0" } },
      );
    }
    assert.equal(url.pathname, "/missing-data");
    assert.equal(url.searchParams.get("city"), "demo");
    if (url.searchParams.get("format") === "csv") {
      return new Response("week_start,missing\n2019-12-30,0.1\n", {
        headers: { "content-type": "text/csv; charset=utf-8", "x-transit-days-pending": "0" },
      });
    }
    return Response.json(
      { city: "demo", from: url.searchParams.get("from"), to: url.searchParams.get("to"), calls },
      { headers: { "x-transit-days-pending": "0" } },
    );
  });

  const path = "/v2/demo/missing-data?from=2020-01-01&to=2020-01-07";
  assert.equal((await readJson<{ calls: number }>(await f.fetch(path))).calls, 1);
  assert.equal((await readJson<{ calls: number }>(await f.fetch(path))).calls, 1);
  assert.equal(f.requests.length, 1);

  const csv = await f.fetch(`${path}&group=week&format=csv&lang=fr`);
  assert.equal(csv.status, 200);
  assert.equal(await csv.text(), "week_start,missing\n2019-12-30,0.1\n");

  const weeklyMeasure = await f.fetch(`${MEASURE}&group=week`);
  assert.equal(weeklyMeasure.status, 200);
  assert.equal((await readJson<{ group: string }>(weeklyMeasure)).group, "week");

  assert.equal((await f.fetch("/v2/demo/missing-data?from=2020-01-01")).status, 400);
  assert.equal((await f.fetch(`${path}&group=hour`)).status, 400);
  assert.equal(f.requests.length, 3);
});

test("routes, validates and caches /v2/{city}/gps-integrity", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  let calls = 0;
  const f = fixture(t, (request) => {
    calls += 1;
    const url = new URL(request.url);
    assert.equal(url.pathname, "/gps-integrity");
    assert.equal(url.searchParams.get("city"), "demo");
    if (url.searchParams.get("format") === "csv") {
      return new Response("week_start,flagged_positions\n2019-12-30,3\n", {
        headers: { "content-type": "text/csv; charset=utf-8", "x-transit-days-pending": "0" },
      });
    }
    return Response.json(
      { city: "demo", from: url.searchParams.get("from"), to: url.searchParams.get("to"), calls },
      { headers: { "x-transit-days-pending": "0" } },
    );
  });

  const path = "/v2/demo/gps-integrity?from=2020-01-01&to=2020-01-07";
  assert.equal((await readJson<{ calls: number }>(await f.fetch(path))).calls, 1);
  assert.equal((await readJson<{ calls: number }>(await f.fetch(path))).calls, 1);
  assert.equal(f.requests.length, 1);

  const csv = await f.fetch(`${path}&group=week&format=csv&lang=fr`);
  assert.equal(csv.status, 200);
  assert.equal(await csv.text(), "week_start,flagged_positions\n2019-12-30,3\n");

  assert.equal((await f.fetch("/v2/demo/gps-integrity?from=2020-01-01")).status, 400);
  assert.equal((await f.fetch(`${path}&group=hour`)).status, 400);
  assert.equal(f.requests.length, 2);
});

test("fast un-warmed answers stay in Edge Cache only while warm and slow answers persist to R2", async (t) => {
  let engineMs = 20;
  const f = fixture(t, () => Response.json(ANSWER, {
    headers: {
      "x-transit-days-pending": "0",
      "server-timing": `engine;dur=${engineMs}`,
    },
  }));
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };

  // Fast un-warmed query (<250ms): caches in free Edge Cache, skips R2 and KV.
  const fastPath = `${MEASURE}&line=fast-1`;
  const fast = await f.fetch(fastPath);
  assert.equal(fast.status, 200);
  assert.doesNotMatch(fast.headers.get("server-timing") ?? "", /store;desc=r2/);
  assert.equal(objects.size, 0);
  assert.deepEqual([...f.saved.keys()], ["transit-city-catalog"]);
  // Still served from Edge Cache on next hit.
  assert.equal((await f.fetch(fastPath)).headers.get("cache-status"), "Transit; hit");

  // Warm query bypasses the engine duration threshold and persists to R2.
  const warmPath = `${MEASURE}&line=warm-1`.replace("/v2/", "/v2/internal/warm/");
  const warm = await f.fetch(warmPath, { authorization: "Bearer fixture-token" });
  assert.equal(warm.status, 200);
  assert.match(warm.headers.get("server-timing") ?? "", /store;desc=r2;dur=/);
  assert.equal(objects.size, 1);

  // Slow query (>=250ms) persists to R2.
  engineMs = 300;
  const slow = await f.fetch(`${MEASURE}&line=slow-1`);
  assert.equal(slow.status, 200);
  assert.match(slow.headers.get("server-timing") ?? "", /store;desc=r2/);
  assert.equal(objects.size, 2);

  // SHARED_CACHE_MIN_ENGINE_MS=0 disables gating.
  engineMs = 5;
  f.env.SHARED_CACHE_MIN_ENGINE_MS = "0";
  const ungated = await f.fetch(`${MEASURE}&line=ungated-1`);
  assert.equal(ungated.status, 200);
  assert.match(ungated.headers.get("server-timing") ?? "", /store;desc=r2/);
  assert.equal(objects.size, 3);
});

test("verified crawlers keep answers in Edge Cache only and rate-limited crawlers skip R2 reads", async (t) => {
  const f = fixture(t, () => Response.json(ANSWER, {
    headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=900" },
  }));
  let answerGets = 0;
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      if (key.startsWith("settled/v1/")) answerGets += 1;
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };
  let allowCrawler = true;
  f.env.CRAWLER_QUESTION_LIMIT = {
    async limit() {
      return { success: allowCrawler };
    },
  };

  // Slow settled answer for a verified crawler caches at the Edge only: 0 R2 puts, 0 KV writes.
  const crawlerPath = `${MEASURE}&line=crawler-1`;
  const res = await f.fetch(crawlerPath, { "x-transit-visitor-ip": "192.0.2.5", "x-transit-crawler": "1" }, "GET", true);
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.headers.get("server-timing") ?? "", /store;desc=r2/);
  assert.equal(objects.size, 0);
  assert.deepEqual([...f.saved.keys()], ["transit-city-catalog"]);
  // Subsequent crawler hit is served from free Edge Cache.
  const hit = await f.fetch(crawlerPath, { "x-transit-visitor-ip": "192.0.2.5", "x-transit-crawler": "1" }, "GET", true);
  assert.equal(hit.headers.get("cache-status"), "Transit; hit");

  // Rate-limited crawler is rejected before touching settled/v1/ in R2.
  allowCrawler = false;
  const getsBefore = answerGets;
  const denied = await f.fetch(`${MEASURE}&line=crawler-2`, { "x-transit-visitor-ip": "192.0.2.5", "x-transit-crawler": "1" }, "GET", true);
  assert.equal(denied.status, 503);
  assert.equal(answerGets, getsBefore);
});

test("concurrent identical cold misses each ask the Engine and the kept answer serves the next visitor", async (t) => {
  const gate = Promise.withResolvers<void>();
  const f = fixture(t, async () => {
    await gate.promise;
    return Response.json(ANSWER, {
      headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=300" },
    });
  });
  let r2Puts = 0;
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      r2Puts += 1;
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };
  // Prime catalog first so the concurrent misses race on the question itself.
  await f.fetch("/v2/cities");

  const path = `${MEASURE}&line=burst-99`;
  const p1 = f.fetch(path);
  const p2 = f.fetch(path);
  const p3 = f.fetch(path);
  await new Promise((resolve) => setTimeout(resolve, 10));
  gate.resolve();
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.deepEqual(await r1.json(), ANSWER);
  assert.deepEqual(await r2.json(), ANSWER);
  assert.deepEqual(await r3.json(), ANSWER);
  // No request awaited another's Engine call: a pending call is tied to the request that made it.
  assert.equal(f.requests.length, 3);
  assert.equal(r2Puts, 3);

  const later = await f.fetch(path);
  assert.deepEqual(await later.json(), ANSWER);
  assert.equal(later.headers.get("cache-status"), "Transit; hit");
  assert.equal(f.requests.length, 3);
});

test("settled stretch answers persist to R2 even when served fast from engine memory", async (t) => {
  const f = fixture(t, () => Response.json({ state: ["measured"], value: [10] }, {
    headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=0.20" },
  }));
  at(f.cities.providers, 0).stretch_receipts = {
    days: { "2020-01-01": "a".repeat(64), "2020-01-02": "b".repeat(64) },
    months: { "2020-01": "c".repeat(64) },
  };
  const objects = new Map<string, StoredR2Entry>();
  f.env.QUESTION_ANSWERS = {
    async get(key) {
      const saved = objects.get(key);
      return saved ? r2ObjectFrom(saved) : null;
    },
    async put(key, body, options) {
      objects.set(key, { body, httpMetadata: options?.httpMetadata, uploaded: new Date() });
    },
  };

  const stretch = await f.fetch(`/v2/demo/measure?${WINDOW}&view=map&group=stretch&measure=stretch_time_lost`);
  assert.equal(stretch.status, 200);
  assert.match(stretch.headers.get("server-timing") ?? "", /store;desc=r2/);
  assert.equal(objects.size, 1);
});

test("a visitor who leaves mid-miss gets 503 while its own Engine call runs on and keeps the answer", async (t) => {
  const gate = Promise.withResolvers<void>();
  let upstreamAborted = false;
  const f = fixture(t, async (request) => {
    request.signal.addEventListener("abort", () => { upstreamAborted = true; });
    await gate.promise;
    return Response.json(ANSWER, {
      headers: { "x-transit-days-pending": "0", "server-timing": "engine;dur=300" },
    });
  });
  await f.fetch("/v2/cities");

  const path = `${MEASURE}&line=visitor-left`;
  const leave = new AbortController();
  const tasks: Promise<unknown>[] = [];
  const ctx = f.context({ waitUntil: (task) => { tasks.push(task); } });
  const left = worker.fetch(
    new Request(`https://data.yesid.dev${path}`, {
      headers: { origin: "https://transit1.yesid.dev" },
      signal: leave.signal,
    }),
    ctx,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  leave.abort();
  const r1 = await left;
  assert.equal(r1.status, 503);
  gate.resolve();
  while (tasks.length) await Promise.all(tasks.splice(0));
  assert.equal(upstreamAborted, false);
  assert.equal(f.requests.length, 1);

  // The next visitor reads the answer the first one's Engine call kept.
  const next = await f.fetch(path);
  assert.equal(next.status, 200);
  assert.deepEqual(await next.json(), ANSWER);
  assert.equal(next.headers.get("cache-status"), "Transit; hit");
  assert.equal(f.requests.length, 1);
});

const LIVE_ORIGIN = "https://live-origin.test";
const BUNDLE = "trips.0123456789ab.bin";

function stubLiveSources(
  f: ReturnType<typeof fixture>,
  { tunnel, r2 = () => new Response(null, { status: 404 }) }: {
    tunnel: (request: Request) => Response | Promise<Response>;
    r2?: (request: Request) => Response | Promise<Response>;
  },
) {
  Object.assign(f.env, {
    LIVE_ORIGIN,
    TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "fixture-key",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "fixture-secret",
  });
  const calls: { tunnel: Request[]; r2: Request[] } = { tunnel: [], r2: [] };
  f.setFetch(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin === LIVE_ORIGIN) {
      calls.tunnel.push(request);
      return tunnel(request);
    }
    assert.equal(url.host, "fixture.r2.cloudflarestorage.com");
    calls.r2.push(request);
    return r2(request);
  });
  return calls;
}

function snapshotBody(publishedAt: string, city = "demo") {
  return JSON.stringify({ city, version: 2, vehicle_positions: [], published_at: publishedAt, published_at_utc: publishedAt });
}

function jsonObject(body: string) {
  return new Response(body, {
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    },
  });
}

function rangeOf(bytes: Buffer, request: Request, headers: Record<string, string> = {}) {
  const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
  assert.ok(match);
  const [, start, last] = match;
  const body = bytes.subarray(Number(start), Number(last) + 1);
  return new Response(body, { status: 206, headers: {
    "content-type": "application/octet-stream",
    "content-length": String(body.length),
    "content-range": `bytes ${start}-${last}/${bytes.length}`,
    ...headers,
  } });
}

const isoAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

test("a fresh tunnel snapshot is served without reading R2, behind the same 5 s edge cache", async (t) => {
  const f = fixture(t);
  f.env.TRANSIT1_LIVE_ORIGIN_TOKEN = "origin-token";
  const body = snapshotBody(isoAgo(10));
  const calls = stubLiveSources(f, { tunnel: () => jsonObject(body) });
  const first = await f.fetch("/v2/demo/live");
  assert.equal(first.status, 200);
  assert.equal(await first.text(), body);
  assert.match(hdr(first, "server-timing"), /^src;desc=tunnel, cache;desc=miss/);
  const request = at(calls.tunnel, 0);
  assert.equal(new URL(request.url).pathname, "/live/v2/demo.json");
  assert.equal(request.headers.get("authorization"), "Bearer origin-token");
  assert.equal(request.redirect, "manual");
  assert.equal(calls.r2.length, 0);
  const second = await f.fetch("/v2/demo/live");
  assert.equal(await second.text(), body);
  assert.match(hdr(second, "server-timing"), /^src;desc=edge/);
  assert.equal(calls.tunnel.length, 1);
  assert.equal(at([...f.answers.values()], 0).ttl, 5);
});

test("the tunnel falls back to the engine token and refuses unsafe origins", async (t) => {
  const f = fixture(t);
  const calls = stubLiveSources(f, { tunnel: () => jsonObject(snapshotBody(isoAgo(1))) });
  await f.fetch("/v2/demo/live");
  assert.equal(at(calls.tunnel, 0).headers.get("authorization"), "Bearer fixture-token");
  for (const unsafe of ["http://live-origin.test", "https://user:pw@live-origin.test", "not a url"]) {
    f.answers.clear();
    f.env.LIVE_ORIGIN = unsafe;
    // An unusable origin leaves R2 alone in charge, which has no copy here.
    assert.equal((await f.fetch("/v2/demo/live")).status, 404);
  }
  assert.equal(calls.tunnel.length, 1);
  assert.equal(calls.r2.length, 3);
});

test("a failing, missing or stale tunnel copy is checked against R2 and the newer copy wins", async (t) => {
  const f = fixture(t);
  const newer = snapshotBody(isoAgo(60));
  let tunnel: (request: Request) => Response | Promise<Response> = () => new Response("boom", { status: 502 });
  let r2Body = newer;
  const calls = stubLiveSources(f, {
    tunnel: (request) => tunnel(request),
    r2: () => jsonObject(r2Body),
  });
  const read = async () => {
    f.answers.clear();
    const response = await f.fetch("/v2/demo/live");
    return { status: response.status, body: await response.text(), source: hdr(response, "server-timing") };
  };

  let result = await read();
  assert.equal(result.body, newer);
  assert.match(result.source, /^src;desc=r2/);

  tunnel = () => new Response(null, { status: 404 });
  assert.match((await read()).source, /^src;desc=r2/);

  // The 2.5 s timeout signal rejects the tunnel fetch.
  tunnel = (request) => {
    assert.ok(request.signal);
    return Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
  };
  result = await read();
  assert.match(result.source, /^src;desc=r2/);

  const stale = snapshotBody(isoAgo(600));
  tunnel = () => jsonObject(stale);
  result = await read();
  assert.equal(result.body, newer);
  assert.match(result.source, /^src;desc=r2/);

  r2Body = snapshotBody(isoAgo(900));
  result = await read();
  assert.equal(result.body, stale);
  assert.match(result.source, /^src;desc=tunnel/);

  calls.r2.length = 0;
  f.setFetch(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin === LIVE_ORIGIN) return jsonObject(stale);
    return new Response(null, { status: 500 });
  });
  result = await read();
  assert.equal(result.status, 200);
  assert.equal(result.body, stale);
});

test("live trips range an immutable tunnel bundle without an ETag check", async (t) => {
  const f = fixture(t);
  const trip = { trip_id: "t1", route_id: "10", stops: [] };
  const bytes = Buffer.from(JSON.stringify(trip));
  const index = JSON.stringify({
    version: 2, city: "demo", etag: null, bundle: BUNDLE,
    published_at_utc: isoAgo(5),
    feed: { family: "trip_updates", captured_at: isoAgo(20) },
    ranges: { "trip:t1": [0, bytes.length] },
  });
  const calls = stubLiveSources(f, {
    tunnel: (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/live/v2/demo/trips.json") return jsonObject(index);
      assert.equal(path, `/live/v2/bundles/demo/${BUNDLE}`);
      assert.equal(request.headers.get("if-match"), null);
      return rangeOf(bytes, request);
    },
  });
  const response = await f.fetch("/v2/demo/live-trips?trip=t1");
  assert.equal(response.status, 200);
  assert.deepEqual((await readJson<LiveTripsResult>(response)).trip_updates, [trip]);
  assert.match(hdr(response, "server-timing"), /^src;desc=tunnel/);
  assert.equal(calls.r2.length, 0);

  const board = await f.fetch("/v2/demo/live-arrivals?stops=s1");
  assert.equal(board.status, 200);
  assert.deepEqual((await readJson<LiveArrivalsBoard>(board)).arrivals, []);
  assert.match(hdr(board, "server-timing"), /^src;desc=tunnel/);
  assert.equal(calls.r2.length, 0);
});

test("R2 bundles resolve under live/v2/bundles and unsafe bundle names are refused", async (t) => {
  const f = fixture(t);
  delete f.env.LIVE_ORIGIN;
  const trip = { trip_id: "t1", stops: [] };
  const bytes = Buffer.from(JSON.stringify(trip));
  let bundle = BUNDLE;
  const requested: string[] = [];
  stubLiveStorage(f, (request) => {
    const path = new URL(request.url).pathname;
    requested.push(path);
    if (path === "/transit-clean/live/v2/demo/trips.json") {
      return jsonObject(JSON.stringify({
        version: 2, city: "demo", etag: '"legacy"', bundle,
        feed: { family: "trip_updates", captured_at: isoAgo(20) },
        ranges: { "trip:t1": [0, bytes.length] },
      }));
    }
    assert.equal(request.headers.get("if-match"), null);
    return rangeOf(bytes, request);
  });
  const response = await f.fetch("/v2/demo/live-trips?trip=t1");
  assert.equal(response.status, 200);
  assert.match(hdr(response, "server-timing"), /^src;desc=r2/);
  assert.deepEqual(requested, [
    "/transit-clean/live/v2/demo/trips.json",
    `/transit-clean/live/v2/bundles/demo/${BUNDLE}`,
  ]);
  for (const unsafe of ["../demo.json", "trips.bin", "trips.0123456789AB.bin", "bundles/trips.0123456789ab.bin"]) {
    bundle = unsafe;
    requested.length = 0;
    f.answers.clear();
    const refused = await f.fetch("/v2/demo/live-trips?trip=t1");
    assert.equal(refused.status, 503);
    assert.deepEqual(requested, ["/transit-clean/live/v2/demo/trips.json"]);
  }
});

test("non-JSON tunnel responses are rejected and tunnel errors with R2 404 return 503", async (t) => {
  const f = fixture(t);
  let tunnel: (request: Request) => Response = () => new Response("<html>error</html>", {
    status: 200,
    headers: { "content-type": "text/html", "content-length": "18" },
  });
  let r2: (request: Request) => Response = () => new Response(null, { status: 404 });
  stubLiveSources(f, {
    tunnel: (request) => tunnel(request),
    r2: (request) => r2(request),
  });

  // HTML 200 from tunnel + R2 404 must fail with 503, never cache HTML as JSON or return 404.
  const badType = await f.fetch("/v2/demo/live");
  assert.equal(badType.status, 503);
  assert.equal(f.answers.size, 0);

  // Tunnel 502 + R2 404 must return 503, not 404.
  tunnel = () => new Response("bad gateway", { status: 502 });
  const unavailable = await f.fetch("/v2/demo/live");
  assert.equal(unavailable.status, 503);

  // Tunnel 404 + R2 404 still returns 404.
  tunnel = () => new Response(null, { status: 404 });
  const missing = await f.fetch("/v2/demo/live");
  assert.equal(missing.status, 404);

  // Tunnel HTML 200 falls back to a valid R2 copy when present.
  const fallback = snapshotBody(isoAgo(30));
  tunnel = () => new Response("<html>error</html>", {
    status: 200,
    headers: { "content-type": "text/html", "content-length": "18" },
  });
  r2 = () => jsonObject(fallback);
  const recovered = await f.fetch("/v2/demo/live");
  assert.equal(recovered.status, 200);
  assert.equal(await recovered.text(), fallback);
  assert.match(hdr(recovered, "server-timing"), /^src;desc=r2/);
});

test("forwards route_type on standard measure and ranking queries, caches separately, and rejects invalid values", async (t) => {
  const f = fixture(t);
  const busMeasure = await f.fetch(`${MEASURE}&route_type=03`);
  assert.equal(busMeasure.status, 200);
  assert.equal(new URL(at(f.requests, -1).url).searchParams.get("route_type"), "3");

  // Normalized route_type=3 hits the same cache entry as route_type=03.
  const busMeasureCached = await f.fetch(`${MEASURE}&route_type=3`);
  assert.equal(busMeasureCached.status, 200);
  assert.equal(busMeasureCached.headers.get("cache-status"), "Transit; hit");
  assert.equal(f.requests.length, 1);

  // Different route_type and no route_type use distinct cache keys.
  assert.equal((await f.fetch(`${MEASURE}&route_type=1`)).status, 200);
  assert.equal((await f.fetch(MEASURE)).status, 200);
  assert.equal(f.requests.length, 3);
  assert.equal(new URL(at(f.requests, 1).url).searchParams.get("route_type"), "1");
  assert.equal(new URL(at(f.requests, 2).url).searchParams.has("route_type"), false);

  // Rankings also accept route_type and cache per mode.
  const busRanking = await f.fetch(`${RANKING}&route_type=3`);
  assert.equal(busRanking.status, 200);
  assert.equal(new URL(at(f.requests, -1).url).searchParams.get("route_type"), "3");
  const metroRanking = await f.fetch(`${RANKING}&route_type=1`);
  assert.equal(metroRanking.status, 200);
  assert.equal(new URL(at(f.requests, -1).url).searchParams.get("route_type"), "1");
  assert.equal(f.requests.length, 5);

  // Rejects non-numeric, negative, overly long, or repeated route_type values.
  for (const bad of [
    `${MEASURE}&route_type=bus`,
    `${MEASURE}&route_type=-1`,
    `${MEASURE}&route_type=10000`,
    `${MEASURE}&route_type=1&route_type=3`,
    `${RANKING}&route_type=bus`,
    `${RANKING}&route_type=-1`,
    `${RANKING}&route_type=10000`,
  ]) {
    assert.equal((await f.fetch(bad)).status, 400, bad);
  }
  assert.equal(f.requests.length, 5);
});

// Every question's cache keys, lifetimes and stored-answer keys, recorded before the question
// catalogue moved to the Engine. A changed key would discard every stored answer in production.
// Record again only after an intended change, with TRANSIT_RECORD_QUESTION_BEHAVIOUR=1.
const CACHE_BASELINE = resolve(import.meta.dirname, "./fixtures/question-cache-keys.json");
const CACHE_QUESTIONS = [
  MEASURE,
  `${MEASURE}&format=csv&lang=fr`,
  `${MEASURE}&include_method=0&group=day`,
  `/v2/demo/measure?measure=late&group=stop_id&view=map&${WINDOW}`,
  `/v2/demo/measure?measure=stretch_timing&group=stretch&view=map&${WINDOW}`,
  "/v2/demo/measure?measure=on_time&from=2020-01-02&to=2020-01-03",
  "/v2/demo/measure?measure=on_time&from=2020-01-03&to=2020-01-04",
  RANKING,
  `${RANKING}&limit=5&format=csv`,
  HEALTH,
  `/v2/demo/missing-data?${WINDOW}&group=week`,
  `/v2/demo/gps-integrity?${WINDOW}&format=csv`,
  "/v2/demo/blocks?date=2020-01-01&vehicle=V1",
  "/v2/demo/fleet-supply?date=2020-01-01&step=15",
  "/v2/demo/fleet-supply?date=2020-01-02&step=60",
  "/v2/demo/schedule-diff?before=2020-01-01&after=2020-01-02&line=L1",
  "/v2/demo/schedule-diff?before=2020-01-02&after=2020-01-03",
  "/v2/demo/feed-validation",
  "/v2/demo/feed-validation?date=2020-01-01",
  "/v2/demo/search-index",
  "/v2/demo/schedule-index",
  `/v2/demo/schedule-map?lines=${encodeURIComponent('["B","A"]')}`,
  "/v2/demo/corridor-map",
  "/v2/how-we-measure",
  "/v2/cities",
];

test("every question keeps its cache keys, lifetimes, stored keys and warm admission", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2020-01-03T14:00:00Z") });
  const observed: Record<string, unknown> = {};
  for (const warm of [false, true]) {
    for (const path of CACHE_QUESTIONS) {
      const f = fixture(t, (request) => {
        const url = new URL(request.url);
        const headers: Record<string, string> = { "x-transit-days-pending": "0" };
        if (url.searchParams.get("format") === "csv") {
          return new Response("a,b\r\n1,2\r\n", { headers: { ...headers, "content-type": "text/csv" } });
        }
        if (url.pathname === "/how-we-measure") return Response.json([{ id: "on_time" }], { headers });
        if (url.searchParams.get("view") === "map") return Response.json({ ...ANSWER, state: ["measured"] }, { headers });
        return Response.json(ANSWER, { headers });
      });
      const objects: string[] = [];
      f.env.QUESTION_ANSWERS = {
        async get() {
          return null;
        },
        async put(key) {
          objects.push(key);
        },
      };
      const provider = at(f.cities.providers, 0);
      provider.record_receipts = { "2020-01-01": "a".repeat(64), "2020-01-02": "b".repeat(64) };
      provider.stretch_receipts = { "2020-01-01": "c".repeat(64), "2020-01-02": "d".repeat(64) } as unknown as PublicCityProvider["stretch_receipts"];
      const target = warm ? path.replace("/v2/", "/v2/internal/warm/") : path;
      const response = await f.fetch(target, warm ? { authorization: "Bearer fixture-token" } : {});
      const first = {
        status: response.status,
        body: await response.text(),
        upstream: f.requests.map((request) => [request.url, request.headers.get("x-transit-warm")]),
        edge: [...f.answers].map(([key, entry]) => [key, entry.ttl]).sort(),
        kv: [...f.saved].map(([key, entry]) => [key, entry.expirationTtl ?? null, entry.metadata]).sort(),
        r2: objects.sort(),
        visitors: f.visitors.length,
      };
      // How long each answer stays fresh: ask again after 11 minutes and after 61 minutes.
      const asked: number[] = [];
      for (const minutes of [11, 50]) {
        t.mock.timers.tick(minutes * 60_000);
        await f.fetch(path);
        asked.push(f.requests.length);
      }
      t.mock.timers.setTime(new Date("2020-01-03T14:00:00Z").getTime());
      observed[`${warm ? "warm " : ""}${path}`] = { ...first, asked };
    }
  }
  if (process.env.TRANSIT_RECORD_QUESTION_BEHAVIOUR === "1") {
    const rows = Object.keys(observed).sort().map((key) => `${JSON.stringify(key)}: ${JSON.stringify(observed[key])}`);
    writeFileSync(CACHE_BASELINE, `{\n${rows.join(",\n")}\n}\n`);
  }
  const recorded = JSON.parse(readFileSync(CACHE_BASELINE, "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(observed).sort(), Object.keys(recorded).sort());
  for (const key of Object.keys(recorded)) assert.deepEqual(observed[key], recorded[key], key);
});

test("/v2/cities with Cache-Control: max-stale=0 returns newly opened networks once stale and keeps fresh hits cached", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-26T09:08:30Z") });
  let citiesOffline = false;
  const f = fixture(t);
  const originalEngineFetch = f.env.ENGINE!.fetch;
  f.env.ENGINE!.fetch = async (request) => {
    if (citiesOffline && new URL(request.url).pathname === "/cities") {
      return new Response("down", { status: 503 });
    }
    return originalEngineFetch(request);
  };

  // Warm the proxy before the Engine release.
  const before = await f.fetch("/v2/cities");
  assert.equal(before.status, 200);
  assert.equal(f.cityRequests.length, 1);

  // Engine releases translink and monttremblant at 09:08:58.
  const openedCatalog = parsePublicCityCatalog(JSON.stringify({
    ...f.cities,
    providers: [
      ...f.cities.providers,
      { id: "translink", timezone: "America/Vancouver" },
      { id: "monttremblant", timezone: "America/Toronto" },
    ],
  }))!;
  f.cities.providers = openedCatalog.providers;

  // Inside the 30 s window, max-stale=0 still serves the fresh edge copy without asking the Engine.
  t.mock.timers.tick(10_000);
  const stillFresh = await f.fetch("/v2/cities", { "cache-control": "max-stale=0" });
  assert.equal(stillFresh.status, 200);
  assert.equal(stillFresh.headers.get("x-transit-cache"), null);
  assert.equal(f.cityRequests.length, 1);

  // Past 30 s (09:09:30+), max-stale=0 awaits the Engine so the first ask sees the new networks.
  t.mock.timers.tick(21_000);
  const opened = await f.fetch("/v2/cities", { "cache-control": "max-stale=0" });
  assert.equal(opened.status, 200);
  assert.equal(opened.headers.get("x-transit-cache"), null);
  assert.equal(f.cityRequests.length, 2);
  const openedBody = await opened.json() as { providers: { id: string }[] };
  assert.ok(openedBody.providers.some(({ id }) => id === "translink"));
  assert.ok(openedBody.providers.some(({ id }) => id === "monttremblant"));

  // Evict edge and age past 30 s: stale KV copy also revalidates synchronously on max-stale=0.
  f.answers.clear();
  f.cities.providers = parsePublicCityCatalog(JSON.stringify({
    ...f.cities,
    providers: [...f.cities.providers, { id: "third-city", timezone: "America/Toronto" }],
  }))!.providers;
  t.mock.timers.tick(31_000);
  const fromStaleKv = await f.fetch("/v2/cities", { "cache-control": "max-stale=0" });
  assert.equal(fromStaleKv.status, 200);
  assert.equal(fromStaleKv.headers.get("x-transit-cache"), null);
  assert.equal(f.cityRequests.length, 3);
  const kvBody = await fromStaleKv.json() as { providers: { id: string }[] };
  assert.ok(kvBody.providers.some(({ id }) => id === "third-city"));

  // If the Engine fails when revalidating a stale copy, max-stale=0 still falls back to last-good.
  citiesOffline = true;
  t.mock.timers.tick(31_000);
  const lastGood = await f.fetch("/v2/cities", { "cache-control": "max-stale=0" });
  assert.equal(lastGood.status, 200);
  assert.equal(lastGood.headers.get("x-transit-cache"), "stale");
  assert.equal(lastGood.headers.get("x-transit-answer"), "last-good");
});

test("/v2/cities bounds stale max-stale=0 wait to ~700 ms, finishes in waitUntil, and gives /cities a timeout", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-12-26T09:08:30Z") });
  let pendingCities: PromiseWithResolvers<void> | null = null;
  let fetchStarted: PromiseWithResolvers<void> | null = null;
  let lastSignal: AbortSignal | undefined;
  const f = fixture(t);
  const originalEngineFetch = f.env.ENGINE!.fetch;
  f.env.ENGINE!.fetch = async (request) => {
    if (new URL(request.url).pathname === "/cities") {
      lastSignal = request.signal;
      fetchStarted?.resolve();
      if (pendingCities) await pendingCities.promise;
    }
    return originalEngineFetch(request);
  };
  const background: Promise<unknown>[] = [];
  const rawFetch = (path: string, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(`https://data.yesid.dev${path}`, {
        headers: { origin: "https://transit1.yesid.dev", ...headers },
      }),
      f.context({ waitUntil: (task) => { background.push(task); } }),
    );
  const drainBackground = async () => {
    while (background.length) await Promise.all(background.splice(0));
  };

  // Warm the proxy before the new network opens.
  assert.equal((await f.fetch("/v2/cities")).status, 200);
  assert.ok(lastSignal, "/cities fetch must pass a timeout AbortSignal");
  assert.equal(f.cityRequests.length, 1);

  // 31 s later the Engine lists translink, then monttremblant, taking 2 s and 8 s to answer.
  for (const [cityId, serverMs] of [["translink", 2_000], ["monttremblant", 8_000]] as const) {
    t.mock.timers.tick(31_000);
    f.cities.providers = parsePublicCityCatalog(JSON.stringify({
      ...f.cities,
      providers: [...f.cities.providers, { id: cityId, timezone: "America/Vancouver" }],
    }))!.providers;

    pendingCities = Promise.withResolvers<void>();
    fetchStarted = Promise.withResolvers<void>();
    const pendingStale = rawFetch("/v2/cities", { "cache-control": "max-stale=0" });
    await fetchStarted.promise;
    await Promise.resolve();
    let settled = false;
    void pendingStale.then(() => { settled = true; });
    t.mock.timers.tick(699);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(settled, false);

    // At 700 ms the proxy returns the kept list instead of blocking for 2 s or 8 s.
    t.mock.timers.tick(1);
    const kept = await pendingStale;
    assert.equal(kept.status, 200);
    assert.equal(kept.headers.get("x-transit-cache"), "stale");
    assert.equal(kept.headers.get("x-transit-answer"), null);

    // Server answers after 2 s / 8 s: waitUntil updates the cache and the next read sees the new city at once.
    t.mock.timers.tick(serverMs - 700);
    pendingCities.resolve();
    pendingCities = null;
    fetchStarted = null;
    await drainBackground();

    const fresh = await f.fetch("/v2/cities");
    assert.equal(fresh.status, 200);
    assert.equal(fresh.headers.get("x-transit-cache"), null);
    const body = await fresh.json() as { providers: { id: string }[] };
    assert.ok(body.providers.some(({ id }) => id === cityId), `${cityId} present after ${serverMs} ms`);
  }

  // A hanging Engine /cities request is aborted at the proxy's own 10 s timeout.
  t.mock.timers.tick(31_000);
  const hang = Promise.withResolvers<void>();
  pendingCities = hang;
  fetchStarted = Promise.withResolvers<void>();
  const hanging = rawFetch("/v2/cities", { "cache-control": "max-stale=0" });
  await fetchStarted.promise;
  await Promise.resolve();
  t.mock.timers.tick(700);
  const keptOnHang = await hanging;
  assert.equal(keptOnHang.status, 200);
  assert.equal(keptOnHang.headers.get("x-transit-cache"), "stale");
  assert.equal(lastSignal?.aborted, false);
  t.mock.timers.tick(9_300);
  assert.equal(lastSignal?.aborted, true, "/cities fetch must abort at the proxy timeout");
  hang.resolve();
  pendingCities = null;
  fetchStarted = null;
  await drainBackground();
});
