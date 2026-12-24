import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_CACHEABLE_BASEMAP_BYTES } from "../src/basemap.ts";
import type { FetchFn, ProxyBindings } from "../src/types.ts";
import worker from "../src/worker.ts";
import { createMemoryCache, createTestContext, type MemoryEdgeCache } from "./helpers/proxy-context.ts";

const BASEMAP_URL = "https://data.yesid.dev/v2/stm/basemap/montreal.pmtiles";
const OBJECT_PATH = "/transit-clean/basemaps/v1/stm/montreal.pmtiles";
const CLEAN_STORAGE_ENV: ProxyBindings = {
  TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
  TRANSIT1_R2_READ_ACCESS_KEY_ID: "test-key",
  TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "test-secret",
};

interface StoredObject {
  bytes: Uint8Array;
  etag: string;
}

interface StorageCall {
  method: string;
  range: string | null;
  ifMatch: string | null;
}

/** Clean storage that answers HEAD, ranged GET and If-Match the way R2's S3 API does. */
function cleanStorage(initial: StoredObject | null) {
  let object = initial;
  const calls: StorageCall[] = [];
  const fetch: FetchFn = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, OBJECT_PATH);
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    const range = headers.get("range");
    const ifMatch = headers.get("if-match");
    calls.push({ method, range, ifMatch });
    if (!object) return new Response("missing", { status: 404 });
    if (ifMatch && ifMatch !== object.etag) return new Response("changed", { status: 412 });
    const size = object.bytes.byteLength;
    const base = {
      etag: object.etag,
      "content-type": "application/vnd.pmtiles",
      "cache-control": "public, max-age=3600",
    };
    if (method === "HEAD") return new Response(null, { headers: { ...base, "content-length": String(size) } });
    if (!range) return new Response(object.bytes, { headers: { ...base, "content-length": String(size) } });
    const match = /^bytes=(\d+)-(\d+)$/.exec(range);
    assert.ok(match, `clean storage expects a normalized range, got ${range}`);
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), size - 1);
    const part = object.bytes.subarray(start, end + 1);
    return new Response(part, {
      status: 206,
      headers: { ...base, "content-length": String(part.byteLength), "content-range": `bytes ${start}-${end}/${size}` },
    });
  };
  return {
    fetch,
    calls,
    replace(next: StoredObject | null) {
      object = next;
    },
  };
}

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

function harness(storage: ReturnType<typeof cleanStorage>, cache: MemoryEdgeCache = createMemoryCache()) {
  const run = async (init: RequestInit = {}, url = BASEMAP_URL): Promise<Response> => {
    const test = createTestContext({
      env: CLEAN_STORAGE_ENV,
      cache,
      fetch: storage.fetch,
      publicCities: new Set(["stm"]),
    });
    const response = await worker.fetch(new Request(url, init), test.ctx);
    await test.flush();
    return response;
  };
  return { run, cache };
}

test("a basemap range is read once from clean storage and then served from the edge under any spelling", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run, cache } = harness(storage);

  const cold = await run({ headers: { range: "bytes=196-199" } });
  assert.equal(cold.status, 206);
  assert.equal(cold.headers.get("content-range"), "bytes 196-199/200");
  assert.equal(cold.headers.get("content-length"), "4");
  assert.equal(cold.headers.get("accept-ranges"), "bytes");
  assert.equal(cold.headers.get("etag"), '"basemap-rev-1"');
  assert.equal(cold.headers.get("cache-control"), "public, max-age=3600");
  assert.equal(cold.headers.get("x-transit-cache"), "miss");
  assert.equal(cold.headers.get("x-transit-source"), "clean");
  assert.match(cold.headers.get("access-control-expose-headers") ?? "", /\bX-Transit-Cache\b/);
  assert.equal(await cold.text(), "TAIL");
  assert.deepEqual(storage.calls, [
    { method: "HEAD", range: null, ifMatch: null },
    { method: "GET", range: "bytes=196-199", ifMatch: '"basemap-rev-1"' },
  ]);
  const bodyKeys = [...cache.entries.keys()].filter((key) => key.includes("/__transit_basemap_cache/v1/body/"));
  assert.deepEqual(bodyKeys, [
    "https://data.yesid.dev/__transit_basemap_cache/v1/body/basemaps/v1/stm/montreal.pmtiles?etag=%22basemap-rev-1%22&range=196-199",
  ]);

  // The same bytes asked for three ways are one edge entry and reach clean storage no more.
  for (const range of ["bytes=196-199", "bytes=-4", "bytes=196-", "bytes=196-260"]) {
    const warm = await run({ headers: { range } });
    assert.equal(warm.status, 206);
    assert.equal(warm.headers.get("x-transit-cache"), "hit");
    assert.equal(warm.headers.get("content-range"), "bytes 196-199/200");
    assert.equal(warm.headers.get("content-length"), "4");
    assert.equal(await warm.text(), "TAIL");
  }
  assert.equal(storage.calls.length, 2);
});

test("HEAD and a matching If-None-Match answer from the kept metadata without clean storage", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run } = harness(storage);

  const head = await run({ method: "HEAD", headers: { range: "bytes=0-15" } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "200");
  assert.equal(head.headers.get("x-transit-cache"), "miss");
  assert.equal(await head.text(), "");
  assert.equal(storage.calls.length, 1);

  const again = await run({ method: "HEAD" });
  assert.equal(again.status, 200);
  assert.equal(again.headers.get("x-transit-cache"), "hit");
  const revalidated = await run({ headers: { "if-none-match": 'W/"basemap-rev-1"', range: "bytes=0-15" } });
  assert.equal(revalidated.status, 304);
  assert.equal(revalidated.headers.get("etag"), '"basemap-rev-1"');
  assert.equal(await revalidated.text(), "");
  assert.equal(storage.calls.length, 1);
});

test("an unsatisfiable range is a 416 with the object size, and a malformed one the whole object as 206", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run } = harness(storage);

  const beyond = await run({ headers: { range: "bytes=200-" } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get("content-range"), "bytes */200");
  assert.equal(beyond.headers.get("cache-control"), "no-store");
  assert.equal(await beyond.text(), "");
  assert.deepEqual(storage.calls.map(({ method }) => method), ["HEAD"]);

  const malformed = await run({ headers: { range: "bytes=3-2" } });
  assert.equal(malformed.status, 206);
  assert.equal(malformed.headers.get("content-range"), "bytes 0-199/200");
  assert.equal(await malformed.text(), "P".repeat(196) + "TAIL");

  const full = await run();
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-range"), null);
  assert.equal(full.headers.get("content-length"), "200");
  assert.equal(await full.text(), "P".repeat(196) + "TAIL");
});

test("an If-Range for another generation gets the whole current object", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run } = harness(storage);
  const stale = await run({ headers: { range: "bytes=196-199", "if-range": '"basemap-rev-0"' } });
  assert.equal(stale.status, 200);
  assert.equal(stale.headers.get("content-range"), null);
  assert.equal((await stale.text()).length, 200);
  const current = await run({ headers: { range: "bytes=196-199", "if-range": '"basemap-rev-1"' } });
  assert.equal(current.status, 206);
  assert.equal(await current.text(), "TAIL");
});

test("a republished basemap never mixes bytes from its old generation", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run, cache } = harness(storage);
  assert.equal(await (await run({ headers: { range: "bytes=196-199" } })).text(), "TAIL");

  storage.replace({ bytes: text("Q".repeat(196) + "NEW!"), etag: '"basemap-rev-2"' });
  storage.calls.length = 0;
  // The kept HEAD still names rev-1. A range not kept yet is read under If-Match, fails, and is read directly.
  const changed = await run({ headers: { range: "bytes=0-3" } });
  assert.equal(changed.status, 206);
  assert.equal(changed.headers.get("etag"), '"basemap-rev-2"');
  assert.equal(await changed.text(), "QQQQ");
  assert.deepEqual(storage.calls.map(({ method, ifMatch }) => [method, ifMatch]), [
    ["GET", '"basemap-rev-1"'],
    ["GET", null],
  ]);
  assert.equal(cache.entries.has("https://data.yesid.dev/__transit_basemap_cache/v1/head/basemaps/v1/stm/montreal.pmtiles"), false);

  // The next reader learns rev-2 and never sees the rev-1 tail it kept before.
  const tail = await run({ headers: { range: "bytes=196-199" } });
  assert.equal(tail.headers.get("etag"), '"basemap-rev-2"');
  assert.equal(tail.headers.get("x-transit-cache"), "miss");
  assert.equal(await tail.text(), "NEW!");

  // A removed basemap is a plain 404.
  storage.replace(null);
  const gone = await run({ headers: { range: "bytes=10-20" } });
  assert.equal(gone.status, 404);
});

test("a range too large to keep streams from clean storage without an edge copy", async () => {
  const size = MAX_CACHEABLE_BASEMAP_BYTES + 1024;
  const storage = cleanStorage({ bytes: new Uint8Array(size).fill(7), etag: '"basemap-big"' });
  const { run, cache } = harness(storage);
  const full = await run();
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("content-length"), String(size));
  assert.equal(full.headers.get("x-transit-cache"), "miss");
  assert.equal((await full.arrayBuffer()).byteLength, size);
  assert.equal([...cache.entries.keys()].some((key) => key.includes("/v1/body/")), false);

  const small = await run({ headers: { range: "bytes=0-1023" } });
  assert.equal(small.status, 206);
  assert.equal((await small.arrayBuffer()).byteLength, 1024);
  assert.equal([...cache.entries.keys()].filter((key) => key.includes("/v1/body/")).length, 1);
});

test("conditions only clean storage can judge skip the edge copy", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run } = harness(storage);
  const response = await run({ method: "HEAD", headers: { "if-match": '"basemap-rev-1"' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-transit-cache"), null);
  assert.deepEqual(storage.calls, [{ method: "HEAD", range: null, ifMatch: '"basemap-rev-1"' }]);
});

test("staging and production keep separate edge copies", async () => {
  const storage = cleanStorage({ bytes: text("P".repeat(196) + "TAIL"), etag: '"basemap-rev-1"' });
  const { run } = harness(storage);
  await run({ headers: { range: "bytes=196-199" } });
  const staging = await run({ headers: { range: "bytes=196-199" } }, BASEMAP_URL.replace("data.", "data1."));
  assert.equal(staging.headers.get("x-transit-cache"), "miss");
  assert.equal(storage.calls.length, 4);
});
