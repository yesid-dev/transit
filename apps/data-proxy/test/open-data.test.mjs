import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.ts";
import { readLiveArrivals } from "../src/live-arrivals.ts";

function memoryCache() {
  const entries = new Map();
  return {
    entries,
    async match(request) {
      const saved = entries.get(request.url);
      if (!saved) return undefined;
      return new Response(saved.body.slice(0), { status: saved.status, headers: saved.headers });
    },
    async put(request, response) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      entries.set(request.url, {
        status: response.status,
        headers: new Headers(response.headers),
        body: bytes,
      });
    },
    async delete(request) {
      return entries.delete(request.url);
    },
  };
}

function makeFixture(t, objects) {
  const cache = memoryCache();
  const prevCaches = globalThis.caches;
  globalThis.caches = { default: cache };
  t.after(() => {
    globalThis.caches = prevCaches;
  });

  const r2Gets = [];
  const r2Heads = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (input, init = {}) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== "test.r2.cloudflarestorage.com") {
      return prevFetch(input, init);
    }
    const key = url.pathname.replace(/^\/transit-clean\//, "");
    const item = objects.get(key);
    if (!item) return new Response("not found", { status: 404 });
    const bytes = item.body instanceof Uint8Array ? item.body : new TextEncoder().encode(item.body);
    const etag = item.etag ?? `"etag-${key}"`;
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
  t.after(() => {
    globalThis.fetch = prevFetch;
  });

  let admissions = 0;
  const env = {
    TRANSIT1_R2_ENDPOINT: "https://test.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "key-id",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "secret-key",
    TRANSIT1_ENGINE_ACCESS_TOKEN: "token-secret",
    QUESTION_LIMIT: {
      async limit() {
        admissions += 1;
        return { success: true };
      },
    },
  };
  const pending = [];
  const ctx = {
    waitUntil(promise) {
      pending.push(promise);
    },
  };
  const publicCities = new Set(["stm", "octranspo", "sto"]);
  return {
    cache,
    env,
    ctx,
    r2Gets,
    r2Heads,
    get admissions() {
      return admissions;
    },
    async flush() {
      await Promise.all(pending.splice(0));
    },
    async request(path, { method = "GET", headers = {} } = {}) {
      const res = await worker.fetch(
        new Request(`https://data.yesid.dev${path}`, { method, headers }),
        env,
        ctx,
        publicCities,
        new Map(),
        "stm",
      );
      await this.flush();
      return res;
    },
  };
}

test("serves /v2/open-data catalog, Frozen DuckLake, and Range-cached Parquet without attachment", async (t) => {
  const parquetBytes = new Uint8Array([0x50, 0x41, 0x52, 0x31, 1, 2, 3, 4, 5, 6, 7, 8, 0x50, 0x41, 0x52, 0x31]);
  const ducklakeBytes = new Uint8Array([0x44, 0x55, 0x43, 0x4b, 10, 20, 30, 40, 50, 60]);
  const objects = new Map([
    ["open-data/v1/catalog.json", { body: JSON.stringify({ format_version: 1, providers: [] }), etag: '"cat-1"' }],
    ["open-data/v1/transit.ducklake", { body: ducklakeBytes, etag: '"lake-1"' }],
    ["open-data/v1/snapshots/transit-0123456789abcdef.ducklake", { body: ducklakeBytes, etag: '"snap-1"' }],
    ["stm/2026-11-25/v13/stop_events.parquet", { body: parquetBytes, etag: '"pq-1"' }],
    ["private_city/2026-11-25/v13/stop_events.parquet", { body: parquetBytes, etag: '"pq-priv"' }],
  ]);
  const f = makeFixture(t, objects);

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

test("readLiveArrivals and /v2/{city}/live-arrivals merge, filter, and sort multi-stop arrivals", async (t) => {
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
  const objects = new Map([
    ["live/v2/stm/trips.json", { body: JSON.stringify(index), etag: '"idx-1"' }],
    ["live/v2/stm/trips.bin", { body: binBytes, etag: '"live-etag-1"' }],
  ]);
  const f = makeFixture(t, objects);

  const res = await f.request("/v2/stm/live-arrivals?stops=51234,51235&limit=5");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const board = await res.json();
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
  assert.equal(board.arrivals[0].minutes_away, 3);
  assert.equal(board.arrivals[2].delay_seconds, 120);

  // Line filter narrows results to line 80 only.
  const filtered = await (await f.request("/v2/stm/live-arrivals?stops=51234,51235&lines=80")).json();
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
