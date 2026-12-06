import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertLoopback,
  engineBinding,
  localLiveResponse,
  previewCityList,
  publishDeclaration,
  sameOriginCatalog,
  writePreviewDeclarations,
} from "../scripts/private-preview.mjs";

const PRIVATE = `declaration: 2
id: gamma
stage: capturing
capture_enabled: true
labels:
  en: {city: Gamma, operator: GT}
  fr: {city: Gamma, operator: GT}
feeds:
  - family: trip_updates
    format: gtfs-rt
    url: https://example.org/trips
`;

test("refuses anything but this computer", () => {
  for (const url of ["http://127.0.0.1:4417", "http://localhost:1", "http://[::1]:8790"]) {
    assert.equal(assertLoopback(url), url);
  }
  for (const url of ["http://0.0.0.0:4417", "https://data.yesid.dev", "http://192.168.1.5:80"]) {
    assert.throws(() => assertLoopback(url), /only talks to this computer/);
  }
  assert.throws(() => engineBinding("https://transit-engine.example"), /only talks/);
});

test("previews the public cities plus only the named one", () => {
  const declarations = {
    alpha: { stage: "public" },
    beta: { stage: "public" },
    gamma: { stage: "capturing" },
    delta: { stage: "candidate" },
  };
  assert.deepEqual([...previewCityList(declarations, "gamma")].sort(), ["alpha", "beta", "gamma"]);
  assert.throws(() => previewCityList(declarations, "omega"), /No declaration/);
});

test("switches only the named declaration's publication flags", () => {
  assert.equal(
    publishDeclaration(PRIVATE),
    PRIVATE.replace("stage: capturing", "stage: public"),
  );
  assert.match(publishDeclaration("declaration: 2\nstage: capturing\n"), /^stage: public$/m);
  assert.throws(() => publishDeclaration("declaration: 2\nid: x\n"), /Unexpected/);

  const source = mkdtempSync(join(tmpdir(), "preview-source-"));
  const target = join(mkdtempSync(join(tmpdir(), "preview-target-")), "providers");
  writeFileSync(join(source, "gamma.yaml"), PRIVATE);
  writeFileSync(join(source, "delta.yaml"), "declaration: 2\nstage: capturing\n");
  writeFileSync(join(source, "default-city.txt"), "alpha\n");
  writePreviewDeclarations(source, target, "gamma");
  assert.match(readFileSync(join(target, "gamma.yaml"), "utf8"), /^stage: public$/m);
  assert.equal(readFileSync(join(target, "delta.yaml"), "utf8"), "declaration: 2\nstage: capturing\n");
  assert.equal(readFileSync(join(target, "default-city.txt"), "utf8"), "alpha\n");
  assert.equal(readFileSync(join(source, "gamma.yaml"), "utf8"), PRIVATE);
});

test("serves the local publisher's live objects with R2's range and ETag rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "preview-live-"));
  mkdirSync(join(dir, "live", "v2", "gamma"), { recursive: true });
  const bundle = Buffer.from("[1,2][3,4]");
  writeFileSync(join(dir, "live", "v2", "gamma", "trips.bin"), bundle);
  const etag = `"${createHash("md5").update(bundle).digest("hex")}"`;

  const part = localLiveResponse(dir, "gamma", "live/v2/gamma/trips.bin", "GET",
    new Headers({ range: "bytes=5-9", "if-match": etag }));
  assert.ok(part);
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), "bytes 5-9/10");
  assert.equal(await part.text(), "[3,4]");
  assert.equal(localLiveResponse(dir, "gamma", "live/v2/gamma/trips.bin", "GET",
    new Headers({ "if-match": '"stale"' }))?.status, 412);
  assert.equal(localLiveResponse(dir, "gamma", "live/v2/gamma.json", "GET", new Headers())?.status,
    404);
  assert.equal(localLiveResponse(dir, "gamma", "live/v2/alpha.json", "GET", new Headers()), null);
  mkdirSync(join(dir, "live", "v2", "bundles", "gamma"), { recursive: true });
  writeFileSync(join(dir, "live", "v2", "bundles", "gamma", "trips.0123456789ab.bin"), bundle);
  const immutable = localLiveResponse(dir, "gamma", "live/v2/bundles/gamma/trips.0123456789ab.bin",
    "GET", new Headers({ range: "bytes=0-4" }));
  assert.ok(immutable);
  assert.equal(await immutable.text(), "[1,2]");
  assert.equal(localLiveResponse(dir, "gamma", "live/v2/bundles/gamma/../gamma.json", "GET",
    new Headers()), null);
  assert.equal(localLiveResponse(dir, "gamma", "live/v2/bundles/alpha/trips.0123456789ab.bin",
    "GET", new Headers()), null);
  assert.equal(localLiveResponse(dir, "gamma", "alpha/2026-06-01/v12/manifest.json", "GET",
    new Headers()), null);
});

test("points public tile addresses at the preview origin", () => {
  const body = JSON.stringify({
    providers: [
      { id: "alpha", basemap_v2_url: "https://data.yesid.dev/v2/alpha/basemap/alpha.pmtiles" },
      { id: "beta", basemap_v2_url: null },
    ],
  });
  const parsed = JSON.parse(sameOriginCatalog(body)) as { providers: Array<{ basemap_v2_url: string | null }> };
  assert.deepEqual(parsed.providers.map((p) => p.basemap_v2_url), [
    "/v2/alpha/basemap/alpha.pmtiles",
    null,
  ]);
});
