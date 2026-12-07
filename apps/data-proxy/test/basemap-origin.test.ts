import assert from "node:assert/strict";
import { test } from "node:test";

import { publicBasemapUrl } from "../src/basemap.ts";

const legacy = "/data/v1/alpha/static/basemap/alpha.pmtiles";

test("map tiles load from the proxy that answered the catalog, and only from a data address", () => {
  assert.equal(publicBasemapUrl("alpha", legacy), "https://data.yesid.dev/v2/alpha/basemap/alpha.pmtiles");
  assert.equal(
    publicBasemapUrl("alpha", legacy, "https://data1.yesid.dev"),
    "https://data1.yesid.dev/v2/alpha/basemap/alpha.pmtiles",
  );
  for (const origin of ["https://transit.yesid.dev", "https://data2.yesid.dev", "http://data1.yesid.dev", "https://evil.example"]) {
    assert.equal(publicBasemapUrl("alpha", legacy, origin), "https://data.yesid.dev/v2/alpha/basemap/alpha.pmtiles", origin);
  }
  assert.equal(publicBasemapUrl("beta", legacy, "https://data1.yesid.dev"), null);
});
