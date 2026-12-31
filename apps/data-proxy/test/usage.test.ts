import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test, { after } from "node:test";
import { resetShedding } from "../src/engine-shed.ts";
import { tagFailureReason } from "../src/failure-reason.ts";
import { admitOnce } from "../src/questions.ts";
import {
  classifyProxyUsage,
  dailyUsageKey,
  recordProxyUsage,
  rollupProxyUsage,
  USAGE_SUMMARY_KEY,
  type DailyUsageReport,
  type UsageSummaryReport,
} from "../src/usage.ts";
import type { ProxyBindings, R2Store, UsageDataPoint } from "../src/types.ts";
import workerSource from "../src/worker.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

function createMemoryR2Store() {
  const objects = new Map<string, { body: string; contentType?: string }>();
  const store: R2Store = {
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      const bytes = new TextEncoder().encode(entry.body);
      return {
        uploaded: new Date(),
        httpMetadata: { contentType: entry.contentType },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
        async json<T = unknown>() {
          return JSON.parse(entry.body) as T;
        },
      };
    },
    async put(key, value, options) {
      const text = typeof value === "string"
        ? value
        : await new Response(value as BodyInit).text();
      objects.set(key, {
        body: text,
        contentType: options?.httpMetadata?.contentType,
      });
      return { key };
    },
  };
  return { objects, store };
}

const VIRTUAL_WORKERS = "virtual:usage-cloudflare-workers";
const VIRTUAL_PUBLIC_ASSETS = "virtual:usage-public-cities";

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { shortCircuit: true, url: VIRTUAL_WORKERS };
    }
    if (specifier === "./.generated-public-cities.json") {
      return { shortCircuit: true, url: VIRTUAL_PUBLIC_ASSETS };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === VIRTUAL_WORKERS) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export class WorkerEntrypoint {
            constructor(ctx, env) {
              this.ctx = ctx;
              this.env = env;
            }
          }
        `,
      };
    }
    if (url === VIRTUAL_PUBLIC_ASSETS) {
      return {
        shortCircuit: true,
        format: "module",
        source: `
          export default {
            cities: ["city_a", "city_b"],
            openDataCities: ["city_a", "city_b"],
            retiredBasemaps: {
              "/v1/city_a/static/basemap/area.pmtiles": "https://data.yesid.dev/v2/city_a/basemap/area.pmtiles",
            },
            defaultCity: "city_a",
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

after(() => {
  hooks.deregister();
});

const { default: entrypoint, Questions } = await import("../src/entrypoint.ts");

const PUBLIC_CITIES = new Set(["city_a", "city_b"]);
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

function makeExecutionContext(): ExecutionContext {
  return {
    waitUntil() {},
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
}

test("classifyProxyUsage maps routes, cities, callers, statuses, cache tiers and bot flags into closed values", () => {
  // 2026-12-07T04:30:00Z is still 2026-12-06 at 23:30 in America/Toronto.
  const lateTorontoEvening = new Date("2026-12-07T04:30:00Z");
  const nextTorontoMorning = new Date("2026-12-07T05:30:00Z");

  const directParquet = classifyProxyUsage(
    new Request("https://data.yesid.dev/v2/open-data/files/city_a/2026-12-01/v13/stop_events.parquet", {
      headers: { range: "bytes=0-1023" },
    }),
    new Response("PAR1", { status: 206, headers: { "x-transit-cache": "hit" } }),
    PUBLIC_CITIES,
    lateTorontoEvening,
  );
  assert.deepEqual(directParquet, {
    day: "2026-12-06",
    caller: "direct",
    route: "open-data-parquet",
    city: "city_a",
    status: "206",
    cache: "edge",
    bot: "unmarked",
    failureReason: "",
  });

  const websiteBasemap = classifyProxyUsage(
    new Request("https://data.yesid.dev/v2/city_b/basemap/area.pmtiles", {
      headers: { origin: "https://transit.yesid.dev" },
    }),
    new Response("TILE", { status: 206, headers: { "x-transit-source": "clean" } }),
    PUBLIC_CITIES,
    nextTorontoMorning,
  );
  assert.deepEqual(websiteBasemap, {
    day: "2026-12-07",
    caller: "website",
    route: "basemap",
    city: "city_b",
    status: "206",
    cache: "none",
    bot: "unmarked",
    failureReason: "",
  });

  // Browsers call data.yesid.dev cross-site from transitstats.ca, so its name is the only signal.
  for (const [name, value] of [
    ["origin", "https://transitstats.ca"],
    ["referer", "https://transitstats.ca/map?provider=city_b"],
  ] as const) {
    const { caller } = classifyProxyUsage(
      new Request("https://data.yesid.dev/v2/city_b/basemap/area.pmtiles", {
        headers: { [name]: value, "sec-fetch-site": "cross-site" },
      }),
      new Response("TILE", { status: 206 }),
      PUBLIC_CITIES,
      nextTorontoMorning,
    );
    assert.equal(caller, "website");
  }

  const sameSiteDownload = classifyProxyUsage(
    new Request("https://data.yesid.dev/v2/city_a/download/2026-12-01/README.txt?version=13", {
      headers: { "sec-fetch-site": "same-site" },
    }),
    new Response("readme", { status: 200 }),
    PUBLIC_CITIES,
    nextTorontoMorning,
  );
  assert.equal(sameSiteDownload.caller, "website");
  assert.equal(sameSiteDownload.route, "download-readme");
  assert.equal(sameSiteDownload.city, "city_a");

  const probeCall = classifyProxyUsage(
    new Request("https://data.yesid.dev/v2/cities", {
      headers: { "user-agent": "Transit-site-probe" },
    }),
    new Response("{}", {
      status: 200,
      headers: {
        "cache-status": "Transit; hit",
        "server-timing": "src;desc=r2, cache;desc=hit",
      },
    }),
    PUBLIC_CITIES,
    nextTorontoMorning,
  );
  assert.equal(probeCall.caller, "internal");
  assert.equal(probeCall.route, "cities");
  assert.equal(probeCall.city, "none");
  assert.equal(probeCall.cache, "r2");

  const warmCall = classifyProxyUsage(
    new Request("https://data.yesid.dev/v2/internal/warm/city_a/measure?from=2026-12-01&to=2026-12-01&measure=on_time"),
    new Response("{}", {
      status: 200,
      headers: { "server-timing": "src;desc=engine, cache;desc=miss" },
    }),
    PUBLIC_CITIES,
    nextTorontoMorning,
  );
  assert.equal(warmCall.caller, "internal");
  assert.equal(warmCall.route, "internal-warm");
  assert.equal(warmCall.city, "city_a");
  assert.equal(warmCall.cache, "miss");

  const botRequest = Object.assign(
    new Request("https://data.yesid.dev/v2/private_secret_city/measure?line=999&stop=home_123", {
      headers: {
        "cf-connecting-ip": "203.0.113.42",
        cookie: "session=secret-cookie",
        "user-agent": "CustomBot/1.0 (+https://example.invalid/personal)",
      },
    }),
    { cf: { verifiedBotCategory: "Search Engine Crawler" } },
  );
  const lastGood = classifyProxyUsage(
    botRequest,
    new Response("{}", { status: 404, headers: { "x-transit-answer": "last-good" } }),
    PUBLIC_CITIES,
    nextTorontoMorning,
  );
  assert.deepEqual(lastGood, {
    day: "2026-12-07",
    caller: "direct",
    route: "measure",
    city: "unknown",
    status: "404",
    cache: "last-good",
    bot: "verified-bot",
    failureReason: "",
  });
});

test("a saved-copy question with nothing saved is not counted as a server failure", () => {
  const status = (path: string, code: number) =>
    classifyProxyUsage(
      new Request(`https://data.yesid.dev/v2/city_a/${path}`), new Response("{}", { status: code }), PUBLIC_CITIES,
    ).status;
  assert.equal(status("search-index?cache=only", 504), "not-saved");
  assert.equal(status("search-index?cache=only", 200), "200");
  assert.equal(status("search-index?cache=only", 502), "5xx");
  assert.equal(status("search-index", 504), "5xx");
});

test("counts a crawler that the website marked, and ignores the mark from anyone else", () => {
  const marked = new Request("https://data.yesid.dev/v2/city_a/measure", { headers: { "x-transit-crawler": "1" } });
  const bot = (caller?: "website") =>
    classifyProxyUsage(marked, new Response("{}"), PUBLIC_CITIES, undefined, caller).bot;
  assert.equal(bot("website"), "verified-bot");
  assert.equal(bot(), "unmarked");
});

test("recordProxyUsage never leaks visitor identifiers and fails open when Analytics Engine throws", async () => {
  const points: UsageDataPoint[] = [];
  const sensitiveRequest = new Request(
    "https://data.yesid.dev/v2/unlisted_city/live-arrivals?stops=secret_stop_1&lines=secret_line_9",
    {
      headers: {
        "cf-connecting-ip": "198.51.100.88",
        "user-agent": "UniqueDevice/9.4.2",
        cookie: "id=abc123xyz",
      },
    },
  );
  recordProxyUsage(
    { writeDataPoint: (point) => { if (point) points.push(point); } },
    sensitiveRequest,
    new Response(null, { status: 404 }),
    PUBLIC_CITIES,
    new Date("2026-12-07T15:00:00Z"),
  );
  assert.equal(points.length, 1);
  const serialized = JSON.stringify(points[0]);
  for (const forbidden of [
    "198.51.100.88",
    "UniqueDevice",
    "abc123xyz",
    "unlisted_city",
    "secret_stop_1",
    "secret_line_9",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }

  // Throwing dataset must never affect the caller or consume the response body.
  assert.doesNotThrow(() => {
    recordProxyUsage(
      {
        writeDataPoint() {
          throw new Error("analytics write boom");
        },
      },
      new Request("https://data.yesid.dev/v2/city_a/live"),
      new Response("ok"),
      PUBLIC_CITIES,
    );
  });
});

test("a question held back from a full Engine counts as a cache miss", () => {
  const held = classifyProxyUsage(
    new Request("https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02"),
    new Response(null, {
      status: 503,
      headers: { "retry-after": "5", "server-timing": "src;desc=shed, cache;desc=miss" },
    }),
    PUBLIC_CITIES,
    new Date("2026-12-17T18:00:00Z"),
  );
  assert.equal(held.cache, "miss");
  assert.equal(held.status, "503");
});

test("default.fetch records every public HTTP request and Questions.fetch records website questions but not health", async () => {
  const written: UsageDataPoint[] = [];
  let shouldThrow = false;
  const env = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "entry-token",
    PROXY_USAGE: {
      writeDataPoint(point?: UsageDataPoint) {
        if (shouldThrow) throw new Error("dataset failure");
        if (point) written.push(point);
      },
    },
    ENGINE: {
      async fetch(request: Request) {
        if (new URL(request.url).pathname === "/healthz") {
          return Response.json({ boot_id: "boot-1" });
        }
        return Response.json({ value: { on_time: 0.9 } }, {
          headers: {
            "x-transit-cleaning-version": "12",
            "x-transit-answer-revision": "0123456789abcdef",
            "x-transit-days-pending": "0",
          },
        });
      },
    },
    QUESTION_LIMIT: {
      async limit() {
        return { success: true };
      },
    },
  } as unknown as Env;

  const redirect = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v1/city_a/static/basemap/area.pmtiles"),
    env,
    makeExecutionContext(),
  );
  assert.equal(redirect.status, 308);
  assert.equal(written.length, 1);
  assert.equal(written[0]?.blobs?.[2], "retired-v1");
  assert.equal(written[0]?.blobs?.[4], "308");

  shouldThrow = true;
  const retired = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v1/retired.json"),
    env,
    makeExecutionContext(),
  );
  assert.equal(retired.status, 410);
  assert.match(await retired.text(), /\/download/);
  assert.equal(written.length, 1);

  shouldThrow = false;
  const bound = new Questions(makeExecutionContext(), env);
  const health = await bound.fetch(new Request("https://data.yesid.dev/v2/health"));
  assert.equal(health.status, 200);
  assert.equal(written.length, 1, "the website's Engine health check is not a visitor request");

  // The website Worker sends visitor questions without Origin or Referer; they still count as website.
  const question = await bound.fetch(new Request(
    "https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02",
    { headers: { "x-transit-visitor-ip": "198.51.100.7" } },
  ));
  assert.equal(question.status, 200);
  assert.equal(written.length, 2, "a bound visitor question writes one usage point");
  assert.deepEqual(written[1]?.blobs?.slice(1, 5), ["website", "measure", "city_a", "200"]);

  shouldThrow = true;
  const unrecorded = await bound.fetch(new Request(
    "https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-03",
  ));
  assert.equal(unrecorded.status, 200, "a failing usage write never fails a bound answer");
  assert.equal(written.length, 2);
});

const SAMPLE_CATALOG = {
  answer_revision: "0123456789abcdef",
  cleaning_version: 12,
  default_provider: "city_a",
  providers: [
    {
      id: "city_a",
      timezone: "America/Toronto",
      labels: { en: { operator: "City A" }, fr: { operator: "City A" } },
    },
  ],
};

function makeTrackedEnv(overrides: ProxyBindings = {}) {
  const written: UsageDataPoint[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>) {
      pending.push(Promise.resolve(promise));
    },
    passThroughOnException() {},
    props: {},
  } as unknown as ExecutionContext;
  const env = {
    TRANSIT1_ENGINE_ACCESS_TOKEN: "entry-token",
    PROXY_USAGE: {
      writeDataPoint(point?: UsageDataPoint) {
        if (point) written.push(point);
      },
    },
    ENGINE: {
      async fetch(request: Request) {
        if (new URL(request.url).pathname === "/cities") {
          return Response.json(SAMPLE_CATALOG);
        }
        return Response.json({ value: { on_time: 0.9 } }, {
          headers: {
            "x-transit-cleaning-version": "12",
            "x-transit-answer-revision": "0123456789abcdef",
            "x-transit-days-pending": "0",
          },
        });
      },
    },
    QUESTION_LIMIT: {
      async limit() {
        return { success: true };
      },
    },
    CRAWLER_QUESTION_LIMIT: { limit: async () => ({ success: true }) },
    ...overrides,
  } as unknown as Env;
  return { env, ctx, written, flush: () => Promise.allSettled(pending) };
}

test("admitOnce preserves the failure reason across two readers without adding public headers", async () => {
  let limitCalls = 0;
  const limited = admitOnce(
    {
      TRANSIT1_ENGINE_ACCESS_TOKEN: "entry-token",
      QUESTION_LIMIT: {
        async limit() {
          limitCalls += 1;
          return { success: false };
        },
      },
    },
    "198.51.100.1",
  );
  const first = await limited();
  const second = await limited();
  assert.ok(first && second);
  assert.notEqual(first, second);
  assert.equal(limitCalls, 1);
  assert.equal(await first.text(), JSON.stringify({ message: "busy, try again" }));
  assert.equal(await second.text(), JSON.stringify({ message: "busy, try again" }));

  const req = new Request("https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02");
  assert.equal(classifyProxyUsage(req, first, PUBLIC_CITIES).failureReason, "limit");
  assert.equal(classifyProxyUsage(req, second, PUBLIC_CITIES).failureReason, "limit");

  const broken = admitOnce({ TRANSIT1_ENGINE_ACCESS_TOKEN: "entry-token" }, "198.51.100.1");
  const errFirst = await broken();
  const errSecond = await broken();
  assert.ok(errFirst && errSecond);
  assert.equal(await errFirst.text(), JSON.stringify({ message: "question limiter unavailable" }));
  assert.equal(await errSecond.text(), JSON.stringify({ message: "question limiter unavailable" }));
  assert.equal(classifyProxyUsage(req, errFirst, PUBLIC_CITIES).failureReason, "limiter_error");
  assert.equal(classifyProxyUsage(req, errSecond, PUBLIC_CITIES).failureReason, "limiter_error");
});

test("recordProxyUsage records empty failure reason on 200, 304, 400 and 409", async (t) => {
  const req = new Request("https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02");
  for (const status of [200, 304, 400, 409]) {
    const response = tagFailureReason(new Response(status === 304 ? null : "{}", { status }), "engine_error");
    const points: UsageDataPoint[] = [];
    recordProxyUsage(
      { writeDataPoint: (point) => { if (point) points.push(point); } },
      req,
      response,
      PUBLIC_CITIES,
      new Date("2026-12-20T15:00:00Z"),
    );
    assert.equal(points.length, 1);
    assert.equal(points[0]?.blobs?.length, 8);
    assert.equal(points[0]?.blobs?.[4], String(status));
    assert.equal(points[0]?.blobs?.[7], "");
  }

  // Also check end-to-end 200, 304, 400 and 409 through the entrypoint.
  const catalogBody = JSON.stringify({ ok: true });
  t.mock.method(globalThis, "fetch", async () =>
    new Response(catalogBody, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "content-length": String(catalogBody.length),
        etag: '"cat-1"',
      },
    }));
  const { env, ctx, written } = makeTrackedEnv({
    TRANSIT1_R2_ENDPOINT: "fixture.r2.cloudflarestorage.com",
    TRANSIT1_R2_READ_ACCESS_KEY_ID: "fixture-key",
    TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "fixture-secret",
    ENGINE: {
      async fetch(request: Request) {
        const parsed = new URL(request.url);
        if (parsed.pathname === "/cities") return Response.json(SAMPLE_CATALOG);
        if (parsed.searchParams.get("group") === "segment") {
          return Response.json(
            { reason: "segment_runs_missing", message: "Clean segment runs are unavailable" },
            {
              status: 409,
              headers: {
                "x-transit-cleaning-version": "12",
                "x-transit-answer-revision": "0123456789abcdef",
              },
            },
          );
        }
        return Response.json({ value: { on_time: 0.9 } }, {
          headers: {
            "x-transit-cleaning-version": "12",
            "x-transit-answer-revision": "0123456789abcdef",
            "x-transit-days-pending": "0",
          },
        });
      },
    },
  });

  const ok = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02"),
    env,
    ctx,
  );
  assert.equal(ok.status, 200);
  const notModified = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v2/open-data/catalog.json", {
      headers: { "if-none-match": '"cat-1"' },
    }),
    env,
    ctx,
  );
  assert.equal(notModified.status, 304);
  const bad = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=not-a-date&to=2020-01-02"),
    env,
    ctx,
  );
  assert.equal(bad.status, 400);
  const conflict = await entrypoint.fetch(
    new Request("https://data.yesid.dev/v2/city_a/measure?from=2020-01-01&to=2020-01-02&view=map&measure=mean_time_lost&group=segment"),
    env,
    ctx,
  );
  assert.equal(conflict.status, 409);

  assert.deepEqual(
    written.map((point) => [point.blobs?.[4], point.blobs?.[7]]),
    [["200", ""], ["304", ""], ["400", ""], ["409", ""]],
  );
});

test("recordProxyUsage records each 503 failure reason and keeps public headers and bodies unchanged", async () => {
  const questionUrl = "https://data.yesid.dev/v2/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02";
  const expectedExpose = [
    "Content-Range, Content-Length, Accept-Ranges, ETag, Date",
    "Retry-After",
    "X-Transit-Answer",
    "X-Transit-Cache",
    "X-Transit-Record-Receipts",
    "Server-Timing",
  ].join(", ");

  // 1. limit (public fetch + exact headers and body check)
  {
    const { env, ctx, written } = makeTrackedEnv({
      QUESTION_LIMIT: { async limit() { return { success: false }; } },
    });
    const res = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { message: "busy, try again" });
    assert.deepEqual(Object.fromEntries([...res.headers].sort(([a], [b]) => a.localeCompare(b))), {
      "access-control-allow-origin": "*",
      "access-control-expose-headers": expectedExpose,
      "cache-control": "no-store",
      "content-type": "application/json",
      "retry-after": "60",
    });
    assert.equal(written[0]?.blobs?.[4], "503");
    assert.equal(written[0]?.blobs?.[7], "limit");
  }

  // 2. limiter_error (via Questions binding)
  {
    const { env, ctx, written } = makeTrackedEnv({
      QUESTION_LIMIT: {
        async limit() {
          throw new Error("limiter down");
        },
      },
    });
    const bound = new Questions(ctx, env);
    const res = await bound.fetch(new Request(questionUrl, { headers: { "x-transit-visitor-ip": "198.51.100.7" } }));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { message: "question limiter unavailable" });
    assert.equal(written[0]?.blobs?.[1], "website");
    assert.equal(written[0]?.blobs?.[7], "limiter_error");
  }

  // 3 & 4. engine_full followed by paused (5-second shed window)
  resetShedding();
  try {
    let engineMeasureCalls = 0;
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          engineMeasureCalls += 1;
          return Response.json(
            { message: "busy" },
            {
              status: 503,
              headers: {
                "retry-after": "10",
                "x-transit-busy-reason": "full",
                "x-transit-answer-revision": "0123456789abcdef",
              },
            },
          );
        },
      },
    });
    const fullRes = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    assert.equal(fullRes.status, 503);
    assert.equal(engineMeasureCalls, 1);
    assert.equal(written[0]?.blobs?.[7], "engine_full");

    // Only a verified crawler waits out the pause.
    const crawler = Object.assign(new Request(questionUrl), {
      cf: { verifiedBotCategory: "Search Engine Crawler" },
    });
    const pausedRes = await entrypoint.fetch(crawler, env, ctx);
    assert.equal(pausedRes.status, 503);
    assert.equal(engineMeasureCalls, 1, "shed pause answers without calling the Engine");
    assert.equal(pausedRes.headers.get("server-timing"), "src;desc=shed, cache;desc=miss");
    assert.equal(written[1]?.blobs?.[7], "paused");

    const personRes = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    assert.equal(personRes.status, 503);
    assert.equal(engineMeasureCalls, 2, "a person still asks the Engine");
    assert.equal(written[2]?.blobs?.[7], "engine_full");
  } finally {
    resetShedding();
  }

  // 5. engine_busy (public busy without full, plus warm-up refusal still distinguished by route)
  {
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          return Response.json(
            { message: "busy" },
            {
              status: 503,
              headers: {
                "retry-after": "5",
                "x-transit-warm-reason": "record_busy",
                "x-transit-answer-revision": "0123456789abcdef",
              },
            },
          );
        },
      },
    });
    const busyRes = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    assert.equal(busyRes.status, 503);
    assert.equal(busyRes.headers.get("x-transit-warm-reason"), null);
    assert.equal(written[0]?.blobs?.[2], "measure");
    assert.equal(written[0]?.blobs?.[7], "engine_busy");

    const warmRes = await entrypoint.fetch(
      new Request(
        "https://data.yesid.dev/v2/internal/warm/city_a/measure?measure=on_time&from=2020-01-01&to=2020-01-02",
        { headers: { authorization: "Bearer entry-token" } },
      ),
      env,
      ctx,
    );
    assert.equal(warmRes.status, 503);
    assert.equal(warmRes.headers.get("x-transit-warm-reason"), "record_busy");
    assert.equal(written[1]?.blobs?.[1], "internal");
    assert.equal(written[1]?.blobs?.[2], "internal-warm");
    assert.equal(written[1]?.blobs?.[7], "engine_busy");
  }

  // The Engine Worker's own busy, while the VM does not answer, is an error and not a full Engine.
  {
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          return Response.json({ message: "busy, try again" }, { status: 503, headers: { "retry-after": "2" } });
        },
      },
    });
    const record = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    const index = await entrypoint.fetch(
      new Request("https://data.yesid.dev/v2/city_a/schedule-index"), env, ctx,
    );
    assert.deepEqual([record.status, index.status], [503, 503]);
    assert.deepEqual(await record.json(), { message: "busy, try again" });
    assert.equal(record.headers.get("retry-after"), "2");
    assert.deepEqual(written.map((point) => point.blobs?.[7]), ["engine_error", "engine_error"]);
  }

  // 6. engine_error (exact headers and body check)
  {
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          return new Response("boom", { status: 500 });
        },
      },
    });
    const errRes = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    assert.equal(errRes.status, 503);
    assert.deepEqual(await errRes.json(), { message: "engine unavailable" });
    assert.deepEqual(Object.fromEntries([...errRes.headers].sort(([a], [b]) => a.localeCompare(b))), {
      "access-control-allow-origin": "*",
      "access-control-expose-headers": expectedExpose,
      "cache-control": "no-store",
      "content-type": "application/json",
      "retry-after": "30",
    });
    assert.equal(written[0]?.blobs?.[7], "engine_error");
  }

  // An Engine that took too long (504 from the Engine Worker) is a timeout, for a Record answer and an index.
  {
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          return Response.json({ message: "Engine origin timed out" }, { status: 504 });
        },
      },
    });
    const record = await entrypoint.fetch(new Request(questionUrl), env, ctx);
    const index = await entrypoint.fetch(
      new Request("https://data.yesid.dev/v2/city_a/schedule-index"), env, ctx,
    );
    assert.deepEqual([record.status, index.status], [503, 503]);
    assert.deepEqual(await record.json(), { message: "engine unavailable" });
    assert.deepEqual(await index.json(), { message: "index unavailable" });
    assert.deepEqual(written.map((point) => point.blobs?.[7]), ["timeout", "timeout"]);
  }

  // 7. timeout (deadline via x-transit-record-deadline on Questions binding)
  {
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          return await new Promise<Response>((_resolve, reject) => {
            // The Engine is at work. A deadline alone does not keep Node running until it passes.
            const work = setTimeout(() => reject(new Error("the deadline never came")), 5_000);
            request.signal.addEventListener("abort", () => {
              clearTimeout(work);
              reject(request.signal.reason);
            }, { once: true });
          });
        },
      },
    });
    const bound = new Questions(ctx, env);
    const timeoutRes = await bound.fetch(new Request(questionUrl, {
      headers: { "x-transit-record-deadline": String(Date.now() + 25) },
    }));
    assert.equal(timeoutRes.status, 503);
    assert.deepEqual(await timeoutRes.json(), { message: "engine unavailable" });
    assert.equal(written[0]?.blobs?.[1], "website");
    assert.equal(written[0]?.blobs?.[7], "timeout");
  }

  // 8. left (visitor/page render aborts while Engine call is in flight)
  {
    let releaseEngine!: () => void;
    let engineStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      engineStarted = resolve;
    });
    const { env, ctx, written, flush } = makeTrackedEnv({
      ENGINE: {
        async fetch(request: Request) {
          if (new URL(request.url).pathname === "/cities") return Response.json(SAMPLE_CATALOG);
          engineStarted();
          await new Promise<void>((resolve) => {
            releaseEngine = resolve;
          });
          return Response.json({ value: { on_time: 0.9 } }, {
            headers: {
              "x-transit-cleaning-version": "12",
              "x-transit-answer-revision": "0123456789abcdef",
              "x-transit-days-pending": "0",
            },
          });
        },
      },
    });
    const controller = new AbortController();
    const bound = new Questions(ctx, env);
    const pendingResponse = bound.fetch(new Request(questionUrl, { signal: controller.signal }));
    await started;
    controller.abort(new DOMException("visitor left", "AbortError"));
    const leftRes = await pendingResponse;
    assert.equal(leftRes.status, 503);
    assert.deepEqual(await leftRes.json(), { message: "engine unavailable" });
    assert.equal(written[0]?.blobs?.[7], "left");
    releaseEngine();
    await flush();
  }

  // 9. catalogue (/v2/cities failure)
  {
    const { env, ctx, written } = makeTrackedEnv({
      ENGINE: {
        async fetch() {
          return new Response("down", { status: 502 });
        },
      },
    });
    const catRes = await entrypoint.fetch(new Request("https://data.yesid.dev/v2/cities"), env, ctx);
    assert.equal(catRes.status, 503);
    assert.equal(written[0]?.blobs?.[7], "catalogue");
  }

  // 10. live (live publication disabled)
  {
    const { env, ctx, written } = makeTrackedEnv({ TRANSIT1_LIVE_ENABLED: "0" });
    const liveRes = await entrypoint.fetch(new Request("https://data.yesid.dev/v2/city_a/live"), env, ctx);
    assert.equal(liveRes.status, 503);
    assert.equal(written[0]?.blobs?.[7], "live");
  }

  // 11. storage (open-data storage unconfigured)
  {
    const { env, ctx, written } = makeTrackedEnv();
    const storageRes = await entrypoint.fetch(new Request("https://data.yesid.dev/v2/open-data/catalog.json"), env, ctx);
    assert.equal(storageRes.status, 503);
    assert.equal(written[0]?.blobs?.[7], "storage");
  }

  // 12. other (defensive fallback for any untagged 503)
  {
    const points: UsageDataPoint[] = [];
    recordProxyUsage(
      { writeDataPoint: (point) => { if (point) points.push(point); } },
      new Request(questionUrl),
      new Response(null, { status: 503 }),
      PUBLIC_CITIES,
    );
    assert.equal(points[0]?.blobs?.[4], "503");
    assert.equal(points[0]?.blobs?.[7], "other");
  }
});

test("rollupProxyUsage skips cleanly when TRANSIT1_ANALYTICS_READ_TOKEN is absent", async () => {
  const r2 = createMemoryR2Store();
  let sqlCalls = 0;
  const { ctx } = createTestContext({
    env: {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      PROXY_USAGE_DATASET: "transit_data_proxy_usage",
      QUESTION_ANSWERS: r2.store,
    },
    fetch: async () => {
      sqlCalls += 1;
      return new Response("unexpected", { status: 500 });
    },
  });

  const outcome = await rollupProxyUsage(ctx, { now: new Date("2026-12-07T05:17:00Z") });
  assert.deepEqual(outcome, { status: "skipped-no-token" });
  assert.equal(sqlCalls, 0);
  assert.equal(r2.objects.size, 0);
});

test("rollupProxyUsage backfills missing days in the 90-day window, preserves older history and serves /v2/admin/usage", async () => {
  const r2 = createMemoryR2Store();
  const sqlQueries: string[] = [];
  const authHeaders: Array<string | null> = [];

  // Cold first run on 2026-12-07T05:17:00Z (yesterday in Toronto is 2026-12-06).
  // WAE has rows on 2026-12-04 and 2026-12-06, with a zero-request day on 2026-12-05 in between.
  const allRows = [
    {
      day: "2026-12-04",
      caller: "direct",
      route: "open-data-parquet",
      city: "city_a",
      status: "206",
      cache: "edge",
      bot: "unmarked",
      requests: "12",
    },
    {
      day: "2026-12-06",
      caller: "website",
      route: "basemap",
      city: "city_a",
      status: "206",
      cache: "none",
      bot: "unmarked",
      requests: 30,
    },
    {
      day: "2026-12-06",
      caller: "direct",
      route: "live-arrivals",
      city: "city_b",
      status: "200",
      cache: "miss",
      bot: "unmarked",
      requests: 8,
    },
  ];

  const env: ProxyBindings = {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
    PROXY_USAGE_DATASET: "transit_data_proxy_usage",
    TRANSIT1_ANALYTICS_READ_TOKEN: "analytics-read-secret",
    TRANSIT1_ENGINE_ACCESS_TOKEN: "admin-bearer-secret",
    QUESTION_ANSWERS: r2.store,
  };

  const fakeSqlFetch = async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    assert.equal(
      url,
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`,
    );
    // workerd throws a TypeError for "error", and "follow" could forward the token.
    assert.equal(init?.redirect, "manual");
    const headers = new Headers(init?.headers);
    authHeaders.push(headers.get("authorization"));
    const body = String(init?.body ?? "");
    sqlQueries.push(body);
    assert.match(body, /FROM transit_data_proxy_usage\b/);
    const fromMatch = /blob1 >= '(\d{4}-\d{2}-\d{2})'/.exec(body);
    const toMatch = /blob1 <= '(\d{4}-\d{2}-\d{2})'/.exec(body);
    assert.ok(fromMatch?.[1] && toMatch?.[1]);
    const data = allRows.filter((row) => row.day >= fromMatch[1]! && row.day <= toMatch[1]!);
    return Response.json({ meta: [], data, rows: data.length });
  };

  const { ctx } = createTestContext({
    env,
    fetch: fakeSqlFetch,
    publicCities: PUBLIC_CITIES,
  });

  // Before any rollup runs, /v2/admin/usage returns an empty summary to an authenticated caller.
  const emptyResp = await workerSource.fetch(
    new Request("https://data.yesid.dev/v2/admin/usage", {
      headers: { authorization: "Bearer admin-bearer-secret" },
    }),
    ctx,
  );
  assert.equal(emptyResp.status, 200);
  assert.equal(emptyResp.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(await emptyResp.json(), {
    version: 1,
    timezone: "America/Toronto",
    updated_at: null,
    total_requests: 0,
    days: [],
  });

  const firstRun = await rollupProxyUsage(ctx, { now: new Date("2026-12-07T05:17:00Z") });
  assert.deepEqual(firstRun, {
    status: "updated",
    writtenDays: ["2026-12-04", "2026-12-05", "2026-12-06"],
  });
  assert.ok(authHeaders.every((h) => h === "Bearer analytics-read-secret"));
  assert.equal(r2.objects.has(dailyUsageKey("2026-12-03")), false, "must not fabricate pre-launch zeros");

  const day6 = JSON.parse(r2.objects.get(dailyUsageKey("2026-12-06"))!.body) as DailyUsageReport;
  assert.equal(day6.requests, 38);
  assert.deepEqual(day6.by_caller, { website: 30, direct: 8 });
  assert.deepEqual(day6.by_city, { city_a: 30, city_b: 8 });

  const day5 = JSON.parse(r2.objects.get(dailyUsageKey("2026-12-05"))!.body) as DailyUsageReport;
  assert.equal(day5.requests, 0);

  // Re-running on the same day is a no-op with zero SQL queries.
  sqlQueries.length = 0;
  const repeatRun = await rollupProxyUsage(ctx, { now: new Date("2026-12-07T08:00:00Z") });
  assert.deepEqual(repeatRun, { status: "up-to-date", writtenDays: [] });
  assert.equal(sqlQueries.length, 0);

  // Advance one day to 2026-12-08 with an older historical entry (2026-06-01) preserved before
  // a complete 90-day window (2026-09-10 through 2026-12-06), leaving only 2026-12-07 missing.
  const storedSummary = JSON.parse(r2.objects.get(USAGE_SUMMARY_KEY)!.body) as UsageSummaryReport;
  const zeroTotals = (day: string) => ({
    day,
    requests: 0,
    by_caller: {},
    by_route: {},
    by_city: {},
    by_status: {},
    by_cache: {},
    by_bot: {},
  });
  const filledWindow: UsageSummaryReport["days"] = [
    {
      day: "2026-06-01",
      requests: 100,
      by_caller: { direct: 100 },
      by_route: { cities: 100 },
      by_city: { none: 100 },
      by_status: { "200": 100 },
      by_cache: { edge: 100 },
      by_bot: { unmarked: 100 },
    },
  ];
  for (
    let ms = Date.parse("2026-09-10T00:00:00Z");
    ms <= Date.parse("2026-12-03T00:00:00Z");
    ms += 86_400_000
  ) {
    filledWindow.push(zeroTotals(new Date(ms).toISOString().slice(0, 10)));
  }
  storedSummary.days = [...filledWindow, ...storedSummary.days];
  storedSummary.total_requests += 100;
  await r2.store.put(USAGE_SUMMARY_KEY, JSON.stringify(storedSummary), {
    httpMetadata: { contentType: "application/json" },
  });

  allRows.push({
    day: "2026-12-07",
    caller: "direct",
    route: "measure",
    city: "city_a",
    status: "200",
    cache: "r2",
    bot: "unmarked",
    requests: 50,
  });

  const nextDayRun = await rollupProxyUsage(ctx, { now: new Date("2026-12-08T05:17:00Z") });
  assert.deepEqual(nextDayRun, { status: "updated", writtenDays: ["2026-12-07"] });
  assert.equal(sqlQueries.length, 1, "incremental morning rollup runs a single SQL query");

  // Verify /v2/admin/usage auth, validation, summary read and single-day read.
  const unauth = await workerSource.fetch(new Request("https://data.yesid.dev/v2/admin/usage"), ctx);
  assert.equal(unauth.status, 401);

  const wrongMethod = await workerSource.fetch(
    new Request("https://data.yesid.dev/v2/admin/usage", {
      method: "POST",
      headers: { authorization: "Bearer admin-bearer-secret" },
    }),
    ctx,
  );
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("allow"), "GET");

  const badQuery = await workerSource.fetch(
    new Request("https://data.yesid.dev/v2/admin/usage?day=not-a-date", {
      headers: { authorization: "Bearer admin-bearer-secret" },
    }),
    ctx,
  );
  assert.equal(badQuery.status, 400);

  const summaryResp = await workerSource.fetch(
    new Request("https://data.yesid.dev/v2/admin/usage", {
      headers: { authorization: "Bearer admin-bearer-secret" },
    }),
    ctx,
  );
  assert.equal(summaryResp.status, 200);
  const summaryBody = (await summaryResp.json()) as UsageSummaryReport;
  assert.equal(summaryBody.total_requests, 200);
  assert.equal(summaryBody.days[0]?.day, "2026-06-01");
  assert.deepEqual(
    summaryBody.days.slice(-4).map((d) => d.day),
    ["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"],
  );

  const dayResp = await workerSource.fetch(
    new Request("https://data.yesid.dev/v2/admin/usage?day=2026-12-06", {
      headers: { authorization: "Bearer admin-bearer-secret" },
    }),
    ctx,
  );
  assert.equal(dayResp.status, 200);
  assert.equal(((await dayResp.json()) as DailyUsageReport).requests, 38);

  const missingDayResp = await workerSource.fetch(
    new Request("https://data.yesid.dev/v2/admin/usage?day=2026-01-01", {
      headers: { authorization: "Bearer admin-bearer-secret" },
    }),
    ctx,
  );
  assert.equal(missingDayResp.status, 404);
});

test("scheduled logs the rollup outcome once", async (t) => {
  const info = t.mock.method(console, "info", () => {});

  await entrypoint.scheduled(
    { scheduledTime: Date.parse("2026-12-07T05:17:00Z") } as ScheduledController,
    {} as Env,
    makeExecutionContext(),
  );

  assert.deepEqual(
    info.mock.calls.map((call) => call.arguments),
    [[{ message: "Proxy usage rollup finished", status: "skipped-no-token" }]],
  );
});

function createFirstRunRollup(
  listTables: () => Response,
  query = () => new Response("unknown table transit_data_proxy_usage", { status: 404 }),
) {
  const sent: string[] = [];
  const r2 = createMemoryR2Store();
  const { ctx } = createTestContext({
    env: {
      CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
      PROXY_USAGE_DATASET: "transit_data_proxy_usage",
      TRANSIT1_ANALYTICS_READ_TOKEN: "analytics-read-secret",
      QUESTION_ANSWERS: r2.store,
    },
    fetch: async (input, init) => {
      // Workers rejects this redirect mode before sending a subrequest. Node accepts it.
      if (init?.redirect === "error") throw new TypeError("Unsupported redirect mode");
      assert.equal(init?.redirect, "manual");
      const request = new Request(input, init);
      assert.equal(
        request.url,
        `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/analytics_engine/sql`,
      );
      const sql = await request.text();
      sent.push(sql);
      return sql.startsWith("SHOW TABLES") ? listTables() : query();
    },
  });
  const run = () => rollupProxyUsage(ctx, { now: new Date("2026-12-07T05:17:00Z") });
  return { r2, sent, run };
}

test("rollupProxyUsage reports missing-dataset only when the token can list tables and it is absent", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const { r2, run } = createFirstRunRollup(() =>
    Response.json({ data: [{ table: "another_dataset" }] }),
  );

  assert.deepEqual(await run(), { status: "missing-dataset", writtenDays: [] });
  assert.equal(r2.objects.size, 0);
  assert.equal(warn.mock.callCount(), 1);
  const logged = String(warn.mock.calls[0]?.arguments[0]);
  assert.match(logged, /transit_data_proxy_usage does not exist yet \(query HTTP 404/);
  assert.equal(logged.includes("analytics-read-secret"), false);
});

test("rollupProxyUsage throws on a first run when the missing-dataset answer cannot be confirmed", async () => {
  const cases: Array<[() => Response, RegExp]> = [
    // The token cannot see this account's analytics at all.
    [() => new Response("forbidden", { status: 403 }), /SHOW TABLES failed with HTTP 403/],
    // The dataset exists, so the query's "unknown table" is not a new dataset.
    [
      () => Response.json({ data: [{ table: "transit_data_proxy_usage" }] }),
      /SHOW TABLES lists it/,
    ],
    [() => Response.json({ success: false }), /SHOW TABLES response is invalid/],
    [() => Response.json({ data: ["another_dataset"] }), /SHOW TABLES response is invalid/],
  ];
  for (const [listTables, expected] of cases) {
    const { r2, run } = createFirstRunRollup(listTables);
    await assert.rejects(run, expected);
    assert.equal(r2.objects.size, 0);
  }
});

test("rollupProxyUsage recognises the contracted wording of a missing table", async (t) => {
  t.mock.method(console, "warn", () => {});
  const { run } = createFirstRunRollup(
    () => Response.json({ data: [] }),
    () => new Response("Code: 60, Table x doesn't exist", { status: 400 }),
  );

  assert.deepEqual(await run(), { status: "missing-dataset", writtenDays: [] });
});

test("rollupProxyUsage rejects a redirect without following it or asking for tables", async () => {
  const { r2, sent, run } = createFirstRunRollup(
    () => Response.json({ data: [] }),
    () =>
      new Response("the resource does not exist here", {
        status: 302,
        headers: { location: "https://redirect.test/" },
      }),
  );

  await assert.rejects(run, /Analytics Engine SQL query failed with HTTP 302$/);
  assert.equal(sent.length, 1);
  assert.equal(r2.objects.size, 0);
});

test("rollupProxyUsage never treats a missing dataset as empty once a stored summary exists", async () => {
  const r2 = createMemoryR2Store();
  let nextResponse = () => new Response("not found", { status: 404 });

  const env: ProxyBindings = {
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
    PROXY_USAGE_DATASET: "transit_data_proxy_usage",
    TRANSIT1_ANALYTICS_READ_TOKEN: "analytics-read-secret",
    QUESTION_ANSWERS: r2.store,
  };

  const { ctx } = createTestContext({
    env,
    fetch: async () => nextResponse(),
    publicCities: PUBLIC_CITIES,
  });

  // Seed a stored summary through 2026-12-05 so 2026-12-06 is missing.
  const seededSummary: UsageSummaryReport = {
    version: 1,
    timezone: "America/Toronto",
    updated_at: "2026-12-06T05:17:00Z",
    total_requests: 15,
    days: [
      {
        day: "2026-12-05",
        requests: 15,
        by_caller: { website: 15 },
        by_route: { cities: 15 },
        by_city: { none: 15 },
        by_status: { "200": 15 },
        by_cache: { edge: 15 },
        by_bot: { unmarked: 15 },
      },
    ],
  };
  const seededBody = JSON.stringify(seededSummary);
  await r2.store.put(USAGE_SUMMARY_KEY, seededBody, {
    httpMetadata: { contentType: "application/json" },
  });

  // Once a stored summary exists, HTTP 404 must throw rather than freezing 2026-12-06 as 0.
  await assert.rejects(
    () => rollupProxyUsage(ctx, { now: new Date("2026-12-07T05:17:00Z") }),
    /Analytics Engine SQL query failed with HTTP 404/,
  );
  assert.equal(r2.objects.has(dailyUsageKey("2026-12-06")), false);
  assert.equal(r2.objects.get(USAGE_SUMMARY_KEY)?.body, seededBody);

  // An "unknown table" or "does not exist" SQL error must also throw once a stored summary exists.
  nextResponse = () =>
    new Response("Code: 60, Table transit_data_proxy_usage does not exist", { status: 400 });
  await assert.rejects(
    () => rollupProxyUsage(ctx, { now: new Date("2026-12-07T05:17:00Z") }),
    /Analytics Engine SQL query failed with HTTP 400/,
  );
  assert.equal(r2.objects.has(dailyUsageKey("2026-12-06")), false);
  assert.equal(r2.objects.get(USAGE_SUMMARY_KEY)?.body, seededBody);
});
