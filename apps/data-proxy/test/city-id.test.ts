import assert from "node:assert/strict";
import { test } from "node:test";

import { previewCity } from "../scripts/private-preview.mjs";
import { publicBasemapUrl } from "../src/basemap.ts";
import { CITY_ID } from "../src/question-catalogue.ts";
import type { FetchFn } from "../src/types.ts";
import worker from "../src/worker.ts";
import { createTestContext } from "./helpers/proxy-context.ts";

const ACCEPTED = ["a", "7", "fixture_city-2", "a".repeat(64)];
const REFUSED = ["a".repeat(65), "-city", "_city", "City", "ci.ty"];

test("the private preview takes --city only in the catalogue form", () => {
  for (const id of ACCEPTED) assert.equal(previewCity(id), id);
  for (const id of [...REFUSED, "", undefined]) {
    assert.throws(() => previewCity(id), /Give --city <id>/, String(id));
  }
});

/** Ask the Worker with every sample listed as public, so only the id's form can turn it away. */
async function ask(path: string) {
  const reads: string[] = [];
  const fetch: FetchFn = async (input) => {
    reads.push(new Request(input).url);
    return new Response("not found", { status: 404 });
  };
  const { ctx } = createTestContext({
    env: {
      TRANSIT1_R2_ENDPOINT: "https://fixture.r2.cloudflarestorage.com",
      TRANSIT1_R2_READ_ACCESS_KEY_ID: "test-key",
      TRANSIT1_R2_READ_SECRET_ACCESS_KEY: "test-secret",
      QUESTION_LIMIT: { limit: async () => ({ success: true }) },
    },
    cache: null,
    fetch,
    publicCities: new Set([...ACCEPTED, ...REFUSED]),
  });
  const response = await worker.fetch(new Request(`https://data.yesid.dev${path}`), ctx);
  return { body: await response.text(), reads };
}

test("every path that carries a city id takes the catalogue form", async () => {
  for (const [ids, accepted] of [[ACCEPTED, true], [REFUSED, false]] as const) {
    for (const id of ids) {
      assert.equal(CITY_ID.test(id), accepted, id);

      const legacy = `/data/v1/${id}/static/basemap/map.pmtiles`;
      assert.equal(publicBasemapUrl(id, legacy) !== null, accepted, `catalog tile address: ${id}`);

      const tile = await ask(`/v2/${id}/basemap/map.pmtiles`);
      assert.equal(tile.reads.some((url) => url.includes("/basemaps/v1/")), accepted, `tile: ${id}`);

      const open = await ask(`/v2/open-data/files/${id}/2026-11-25/v13/stop_events.parquet`);
      assert.equal(open.reads.length > 0, accepted, `open data file: ${id}`);

      // A table nobody publishes is refused after the path is read and before any storage.
      const download = await ask(`/v2/${id}/download/2026-11-25/unknown.parquet`);
      assert.equal(download.body.includes("file not found"), accepted, `download: ${id}`);
    }
  }
});
