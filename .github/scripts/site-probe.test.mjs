import assert from "node:assert/strict";
import test from "node:test";
import { probeSites, SITE_CHECKS } from "./site-probe.mjs";

test("a repeated site failure opens the existing alert channel and exits failing", async () => {
  const alerts = [];
  let calls = 0;
  const result = await probeSites({
    checks: [SITE_CHECKS[0]],
    fetchFn: async () => {
      calls++;
      return new Response("down", { status: 503 });
    },
    pause: async () => {},
    alert: (...args) => alerts.push(args),
  });
  assert.equal(result, 1);
  assert.equal(calls, 2);
  assert.equal(alerts[0][0], "fire");
  assert.equal(alerts[0][1], "site-availability");
  assert.match(alerts[0][3], /transit-health.*health failed/);
});

test("the home page must name the site, and the old name no longer counts", async () => {
  const home = SITE_CHECKS.find(({ name }) => name === "transit-home");
  const probe = (title) =>
    probeSites({
      checks: [home],
      fetchFn: async () =>
        new Response(`<html><title>${title}</title></html>`, { headers: { "content-type": "text/html" } }),
      pause: async () => {},
      alert: () => {},
    });
  assert.equal(await probe("Overview · transitstats.ca"), 0);
  assert.equal(await probe("Overview · Transit"), 1);
  assert.equal(await probe("Parked domain"), 1);
});

const healthy = () =>
  Response.json({
    status: "ok",
    engine: "ok",
    proxy: "ok",
    service: "transit1-web",
    commit: "b5b283781a6fe6ab12c424dd685bbb854d515962",
    branch: "main",
  });

test("a single transient failure retries once and resolves the outage when recovered", async () => {
  const alerts = [];
  let calls = 0;
  const result = await probeSites({
    checks: [SITE_CHECKS[0]],
    fetchFn: async () =>
      ++calls === 1 ? new Response(null, { status: 502 }) : healthy(),
    pause: async (ms) => assert.equal(ms, 5000),
    alert: (...args) => alerts.push(args),
  });
  assert.equal(result, 0);
  assert.equal(calls, 2);
  assert.equal(alerts[0][0], "resolve");
});

test("all public targets must pass before resolving the shared outage", async () => {
  const visited = [];
  const alerts = [];
  const result = await probeSites({
    fetchFn: async (url, init) => {
      visited.push(url);
      assert.equal(init.redirect, "manual");
      assert.ok(init.signal instanceof AbortSignal);
      if (url.endsWith("/v2/cities")) {
        return Response.json({ default_provider: "fixture", providers: [{ id: "fixture", inputs: {} }] });
      }
      assert.equal(init.headers["cache-control"], "no-cache");
      return url.endsWith("/health")
        ? healthy()
        : new Response("<html><title>transitstats.ca | Yesid</title></html>", {
              headers: { "content-type": "text/html" },
            });
    },
    alert: (...args) => alerts.push(args),
  });
  assert.equal(result, 0);
  assert.deepEqual(visited, [
    "https://transitstats.ca/health",
    "https://transitstats.ca/",
    "https://yesid.dev/",
    "https://data.yesid.dev/v2/cities",
  ]);
  assert.equal(alerts[0][0], "resolve");
});

for (const [name, response] of [
  ["dishonest health", () => Response.json({ status: "ok" })],
  ["bad JSON", () => new Response("oops")],
  [
    "redirect",
    () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.org" },
      }),
  ],
  [
    "timeout",
    () => {
      throw new DOMException("sensitive detail", "TimeoutError");
    },
  ],
]) {
  test(`${name} alerts without leaking response or exception details`, async () => {
    const alerts = [];
    assert.equal(
      await probeSites({
        checks: [SITE_CHECKS[0]],
        fetchFn: response,
        pause: async () => {},
        alert: (...args) => alerts.push(args),
      }),
      1,
    );
    assert.equal(alerts[0][0], "fire");
    assert.doesNotMatch(alerts[0][3], /sensitive detail|oops|example.org/);
  });
}

test("a 200 error document cannot resolve a home-page outage", async () => {
  const alerts = [];
  assert.equal(
    await probeSites({
      checks: [SITE_CHECKS[1]],
      fetchFn: async () =>
        new Response("<html>Unavailable</html>", {
          headers: { "content-type": "text/html" },
        }),
      pause: async () => {},
      alert: (...args) => alerts.push(args),
    }),
    1,
  );
  assert.match(alerts[0][3], /missing page content/);
});

test("failure to deliver the alert is a failing probe, never a green result", async () => {
  await assert.rejects(
    probeSites({
      checks: [SITE_CHECKS[0]],
      fetchFn: async () => healthy(),
      alert: () => {
        throw new Error("issue delivery failed");
      },
    }),
    /issue delivery failed/,
  );
});

test("39-city scheduled probe rotates 5 historical cities and retry stays inside 80/60s and the 5-minute job budget", async () => {
  let clock = Date.parse("2026-12-07T13:04:00Z");
  const startClock = clock;
  const admissions = [];
  let maxWindowAdmissions = 0;
  const downloadsSeen = new Set();
  const recordSeen = new Set();
  const alerts = [];
  const providers = Array.from({ length: 39 }, (_, i) => ({
    id: `city-${String(i + 1).padStart(2, "0")}`,
    inputs: { vehicle_positions: true, trip_updates: true },
    basemap_v2_url: `/v2/city-${String(i + 1).padStart(2, "0")}/basemap/city.pmtiles`,
    record_through: "2026-12-06",
    download_licence: {},
  }));

  const admit = (count) => {
    while (admissions.length > 0 && admissions[0] <= clock - 60_000) {
      admissions.shift();
    }
    for (let i = 0; i < count; i += 1) {
      if (admissions.length >= 100) {
        return Response.json(
          { message: "question limit exceeded" },
          { status: 503, headers: { "retry-after": "60" } },
        );
      }
      admissions.push(clock);
      maxWindowAdmissions = Math.max(maxWindowAdmissions, admissions.length);
    }
    return null;
  };

  const result = await probeSites({
    now: () => clock,
    rotationSlot: 42,
    pause: async (ms) => {
      clock += ms;
    },
    alert: (...args) => alerts.push(args),
    fetchFn: async (url) => {
      const target = new URL(url instanceof Request ? url.url : url);
      if (target.href === "https://transitstats.ca/health") return healthy();
      if (target.href === "https://yesid.dev/") {
        return new Response("<html><title>Yesid</title></html>", {
          headers: { "content-type": "text/html" },
        });
      }
      if (target.href === "https://transitstats.ca/") {
        const denied = admit(9);
        return (
          denied ??
          new Response("<html><title>transitstats.ca</title></html>", {
            headers: { "content-type": "text/html" },
          })
        );
      }
      if (target.pathname === "/v2/cities") {
        const denied = admit(1);
        return denied ?? Response.json({ default_provider: "city-01", providers });
      }
      const [, , id, endpoint] = target.pathname.split("/");
      if (endpoint === "basemap") {
        return new Response("PMTiles", {
          status: 206,
          headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
        });
      }
      const denied = admit(1);
      if (denied) return denied;
      const isStaleCity = id === "city-20" && endpoint === "live";
      const feedTime = new Date(clock - (isStaleCity ? 300_000 : 10_000)).toISOString();
      const baseFeed = {
        captured_at: feedTime,
        fresh_for_seconds: 90,
        source_lag_seconds: 0,
        read_failed: false,
      };
      if (endpoint === "live") {
        return Response.json({
          version: 2,
          city: id,
          feeds: {
            vehicle_positions: { ...baseFeed, family: "vehicle_positions" },
            trip_updates: { ...baseFeed, family: "trip_updates" },
          },
        });
      }
      if (endpoint === "live-trips") {
        return Response.json({
          version: 2,
          city: id,
          feed: { ...baseFeed, family: "trip_updates" },
          trip_updates: [],
        });
      }
      if (endpoint === "download") {
        downloadsSeen.add(id);
        return Response.json({ city: id, service_date: "2026-12-06", status: "complete", files: [{}] });
      }
      recordSeen.add(id);
      return Response.json({
        city: id,
        from: "2026-12-06",
        to: "2026-12-06",
        days: [{ service_date: "2026-12-06" }],
      });
    },
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.doesNotMatch(alerts[0][3], /\(busy\)/);
  assert.match(alerts[0][3], /v2 city-20 fresh live failed \(stale\)/);
  assert.equal(downloadsSeen.size, 5);
  assert.equal(recordSeen.size, 5);
  assert.ok(maxWindowAdmissions <= 80, `Expected <= 80 admissions per 60 s, got ${maxWindowAdmissions}`);
  assert.ok(clock - startClock < 160_000, `Expected retry run < 160 s, got ${clock - startClock} ms`);
});
