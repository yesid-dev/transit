import assert from "node:assert/strict";
import { test } from "node:test";
import { createCatalogueCache } from "../src/catalogue-view.ts";
import { parsePublicCityCatalog } from "../src/validate.ts";
import worker from "../src/worker.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

const RECEIPTS_REVISION = "a".repeat(64);
const DAY_RECEIPT = "b".repeat(64);
const STRETCH_DAY = "c".repeat(64);
const STRETCH_MONTH = "d".repeat(64);

function sampleCatalogRaw(revision = "0123456789abcdef", cleaningVersion = 13): string {
  return JSON.stringify({
    cleaning_version: cleaningVersion,
    answer_revision: revision,
    default_provider: "demo",
    record_receipts_revision: RECEIPTS_REVISION,
    capabilities: {
      questions: {
        measure: {
          measure: ["on_time"],
          from: true,
          to: true,
        },
        cities: {},
      },
      map_readings: [["late", "stop_id"]],
    },
    providers: [
      {
        id: "demo",
        timezone: "America/Toronto",
        basemap_url: "/data/v1/demo/static/basemap/demo-v1.pmtiles",
        record_through: "2020-01-02",
        record_receipts: {
          "2020-01-01": DAY_RECEIPT,
          "2020-01-02": DAY_RECEIPT,
        },
        stretch_receipts: {
          days: { "2020-01-01": STRETCH_DAY },
          months: { "2020-01": STRETCH_MONTH },
        },
      },
    ],
  });
}

test("CatalogueCache parses identical raw bodies once and never mutates cached internal state", () => {
  let parseCalls = 0;
  const cache = createCatalogueCache({
    maxEntries: 2,
    parse(raw) {
      parseCalls += 1;
      return parsePublicCityCatalog(raw);
    },
  });

  const raw = sampleCatalogRaw();
  const views = Array.from({ length: 12 }, () => cache.read(raw));
  assert.equal(parseCalls, 1);

  const view = views[0]!;
  for (const entry of views) assert.equal(entry, view);

  // Public JSON strips internal fields and rewrites basemap_v2_url per origin without mutating the view.
  const prodPublic = JSON.parse(view.publicJson("https://data.yesid.dev")) as Record<string, unknown>;
  const stagingPublic = JSON.parse(view.publicJson("https://data1.yesid.dev")) as Record<string, unknown>;
  assert.equal("capabilities" in prodPublic, false);
  assert.equal("record_receipts_revision" in prodPublic, false);
  const prodProviders = prodPublic.providers as Array<Record<string, unknown>>;
  const stagingProviders = stagingPublic.providers as Array<Record<string, unknown>>;
  assert.equal(prodProviders[0]?.basemap_v2_url, "https://data.yesid.dev/v2/demo/basemap/demo-v1.pmtiles");
  assert.equal(stagingProviders[0]?.basemap_v2_url, "https://data1.yesid.dev/v2/demo/basemap/demo-v1.pmtiles");
  assert.equal("basemap_url" in (prodProviders[0] ?? {}), false);
  assert.equal("record_receipts" in (prodProviders[0] ?? {}), false);
  assert.equal("stretch_receipts" in (prodProviders[0] ?? {}), false);

  // Internal fields remain intact after serving public JSON.
  assert.equal(view.version, "13");
  assert.equal(view.revision, "0123456789abcdef");
  assert.equal(view.receiptsHeader, RECEIPTS_REVISION);
  assert.equal(view.hasDefaultProvider, true);
  assert.deepEqual(view.capabilities.map_readings, [["late", "stop_id"]]);
  assert.deepEqual(view.receipts("demo"), { "2020-01-01": DAY_RECEIPT, "2020-01-02": DAY_RECEIPT });
  assert.deepEqual(view.stretchReceipts("demo"), {
    days: { "2020-01-01": STRETCH_DAY },
    months: { "2020-01": STRETCH_MONTH },
  });

  // Bounded LRU evicts the oldest body when capacity is exceeded and ignores malformed JSON.
  assert.equal(cache.read("{not-json"), null);
  assert.equal(parseCalls, 2);
  const raw2 = sampleCatalogRaw("1111111111111111");
  const raw3 = sampleCatalogRaw("2222222222222222");
  cache.read(raw2);
  // Touch raw so raw2 becomes the least-recently used entry.
  cache.read(raw);
  cache.read(raw3);
  assert.equal(parseCalls, 4);
  // raw and raw3 stay cached; raw2 was evicted.
  cache.read(raw);
  cache.read(raw3);
  assert.equal(parseCalls, 4);
  cache.read(raw2);
  assert.equal(parseCalls, 5);
});

test("repeated and concurrent proxy questions parse a cached /cities body once without stripping capabilities", async (t) => {
  const catalogRaw = sampleCatalogRaw("abcdef0123456789", 13);
  const answerRaw = JSON.stringify({
    value: { on_time: 0.85 },
    state_text: { en: "Measured", fr: "Mesuré" },
    evidence: { cleaning_versions: [13], days_pending: [], counts: { scheduled: 100 } },
  });
  let cityFetches = 0;
  let measureFetches = 0;

  const harness = createTestContext({
    publicCities: new Set(["demo"]),
    defaultCity: "demo",
    env: {
      TRANSIT1_ENGINE_ACCESS_TOKEN: "test-token",
      QUESTION_LIMIT: {
        async limit() {
          return { success: true };
        },
      },
      ENGINE: {
        async fetch(request) {
          const { pathname } = new URL(request.url);
          if (pathname === "/cities") {
            cityFetches += 1;
            return new Response(catalogRaw, {
              headers: { "content-type": "application/json" },
            });
          }
          measureFetches += 1;
          return new Response(answerRaw, {
            headers: {
              "content-type": "application/json",
              "x-transit-cleaning-version": "13",
              "x-transit-answer-revision": "abcdef0123456789",
              "x-transit-record-receipts": RECEIPTS_REVISION,
              "x-transit-days-pending": "0",
            },
          });
        },
      },
    },
  });

  const originalParse = JSON.parse;
  let catalogParseCount = 0;
  t.mock.method(JSON, "parse", ((text: string, reviver?: Parameters<typeof JSON.parse>[1]) => {
    if (text === catalogRaw) catalogParseCount += 1;
    return originalParse(text, reviver);
  }) as typeof JSON.parse);

  const call = async (path: string) => {
    const response = await worker.fetch(new Request(`https://data.yesid.dev${path}`), harness.ctx);
    await harness.flush();
    return response;
  };

  // Prime /v2/cities first so serving the public catalog strips internal fields from the HTTP reply.
  const firstCities = await call("/v2/cities");
  assert.equal(firstCities.status, 200);
  assert.equal(firstCities.headers.get("x-transit-record-receipts"), RECEIPTS_REVISION);
  const firstCitiesJson = originalParse(await firstCities.text()) as Record<string, unknown>;
  assert.equal("capabilities" in firstCitiesJson, false);
  assert.equal(cityFetches, 1);
  assert.equal(catalogParseCount, 1);

  // Prime one dated question so subsequent hits read only from Edge Cache.
  const measurePath = "/v2/demo/measure?measure=on_time&from=2020-01-01&to=2020-01-02";
  const firstMeasure = await call(measurePath);
  assert.equal(firstMeasure.status, 200);
  assert.equal(measureFetches, 1);
  assert.equal(catalogParseCount, 1);

  // A question unsupported by the Engine's cached capability statement must still be detected
  // after /v2/cities was served (proving capabilities were not mutated away).
  const unsupportedMap = await call(
    "/v2/demo/measure?measure=clear_run_time_lost&group=segment&view=map&from=2020-01-01&to=2020-01-02",
  );
  assert.equal(unsupportedMap.status, 409);
  assert.equal(measureFetches, 1);

  // Run N concurrent mixed requests against the cached /cities body.
  const burst = await Promise.all([
    ...Array.from({ length: 6 }, () => call("/v2/cities")),
    ...Array.from({ length: 6 }, () => call(measurePath)),
  ]);
  for (const response of burst) assert.equal(response.status, 200);
  assert.equal(cityFetches, 1);
  assert.equal(measureFetches, 1);
  assert.equal(catalogParseCount, 1);
});
