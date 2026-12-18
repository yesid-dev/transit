import assert from "node:assert/strict";
import { test } from "node:test";

import { buildPublicAssets } from "../scripts/build-public-cities.mjs";
import type { FetchFn, ProxyBindings } from "../src/types.ts";
import workerSource from "../src/worker.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

const publicAssets = buildPublicAssets([
  ["stm", {
    stage: "public",
    licence: { review: "accepted" },
    download_licence: { checked_on: "2026-11-22" },
    map: { basemap_url: "/data/v1/stm/static/basemap/montreal.pmtiles" },
  }],
  ["octranspo", {
    stage: "public",
    licence: { review: "accepted" },
    download_licence: { checked_on: "2026-11-22" },
    map: { basemap_url: "/data/v1/octranspo/static/basemap/Ottawa.pmtiles" },
  }],
], "stm");

test("buildPublicAssets excludes no_redistribution public cities from openDataCities", () => {
  const built = buildPublicAssets([
    ["stm", {
      stage: "public",
      licence: { review: "accepted" },
      download_licence: { checked_on: "2026-11-22" },
    }],
    ["unlicensed", {
      stage: "public",
      licence: { review: "no_redistribution" },
    }],
    ["capturing_only", {
      stage: "capturing",
      licence: { review: "accepted" },
      download_licence: { checked_on: "2026-12-18" },
    }],
  ], "stm");
  assert.deepEqual(built.cities, ["stm", "unlicensed"]);
  assert.deepEqual(built.openDataCities, ["stm"]);
});
const publicCities = new Set<string>(publicAssets.cities);
const retiredBasemaps = new Map<string, string>(Object.entries(publicAssets.retiredBasemaps));

function runWorker(request: Request, env: ProxyBindings = {}, fetchFn?: FetchFn): Promise<Response> {
  const { ctx } = createTestContext({
    env,
    cache: null,
    fetch: fetchFn,
    publicCities,
    retiredBasemaps,
  });
  return workerSource.fetch(request, ctx);
}

const BASEMAP_URL = "https://data.yesid.dev/v2/stm/basemap/montreal.pmtiles";
const CLEAN_STORAGE_ENV: ProxyBindings = {
  TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
  TRANSIT1_R2_READ_ACCESS_KEY_ID: "test-key",
  TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "test-secret",
};

const partialMetadata = {
  "content-type": "application/octet-stream",
  "content-length": "4",
  etag: '"clean-rev-1"',
};

test("the v2 basemap route rejects non-tile paths", async () => {
  const url = BASEMAP_URL.replace("montreal.pmtiles", "%2fmanifest.json");
  const invalid = await runWorker(new Request(url));
  assert.equal(invalid.status, 404);
});

test("a private city’s basemap is hidden without looking up clean storage", async () => {
  let fetchCalls = 0;
  const fetchFn: FetchFn = async () => {
    fetchCalls += 1;
    return new Response("TILE", {
      status: 206,
      headers: { ...partialMetadata, "content-range": "bytes 0-3/200" },
    });
  };
  const requestFor = (city: string) => new Request(`https://data.yesid.dev/v2/${city}/basemap/map.pmtiles`, {
    headers: { range: "bytes=0-3" },
  });
  const unknown = await runWorker(requestFor("unknown"), CLEAN_STORAGE_ENV, fetchFn);
  const hidden = await runWorker(requestFor("private-city"), CLEAN_STORAGE_ENV, fetchFn);
  assert.equal(hidden.status, 404);
  assert.equal(hidden.status, unknown.status);
  assert.deepEqual([...hidden.headers], [...unknown.headers]);
  assert.equal(await hidden.text(), await unknown.text());
  assert.equal(fetchCalls, 0);
});

test("Montréal reads ranges and validators only from clean storage", async () => {
  const object = { body: "P".repeat(196) + "TAIL", size: 200, httpEtag: '"basemap-rev-1"' };
  let fetchCalls = 0;
  const rangeMap: Record<string, [number, number]> = {
    "bytes=0-15": [0, 15],
    "bytes=196-199": [196, 199],
    "bytes=198-209": [198, 199],
    "bytes=-4": [196, 199],
    "bytes=196-": [196, 199],
  };
  const fetchFn: FetchFn = async (input, init) => {
    fetchCalls += 1;
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const reqHeaders = new Headers(init?.headers);
    assert.equal(url.host, "fixture.r2.cloudflarestorage.com");
    assert.match(reqHeaders.get("authorization") ?? "", /Credential=test-key\//);
    assert.equal(init?.cache, "no-store");
    assert.equal(url.pathname, "/transit-clean/basemaps/v1/stm/montreal.pmtiles");

    const range = reqHeaders.get("range");
    if (reqHeaders.get("if-none-match") === object.httpEtag) return new Response(null, { status: 304 });
    if (reqHeaders.has("if-match")) return new Response("precondition failed", { status: 412 });
    if (range === "bytes=200-") return new Response("invalid range", { status: 416 });
    const headers = new Headers({ etag: object.httpEtag, "content-length": String(object.size) });
    headers.set("content-type", "application/octet-stream");
    if (init?.method === "HEAD") {
      assert.equal(range, null);
      return new Response(null, { headers });
    }
    if (!range) return new Response(object.body, { headers });
    const bounds = rangeMap[range];
    assert.ok(bounds, `Unexpected range ${range}`);
    const [start, end] = bounds;
    headers.set("content-range", `bytes ${start}-${end}/${object.size}`);
    headers.set("content-length", String(end - start + 1));
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(object.body.slice(start, end + 1)));
        controller.close();
      },
    }), { status: 206, headers });
  };

  const cases: Array<[RequestInit, number, string, string?]> = [
    [{}, 200, object.body],
    [{ method: "HEAD", headers: { range: "bytes=0-15" } }, 200, ""],
    [{ headers: { range: "bytes=0-15" } }, 206, "P".repeat(16), "bytes 0-15/200"],
    [{ headers: { range: "bytes=196-199" } }, 206, "TAIL", "bytes 196-199/200"],
    [{ headers: { range: "bytes=198-209" } }, 206, "IL", "bytes 198-199/200"],
    [{ headers: { range: "bytes=196-" } }, 206, "TAIL", "bytes 196-199/200"],
    [{ headers: { range: "bytes=-4" } }, 206, "TAIL", "bytes 196-199/200"],
    [{ headers: { range: "bytes=3-2" } }, 206, object.body, "bytes 0-199/200"],
    [{ headers: { range: "bytes=200-" } }, 416, ""],
    [{ headers: { "if-none-match": object.httpEtag } }, 304, ""],
    [{ method: "HEAD", headers: { "if-match": '"different"' } }, 412, ""],
  ];
  for (const [init, status, body, contentRange] of cases) {
    fetchCalls = 0;
    const result = await runWorker(new Request(BASEMAP_URL, init), CLEAN_STORAGE_ENV, fetchFn);
    assert.equal(result.status, status);
    assert.equal(result.headers.get("x-transit-source"), "clean");
    assert.match(result.headers.get("access-control-expose-headers") ?? "", /\bX-Transit-Source\b/);
    assert.equal(result.headers.get("content-range"), contentRange ?? null);
    assert.equal(await result.text(), body);
    assert.equal(fetchCalls, [304, 412].includes(status) ? 2 : 1);
  }
});

test("Ottawa basemap ranges identify clean storage", async () => {
  const fetchFn: FetchFn = async (input, init) => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    const reqHeaders = new Headers(init?.headers);
    assert.equal(url.pathname, "/transit-clean/basemaps/v1/octranspo/ottawa.pmtiles");
    assert.equal(reqHeaders.get("range"), "bytes=0-3");
    return new Response("TILE", {
      status: 206,
      headers: { ...partialMetadata, "content-range": "bytes 0-3/200" },
    });
  };
  const response = await runWorker(new Request("https://data.yesid.dev/v2/octranspo/basemap/ottawa.pmtiles", {
    headers: { range: "bytes=0-3" },
  }), CLEAN_STORAGE_ENV, fetchFn);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("x-transit-source"), "clean");
  assert.equal(await response.text(), "TILE");
});

test("a clean basemap miss returns an uncacheable 404", async () => {
  let fetchCalls = 0;
  const fetchFn: FetchFn = async (input) => {
    fetchCalls += 1;
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);
    assert.equal(url.pathname, "/transit-clean/basemaps/v1/stm/montreal.pmtiles");
    return new Response("private upstream detail", { status: 404 });
  };
  for (const method of ["GET", "HEAD"]) {
    const response = await runWorker(new Request(BASEMAP_URL, { method }), CLEAN_STORAGE_ENV, fetchFn);
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("x-transit-source"), null);
    assert.equal(await response.text(), "");
  }
  assert.equal(fetchCalls, 2);
});

const failureCases: Array<[string, string, FetchFn]> = [
  ["thrown fetch", "read error", async () => { throw new Error("private upstream detail"); }],
  ["forbidden", "4xx", async () => new Response("private upstream detail", { status: 403 })],
  ["unavailable", "5xx", async () => new Response("private upstream detail", { status: 503 })],
  ["missing content range", "invalid response", async () =>
    new Response("TILE", { status: 206, headers: partialMetadata })],
  ["missing object metadata", "invalid response", async () => new Response("TILE", {
    status: 206, headers: { "content-range": "bytes 196-199/200", "content-length": "4" },
  })],
  ["upstream body abort before byte one", "read error", async () => {
    const body = new ReadableStream({
      pull() { throw new DOMException("private upstream detail", "AbortError"); },
    });
    return new Response(body, {
      status: 206, headers: { ...partialMetadata, "content-range": "bytes 196-199/200" },
    });
  }],
];

for (const [failure, warning, fetchClean] of failureCases) {
  test(`v2 basemap returns an uncacheable 503 on clean storage ${failure}`, async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    let fetchCalls = 0;
    const fetchFn: FetchFn = async (input, init) => {
      fetchCalls += 1;
      return fetchClean(input, init);
    };
    const request = new Request(BASEMAP_URL, { headers: { range: "bytes=196-199" } });

    const response = await runWorker(request, CLEAN_STORAGE_ENV, fetchFn);
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("retry-after"), "30");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("access-control-expose-headers") ?? "", /\bRetry-After\b/);
    assert.equal(await response.text(), "");
    assert.equal(fetchCalls, 1);
    assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args), [["Clean basemap read failed", warning]]);
  });
}

test("a clean basemap read that times out returns a retryable 503", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "warn", () => {});
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const fetchFn: FetchFn = (_url, init) => new Promise((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    start();
  });
  const pending = runWorker(new Request(BASEMAP_URL), CLEAN_STORAGE_ENV, fetchFn);
  await started;
  t.mock.timers.tick(10_000);
  const response = await pending;
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "30");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(await response.text(), "");
});

test("v2 basemap propagates a client abort during the first clean body read", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const controller = new AbortController();
  const clientAbort = new DOMException("client disconnected", "AbortError");
  const fetchFn: FetchFn = async (_url, init) => new Response(new ReadableStream({
    pull() {
      controller.abort(clientAbort);
      init?.signal?.throwIfAborted();
    },
  }, { highWaterMark: 0 }), {
    status: 206, headers: { ...partialMetadata, "content-range": "bytes 196-199/200" },
  });
  const request = new Request(BASEMAP_URL, {
    headers: { range: "bytes=196-199" }, signal: controller.signal,
  });
  await assert.rejects(() => runWorker(request, CLEAN_STORAGE_ENV, fetchFn), (error) => error === clientAbort);
  assert.equal(warn.mock.callCount(), 0);
});

test("v2 basemap returns the clean stream as soon as the first bytes arrive", async () => {
  const chunks = ["TA", "IL"];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.shift();
      if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
      if (chunks.length === 0) controller.close();
    },
  }, { highWaterMark: 0 });
  const fetchFn: FetchFn = async () => new Response(body, {
    status: 206, headers: { ...partialMetadata, "content-range": "bytes 196-199/200" },
  });
  const request = new Request(BASEMAP_URL, { headers: { range: "bytes=196-199" } });
  const result = await runWorker(request, CLEAN_STORAGE_ENV, fetchFn);
  assert.equal(result.status, 206);
  assert.deepEqual(chunks, ["IL"]);
  assert.equal(await result.text(), "TAIL");
});

test("known tile bookmarks redirect to the equivalent v2 tile on both hosts", async () => {
  const bookmarks: Array<[string, string]> = [
    ["/v1/stm/static/basemap/montreal.pmtiles", BASEMAP_URL],
    ["/v1/octranspo/static/basemap/Ottawa.pmtiles", "https://data.yesid.dev/v2/octranspo/basemap/Ottawa.pmtiles"],
  ];
  for (const prefix of ["https://transit.yesid.dev/data", "https://data.yesid.dev"]) {
    for (const [bookmark, target] of bookmarks) {
      for (const method of ["GET", "HEAD"]) {
        const response = await runWorker(new Request(prefix + bookmark, {
          method, headers: { range: "bytes=0-6" },
        }));
        assert.equal(response.status, 308);
        assert.equal(response.headers.get("location"), target);
        assert.equal(response.headers.get("access-control-allow-origin"), "*");
        assert.equal(await response.text(), "");
      }
    }
  }
});

test("old namespaces return 410 without redirecting unlisted tiles", async () => {
  for (const url of [
    "https://transit.yesid.dev/data/v1/stm/static/basemap/unknown.pmtiles",
    "https://data.yesid.dev/v1/octranspo/static/basemap/ottawa.pmtiles",
    "https://transit.yesid.dev/data/v1/private-city/static/basemap/map.pmtiles",
    "https://data.yesid.dev/v1/stm/manifest.json",
    "https://data.yesid.dev/v1/stm/%zz.json",
    "https://transit.yesid.dev/data/v1%2Fstm/manifest.json",
    "https://transit.yesid.dev/v1/stm/manifest.json",
    "https://transit.yesid.dev/api/v1/anything",
  ]) {
    const response = await runWorker(new Request(url));
    assert.equal(response.status, 410);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
    assert.match(await response.text(), /https:\/\/transit\.yesid\.dev\/download/);
  }
  const head = await runWorker(new Request("https://data.yesid.dev/v1/file", { method: "HEAD" }));
  assert.equal(head.status, 410);
  assert.equal(await head.text(), "");
});

test("retirement does not cover unrelated data names or web API routes", async () => {
  for (const path of ["/data/v10/file", "/api/vitals"]) {
    const response = await runWorker(new Request("https://transit.yesid.dev" + path));
    assert.equal(response.status, 404);
  }
});
