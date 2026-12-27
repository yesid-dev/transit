import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readLiveArrivals, type LiveArrivalsBoard } from "../src/live-arrivals.ts";
import { parseQuestion } from "../src/question-params.ts";
import { parsePublicCityCatalog } from "../src/validate.ts";
import type { FetchFn, ProxyBindings } from "../src/types.ts";
import worker from "../src/worker.ts";
import { createMemoryCache, createTestContext } from "./helpers/proxy-context.ts";

interface MockObject {
  body: string | Uint8Array;
  etag?: string;
}

function makeFixture(
  objects: Map<string, MockObject>,
  {
    publicCities = new Set(["stm", "octranspo", "sto"]),
    openDataCities = publicCities,
  }: { publicCities?: ReadonlySet<string>; openDataCities?: ReadonlySet<string> } = {},
) {
  const cache = createMemoryCache();
  const r2Gets: Array<{ key: string; range: string | null }> = [];
  const r2Heads: string[] = [];

  const fakeFetch: FetchFn = async (input, init = {}) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    assert.equal(url.hostname, "test.r2.cloudflarestorage.com");
    const key = url.pathname.replace(/^\/transit-clean\//, "");
    const item = objects.get(key);
    if (!item) return new Response("not found", { status: 404 });
    const bytes = item.body instanceof Uint8Array ? item.body : new TextEncoder().encode(item.body);
    const etag = item.etag ?? `"etag-${key}"`;
    const expected = req.headers.get("if-match");
    if (expected && expected !== etag) return new Response(null, { status: 412 });
    if (req.method === "HEAD") {
      r2Heads.push(key);
      return new Response(null, {
        status: 200,
        headers: { "content-length": String(bytes.byteLength), etag },
      });
    }
    r2Gets.push({ key, range: req.headers.get("range") });
    const range = req.headers.get("range");
    if (range && range.startsWith("bytes=")) {
      const [s, e] = range.slice(6).split("-").map(Number);
      assert.ok(s !== undefined && e !== undefined);
      const slice = bytes.subarray(s, e + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-length": String(slice.byteLength),
          "content-range": `bytes ${s}-${e}/${bytes.byteLength}`,
          etag,
        },
      });
    }
    return new Response(bytes, {
      status: 200,
      headers: { "content-length": String(bytes.byteLength), etag },
    });
  };

  let admissions = 0;
  let admitted = true;
  const env: ProxyBindings = {
    TRANSIT1_R2_ENDPOINT: "https://test.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "key-id",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "secret-key",
    TRANSIT1_ENGINE_ACCESS_TOKEN: "token-secret",
    QUESTION_LIMIT: {
      async limit() {
        admissions += 1;
        return { success: admitted };
      },
    },
  };
  const testCtx = createTestContext({
    env,
    cache,
    fetch: fakeFetch,
    publicCities,
    openDataCities,
    defaultCity: "stm",
  });
  return {
    cache,
    env,
    ctx: testCtx.ctx,
    r2Gets,
    r2Heads,
    get admissions() {
      return admissions;
    },
    refuse() {
      admitted = false;
    },
    flush: testCtx.flush,
    async request(path: string, { method = "GET", headers = {} }: { method?: string; headers?: Record<string, string> } = {}) {
      const res = await worker.fetch(
        new Request(`https://data.yesid.dev${path}`, { method, headers }),
        testCtx.ctx,
      );
      await testCtx.flush();
      return res;
    },
  };
}

test("serves /v2/open-data catalog, Frozen DuckLake, and Range-cached Parquet without attachment", async () => {
  const parquetBytes = new Uint8Array([0x50, 0x41, 0x52, 0x31, 1, 2, 3, 4, 5, 6, 7, 8, 0x50, 0x41, 0x52, 0x31]);
  const ducklakeBytes = new Uint8Array([0x44, 0x55, 0x43, 0x4b, 10, 20, 30, 40, 50, 60]);
  const objects = new Map<string, MockObject>([
    ["open-data/v1/catalog.json", { body: JSON.stringify({ format_version: 1, providers: [] }), etag: '"cat-1"' }],
    ["open-data/v1/transit.ducklake", { body: ducklakeBytes, etag: '"lake-1"' }],
    ["open-data/v1/snapshots/transit-0123456789abcdef.ducklake", { body: ducklakeBytes, etag: '"snap-1"' }],
    ["stm/2026-11-25/v13/stop_events.parquet", { body: parquetBytes, etag: '"pq-1"' }],
    ["private_city/2026-11-25/v13/stop_events.parquet", { body: parquetBytes, etag: '"pq-priv"' }],
  ]);
  const f = makeFixture(objects);

  // 1. Catalog JSON: miss -> Edge cache hit -> 304 on matching ETag.
  const cat1 = await f.request("/v2/open-data/catalog.json");
  assert.equal(cat1.status, 200);
  assert.equal(cat1.headers.get("access-control-allow-origin"), "*");
  assert.equal(cat1.headers.get("x-transit-cache"), "miss");
  assert.deepEqual(await cat1.json(), { format_version: 1, providers: [] });
  assert.equal(f.admissions, 1);

  const cat2 = await f.request("/v2/open-data/catalog.json");
  assert.equal(cat2.status, 200);
  assert.equal(cat2.headers.get("x-transit-cache"), "hit");
  assert.equal(f.admissions, 1); // Cache hit did not spend admission.

  const cat304 = await f.request("/v2/open-data/catalog.json", {
    headers: { "if-none-match": '"cat-1"' },
  });
  assert.equal(cat304.status, 304);

  // 2. Frozen DuckLake catalog + immutable snapshot support Range 206 and 416.
  const lakeRange = await f.request("/v2/open-data/catalog.ducklake", {
    headers: { range: "bytes=0-3" },
  });
  assert.equal(lakeRange.status, 206);
  assert.equal(lakeRange.headers.get("content-range"), "bytes 0-3/10");
  assert.deepEqual(new Uint8Array(await lakeRange.arrayBuffer()), ducklakeBytes.subarray(0, 4));

  const badRange = await f.request("/v2/open-data/catalog.ducklake", {
    headers: { range: "bytes=99-120" },
  });
  assert.equal(badRange.status, 416);

  const snap = await f.request("/v2/open-data/snapshots/transit-0123456789abcdef.ducklake", {
    method: "HEAD",
  });
  assert.equal(snap.status, 200);
  assert.equal(snap.headers.get("content-length"), "10");

  // 3. Immutable Parquet Range reads are Edge-cached and omit Content-Disposition: attachment.
  const pqHead = await f.request("/v2/open-data/files/stm/2026-11-25/v13/stop_events.parquet", {
    method: "HEAD",
  });
  assert.equal(pqHead.status, 200);
  assert.equal(pqHead.headers.get("content-length"), "16");
  assert.equal(pqHead.headers.get("content-disposition"), null);

  const pqMiss = await f.request("/v2/open-data/files/stm/2026-11-25/v13/stop_events.parquet", {
    headers: { range: "bytes=12-15" },
  });
  assert.equal(pqMiss.status, 206);
  assert.equal(pqMiss.headers.get("x-transit-cache"), "miss");
  assert.equal(pqMiss.headers.get("content-range"), "bytes 12-15/16");
  assert.deepEqual(new Uint8Array(await pqMiss.arrayBuffer()), parquetBytes.subarray(12, 16));
  const getsBeforeHit = f.r2Gets.length;
  const admissionsBeforeHit = f.admissions;

  const pqHit = await f.request("/v2/open-data/files/stm/2026-11-25/v13/stop_events.parquet", {
    headers: { range: "bytes=12-15" },
  });
  assert.equal(pqHit.status, 206);
  assert.equal(pqHit.headers.get("x-transit-cache"), "hit");
  assert.equal(f.r2Gets.length, getsBeforeHit);
  assert.equal(f.admissions, admissionsBeforeHit);

  // 4. Private city and invalid table names are refused before touching R2.
  const headsBefore = f.r2Heads.length;
  assert.equal(
    (await f.request("/v2/open-data/files/private_city/2026-11-25/v13/stop_events.parquet")).status,
    404,
  );
  assert.equal(
    (await f.request("/v2/open-data/files/stm/2026-11-25/v13/manifest.json")).status,
    404,
  );
  assert.equal(f.r2Heads.length, headsBefore);
});

const DAY_FILE = "stm/2026-11-25/v13/stop_events.parquet";
const DAY_URL = `/v2/open-data/files/${DAY_FILE}`;

function rebuildFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-30T12:00:00Z") });
  const objects = new Map<string, MockObject>();
  const store = (body: string, etag: string) => objects.set(DAY_FILE, { body, etag });
  store("old-old-old-", '"old"');
  const f = makeFixture(objects);
  const read = async (range: string) => {
    const response = await f.request(DAY_URL, { headers: { range: `bytes=${range}` } });
    return [
      response.status, await response.text(), response.headers.get("etag"),
      response.headers.get("content-range"), response.headers.get("x-transit-cache"),
    ];
  };
  return { f, r2Gets: f.r2Gets, r2Heads: f.r2Heads, cache: f.cache, request: f.request, objects, store, read };
}

test("parts of a rebuilt open-data file always come with their own tag and size", async (t) => {
  const { store, read, request } = rebuildFixture(t);
  assert.deepEqual(await read("0-3"), [206, "old-", '"old"', "bytes 0-3/12", "miss"]);
  store("new-new-new-new-", '"new"');

  // Within five minutes a kept part is still the whole truth about the old file.
  assert.deepEqual(await read("0-3"), [206, "old-", '"old"', "bytes 0-3/12", "hit"]);
  // A part that was not kept shows that the file changed, and from then on only the new one is served.
  assert.deepEqual(await read("4-7"), [206, "new-", '"new"', "bytes 4-7/16", "miss"]);
  assert.deepEqual(await read("0-3"), [206, "new-", '"new"', "bytes 0-3/16", "miss"]);
  assert.deepEqual(await read("0-3"), [206, "new-", '"new"', "bytes 0-3/16", "hit"]);
  const head = await request(DAY_URL, { method: "HEAD" });
  assert.deepEqual([head.headers.get("content-length"), head.headers.get("etag")], ["16", '"new"']);
});

test("a rebuilt open-data file is new everywhere after five minutes, and its end is found at once", async (t) => {
  const { store, read } = rebuildFixture(t);
  await read("0-3");
  store("new-new-new-new-", '"new"');
  // The new catalog names an end that lies past the old file.
  assert.deepEqual(await read("12-15"), [206, "new-", '"new"', "bytes 12-15/16", "miss"]);

  store("newest", '"newest"');
  t.mock.timers.tick(301_000);
  assert.deepEqual(await read("0-3"), [206, "newe", '"newest"', "bytes 0-3/6", "miss"]);
  assert.deepEqual((await read("40-43")).slice(0, 2), [416, ""]);
});

test("a closed day's open-data file costs one storage look every five minutes and no new read", async (t) => {
  const { read, r2Gets, r2Heads } = rebuildFixture(t);
  await read("0-3");
  for (let minutes = 0; minutes < 60; minutes++) {
    t.mock.timers.tick(60_000);
    assert.equal((await read("0-3"))[4], "hit");
  }
  assert.equal(r2Gets.length, 1);
  assert.ok(r2Heads.length <= 13, `${r2Heads.length} looks`);
});

test("an open-data file that is away is never kept as gone", async (t) => {
  const { objects, store, read, request } = rebuildFixture(t);
  await read("0-3");
  objects.clear();
  const away = await request(DAY_URL, { headers: { range: "bytes=4-7" } });
  assert.equal(away.status, 503);
  assert.equal(away.headers.get("retry-after"), "60");
  assert.equal(away.headers.get("cache-control"), "no-store");
  assert.deepEqual(await away.json(), { message: "this file is being replaced, try again later" });
  t.mock.timers.tick(301_000);
  assert.equal((await request(DAY_URL, { method: "HEAD" })).status, 404);

  store("new-new-new-new-", '"new"');
  assert.deepEqual(await read("0-3"), [206, "new-", '"new"', "bytes 0-3/16", "miss"]);
});

test("hundreds of plain open-data lookups in a row are all answered and spend no admission", async (t) => {
  const { f, objects, r2Gets, r2Heads, request } = rebuildFixture(t);
  f.refuse();
  const files = Array.from({ length: 500 }, (_, index) => {
    const day = new Date(Date.UTC(2025, 0, 1 + index)).toISOString().slice(0, 10);
    return `stm/${day}/v13/trip_days.parquet`;
  });
  for (const key of files) objects.set(key, { body: "PAR1", etag: `"${key}"` });
  for (const key of files) {
    const looked = await request(`/v2/open-data/files/${key}`, { method: "HEAD" });
    assert.deepEqual([looked.status, looked.headers.get("content-length")], [200, "4"]);
  }
  assert.equal((await request(DAY_URL.replace("stop_events", "alerts"), { method: "HEAD" })).status, 404);
  assert.equal(f.admissions, 0);
  assert.deepEqual([r2Heads.length, r2Gets.length], [500, 0]);
  // The body still needs one.
  assert.equal((await request(`/v2/open-data/files/${files[0]}`)).status, 503);
  assert.deepEqual([f.admissions, r2Gets.length], [1, 0]);
});

test("a repeated open-data range past the end costs an admission before storage is asked again", async (t) => {
  const { f, read, r2Gets, r2Heads } = rebuildFixture(t);
  await read("0-3");
  const reads = () => r2Gets.length + r2Heads.length;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const [admissions, before] = [f.admissions, reads()];
    assert.equal((await read("40-43"))[0], 416);
    assert.deepEqual([f.admissions, reads()], [admissions + 1, before + 1]);
  }
  f.refuse();
  const before = reads();
  for (let attempt = 0; attempt < 3; attempt++) assert.equal((await read("40-43"))[0], 503);
  assert.equal(reads(), before);
});

test("an open-data request is admitted once, also when it looks at storage twice", async (t) => {
  const { f, store, read, r2Gets, r2Heads, request } = rebuildFixture(t);
  await read("0-3");
  assert.equal(f.admissions, 1);
  await read("0-3");
  assert.equal(f.admissions, 1, "kept entries are free");
  store("new-new-new-new-", '"new"');
  await read("4-7");
  assert.equal(f.admissions, 2, "a second look belongs to the same request");

  f.refuse();
  const before = r2Gets.length + r2Heads.length;
  assert.equal((await request(DAY_URL, { headers: { "if-match": '"other"' } })).status, 503);
  assert.equal(r2Gets.length + r2Heads.length, before);
});

test("a reader that names its version with If-Match gets that version or 412", async (t) => {
  // DuckDB 2.0.1 sends If-Match with every range.
  const { store, request } = rebuildFixture(t);
  const ask = async (range: string, tag: string) => {
    const response = await request(DAY_URL, { headers: { range: `bytes=${range}`, "if-match": tag } });
    return [response.status, response.status === 206 ? await response.text() : null, response.headers.get("etag")];
  };
  assert.deepEqual(await ask("0-3", '"old"'), [206, "old-", '"old"']);
  store("new-new-new-new-", '"new"');
  // The old file is gone, so its reader is told rather than given a part of the new one.
  assert.deepEqual(await ask("4-7", '"old"'), [412, null, '"new"']);
  assert.deepEqual(await ask("0-3", '"old"'), [412, null, '"new"']);
  assert.deepEqual(await ask("4-7", '"new"'), [206, "new-", '"new"']);
  assert.deepEqual(await ask("4-7", "*"), [206, "new-", '"new"']);

  // A reader that knows a newer version than the kept tag is not refused for it.
  store("newest-newest", '"newest"');
  assert.deepEqual(await ask("0-3", '"newest"'), [206, "newe", '"newest"']);

  const preflight = await request(DAY_URL, { method: "OPTIONS" });
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /\bIf-Match\b/);
});

test("a kept part without a tag is not used", async (t) => {
  const { cache, read } = rebuildFixture(t);
  await read("4-7");
  const untagged = new Response("????", { headers: { "cache-control": "public, max-age=604800" } });
  await cache.put(`https://data.yesid.dev/__transit_open_data_cache/v1/body/${DAY_FILE}?range=0-3`, untagged);
  assert.deepEqual(await read("0-3"), [206, "old-", '"old"', "bytes 0-3/12", "miss"]);
});

test("a size and tag kept by the release before this one are not used", async (t) => {
  const { cache, store, read } = rebuildFixture(t);
  const kept = new Response(JSON.stringify({ size: 12, etag: '"old"' }), {
    headers: { "cache-control": "public, max-age=604800" },
  });
  await cache.put(`https://data.yesid.dev/__transit_open_data_cache/v1/head/${DAY_FILE}`, kept);
  store("new-new-new-new-", '"new"');
  assert.deepEqual(await read("0-3"), [206, "new-", '"new"', "bytes 0-3/16", "miss"]);
});

test("refuses /v2/open-data/files for a public city without open-data redistribution", async () => {
  const parquetBytes = new Uint8Array([0x50, 0x41, 0x52, 0x31, 1, 2, 3, 4]);
  const objects = new Map<string, MockObject>([
    ["stm/2026-11-25/v13/stop_events.parquet", { body: parquetBytes, etag: '"pq-stm"' }],
    ["unlicensed/2026-11-25/v13/stop_events.parquet", { body: parquetBytes, etag: '"pq-unlic"' }],
  ]);
  const f = makeFixture(objects, {
    publicCities: new Set(["stm", "unlicensed"]),
    openDataCities: new Set(["stm"]),
  });

  const allowed = await f.request("/v2/open-data/files/stm/2026-11-25/v13/stop_events.parquet", {
    method: "HEAD",
  });
  assert.equal(allowed.status, 200);

  const headsBefore = f.r2Heads.length;
  const refused = await f.request(
    "/v2/open-data/files/unlicensed/2026-11-25/v13/stop_events.parquet",
    { method: "HEAD" },
  );
  assert.equal(refused.status, 404);
  assert.equal(f.r2Heads.length, headsBefore);
});

test("readLiveArrivals and /v2/{city}/live-arrivals merge, filter, and sort multi-stop arrivals", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const stop1Payload = JSON.stringify([
    ["T_LATE", "80", 0, "20261204", "14:00:00", "SCHEDULED", 120, 5, nowSec + 600, null, 120, null, "SCHEDULED", nowSec + 480, null, "Du Parc Nord"],
    ["T_PAST", "80", 0, "20261204", "13:00:00", "SCHEDULED", 0, 5, nowSec - 180, null, 0, null, "SCHEDULED", nowSec - 180, null, "Du Parc Nord"],
  ]);
  const stop2Payload = JSON.stringify([
    ["T_SOON", "55", 1, "20261204", "14:05:00", "SCHEDULED", 0, 3, nowSec + 180, null, 0, null, "SCHEDULED", nowSec + 180, null, "Saint-Laurent Sud"],
    ["T_CANC", "80", 0, "20261204", "14:10:00", "CANCELED", null, 3, nowSec + 360, null, null, null, "SCHEDULED", nowSec + 360, null, "Du Parc Nord"],
  ]);
  const binBytes = new TextEncoder().encode(stop1Payload + stop2Payload);
  const s1Len = new TextEncoder().encode(stop1Payload).byteLength;
  const s2Len = new TextEncoder().encode(stop2Payload).byteLength;
  const index = {
    version: 2,
    city: "stm",
    etag: '"live-etag-1"',
    feed: {
      family: "trip_updates",
      captured_at_utc: new Date((nowSec - 15) * 1000).toISOString(),
      feed_timestamp_utc: new Date((nowSec - 20) * 1000).toISOString(),
    },
    ranges: {
      "stop:51234": [0, s1Len],
      "stop:51235": [s1Len, s2Len],
    },
  };
  const objects = new Map<string, MockObject>([
    ["live/v2/stm/trips.json", { body: JSON.stringify(index), etag: '"idx-1"' }],
    ["live/v2/stm/trips.bin", { body: binBytes, etag: '"live-etag-1"' }],
  ]);
  const f = makeFixture(objects);

  const res = await f.request("/v2/stm/live-arrivals?stops=51234,51235&limit=5");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const board = await res.json() as LiveArrivalsBoard;
  assert.equal(board.city, "stm");
  assert.deepEqual(board.stops, ["51234", "51235"]);
  assert.equal(board.feed.stale, false);
  // T_PAST is filtered out; remaining 3 are sorted by earliest ETA: T_SOON (+3m), T_CANC (+6m), T_LATE (+10m).
  assert.deepEqual(
    board.arrivals.map((a) => [a.trip_id, a.route_id, a.status]),
    [
      ["T_SOON", "55", "scheduled"],
      ["T_CANC", "80", "cancelled"],
      ["T_LATE", "80", "scheduled"],
    ],
  );
  assert.equal(board.arrivals[0]?.minutes_away, 3);
  assert.equal(board.arrivals[2]?.delay_seconds, 120);

  // Line filter narrows results to line 80 only.
  const filtered = await (await f.request("/v2/stm/live-arrivals?stops=51234,51235&lines=80")).json() as LiveArrivalsBoard;
  assert.deepEqual(filtered.arrivals.map((a) => a.trip_id), ["T_CANC", "T_LATE"]);

  // Validation guards: missing stops, >10 stops, out-of-range limit, private city.
  assert.equal((await f.request("/v2/stm/live-arrivals")).status, 400);
  assert.equal(
    (await f.request("/v2/stm/live-arrivals?stops=1,2,3,4,5,6,7,8,9,10,11")).status,
    400,
  );
  assert.equal((await f.request("/v2/stm/live-arrivals?stops=51234&limit=51")).status, 400);
  assert.equal((await f.request("/v2/private_city/live-arrivals?stops=51234")).status, 404);
  assert.equal(typeof readLiveArrivals, "function");
});

test("readLiveArrivals maps GTFS-RT integer relationships, enforces 1-hour cancelled window, and reads feed.source_at", async () => {
  const nowMs = Date.parse("2026-12-07T18:37:00.000Z");
  const nowSec = Math.floor(nowMs / 1000);
  const capturedIso = new Date((nowSec - 15) * 1000).toISOString();
  const sourceIso = new Date((nowSec - 20) * 1000).toISOString();

  // Positional stop-report rows matching apps/db/src/transit_ops/live/trip_partitions.py:
  // [trip_id, route_id, dir, date, time, trip_rel, delay, seq, arr, dep, arr_delay, dep_delay, stop_rel, sched_arr, sched_dep, headsign]
  const stopPayload = JSON.stringify([
    // 0: ordinary scheduled trip (0, 0) -> "scheduled"
    ["T_SCHED", "80", 0, "20261207", "13:40:00", 0, 30, 2, nowSec + 120, null, 30, null, 0, nowSec + 90, null, "Nord"],
    // 1: GTFS-RT DUPLICATED trip (6, 0) is an extra running trip, not deleted -> "scheduled"
    ["T_DUP", "80", 0, "20261207", "13:42:00", 6, 0, 2, nowSec + 180, null, 0, null, 0, nowSec + 180, null, "Nord"],
    // 2: GTFS-RT stop SKIPPED (0, 1) -> "skipped"
    ["T_SKIP", "80", 0, "20261207", "13:45:00", 0, null, 2, null, null, null, null, 1, nowSec + 240, null, "Nord"],
    // 3: GTFS-RT stop NO_DATA (0, 2) -> "no_data"
    ["T_NODATA", "80", 0, "20261207", "13:48:00", 0, null, 2, null, null, null, null, 2, nowSec + 300, null, "Nord"],
    // 4: GTFS-RT trip CANCELED (3, 0) within 1 hour (+10m) -> included as "cancelled"
    ["T_CANC_NEAR", "80", 0, "20261207", "13:50:00", 3, null, 2, null, null, null, null, 0, nowSec + 600, null, "Nord"],
    // 5: GTFS-RT trip DELETED (7, 0) within 1 hour (+20m) -> included as "cancelled"
    ["T_DEL_NEAR", "80", 0, "20261207", "14:00:00", 7, null, 2, nowSec + 1200, null, null, null, 0, null, null, "Nord"],
    // 6: GTFS-RT trip CANCELED (3, 1) > 1 hour (+61m) -> excluded by CANCELLED_HORIZON_SECONDS
    ["T_CANC_FAR", "80", 0, "20261207", "14:40:00", 3, null, 2, null, null, null, null, 1, nowSec + 3660, null, "Nord"],
    // 7: GTFS-RT trip DELETED (7, 0) > 1 hour (+90m) -> excluded by CANCELLED_HORIZON_SECONDS
    ["T_DEL_FAR", "80", 0, "20261207", "15:10:00", 7, null, 2, nowSec + 5400, null, null, null, 0, null, null, "Nord"],
    // 8: scheduled trip > 1 hour (+95m) -> still included as "scheduled"
    ["T_SCHED_FAR", "80", 0, "20261207", "15:15:00", 0, 0, 2, nowSec + 5700, null, 0, null, 0, nowSec + 5700, null, "Nord"],
    // 9: legacy text values ("DELETED", "SKIPPED", "NO_DATA") continue to map cleanly
    ["T_TEXT_DEL", "80", 0, "20261207", "14:05:00", "DELETED", null, 2, null, null, null, null, "SCHEDULED", nowSec + 1500, null, "Nord"],
    ["T_TEXT_SKIP", "80", 0, "20261207", "14:06:00", "SCHEDULED", null, 2, null, null, null, null, "SKIPPED", nowSec + 1560, null, "Nord"],
    ["T_TEXT_NODATA", "80", 0, "20261207", "14:07:00", "SCHEDULED", null, 2, null, null, null, null, "NO_DATA", nowSec + 1620, null, "Nord"],
  ]);
  const binBytes = new TextEncoder().encode(stopPayload);
  const index = {
    version: 2,
    city: "stm",
    etag: '"live-etag-int"',
    feed: {
      family: "trip_updates",
      captured_at: capturedIso,
      source_at: sourceIso,
      fresh_for_seconds: 90,
      source_lag_seconds: 30,
      read_failed: false,
    },
    ranges: {
      "stop:51234": [0, binBytes.byteLength],
    },
  };
  const store = {
    async get(key: string) {
      if (key === "live/v2/stm/trips.json") {
        return {
          body: null,
          size: JSON.stringify(index).length,
          etag: '"idx-int"',
          async json() {
            return index;
          },
        };
      }
      if (key === "live/v2/stm/trips.bin") {
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(binBytes);
              controller.close();
            },
          }),
          size: binBytes.byteLength,
          etag: '"live-etag-int"',
          async json() {
            return JSON.parse(stopPayload);
          },
        };
      }
      return null;
    },
  };

  const stmCity = parsePublicCityCatalog(
    JSON.stringify({ providers: [{ id: "stm", timezone: "America/Toronto" }] }),
  )!.providers[0]!.id;
  const parsedArrivals = parseQuestion(
    new URL("https://data.yesid.dev/v2/stm/live-arrivals?stops=51234&limit=20"),
  )!.arrivals!;
  const board = await readLiveArrivals(
    store as unknown as Parameters<typeof readLiveArrivals>[0],
    stmCity,
    parsedArrivals,
    { nowMs },
  );
  assert.ok(board);
  assert.deepEqual(board.feed, {
    captured_at_utc: capturedIso,
    feed_timestamp_utc: sourceIso,
    age_seconds: 15,
    stale: false,
  });
  assert.deepEqual(
    board.arrivals.map((entry) => [entry.trip_id, entry.status]),
    [
      ["T_SCHED", "scheduled"],
      ["T_DUP", "scheduled"],
      ["T_SKIP", "skipped"],
      ["T_NODATA", "no_data"],
      ["T_CANC_NEAR", "cancelled"],
      ["T_DEL_NEAR", "cancelled"],
      ["T_TEXT_DEL", "cancelled"],
      ["T_TEXT_SKIP", "skipped"],
      ["T_TEXT_NODATA", "no_data"],
      ["T_SCHED_FAR", "scheduled"],
    ],
  );

  // When captured_at is null, age_seconds falls back to source_at.
  const noCapturedIndex = {
    ...index,
    etag: '"live-etag-nocap"',
    feed: { ...index.feed, captured_at: null },
  };
  const noCapturedObjects = new Map<string, MockObject>([
    ["live/v2/stm/trips.json", { body: JSON.stringify(noCapturedIndex), etag: '"idx-nocap"' }],
    ["live/v2/stm/trips.bin", { body: binBytes, etag: '"live-etag-nocap"' }],
  ]);
  const f = makeFixture(noCapturedObjects);
  const httpBoard = await (
    await f.request("/v2/stm/live-arrivals?stops=51234&limit=20")
  ).json() as LiveArrivalsBoard;
  assert.equal(httpBoard.feed.captured_at_utc, null);
  assert.equal(httpBoard.feed.feed_timestamp_utc, sourceIso);
  assert.ok(typeof httpBoard.feed.age_seconds === "number" && httpBoard.feed.age_seconds >= 0);
});
