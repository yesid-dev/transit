import assert from "node:assert/strict";
import test from "node:test";
import {
  CITY_SITEMAP_ADMISSION_COST,
  FIRST_DAY_PAGE_ADMISSION_COST,
  PACE_BURST,
  PACE_INTERVAL_MS,
  PACE_WINDOW_LIMIT,
  PACE_WINDOW_MS,
  RECORDED_PAGE_ADMISSION_COST,
  RECORD_ROTATION_COUNT,
  ROTATION_WINDOW_MS,
  createPacer,
  probeV2,
  probeWebHealth,
  probeWebPages,
  SITE_NAMES,
  SITEMAP_INDEX_ADMISSION_COST,
} from "../scripts/probe-v2.mjs";

type ProbeFetch = typeof fetch;

const day = "2026-11-24";
const captured = "2026-11-26T17:00:00Z";
const feed = {
  family: "trip_updates",
  captured_at: captured,
  fresh_for_seconds: 90,
  source_lag_seconds: 0,
  read_failed: false,
};

function fixture(path?: string, response?: () => Response): ProbeFetch {
  return async (url, options) => {
    const target = new URL(url instanceof Request ? url.url : url);
    assert.equal(target.origin, "https://data.example");
    assert.equal(options?.redirect, "manual");
    const key = target.pathname + target.search;
    if (key === path && response) return response();
    switch (key) {
      case "/v2/cities":
        return Response.json({
          default_provider: "fixture",
          providers: [
            {
              id: "fixture",
              inputs: { trip_updates: true },
              basemap_v2_url: "/v2/fixture/basemap/city.pmtiles",
              record_through: day,
              download_licence: {},
            },
            { id: "schedule_only", inputs: { static_schedule: true } },
          ],
        });
      case "/v2/fixture/live":
        return Response.json({ version: 2, city: "fixture", feeds: { trip_updates: feed } });
      case "/v2/fixture/live-trips?stop=1":
        return Response.json({ version: 2, city: "fixture", feed, trip_updates: [] });
      case "/v2/fixture/basemap/city.pmtiles":
        assert.equal(new Headers(options?.headers).get("range"), "bytes=0-6");
        return new Response("PMTiles", {
          status: 206,
          headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
        });
      case `/v2/fixture/download?date=${day}`:
        return Response.json({ city: "fixture", service_date: day, status: "complete", files: [{}] });
      case `/v2/fixture/data-health?from=${day}&to=${day}`:
        return Response.json({ city: "fixture", from: day, to: day, days: [{ service_date: day }] });
      default:
        assert.fail(`Unexpected public request ${key}`);
    }
  };
}

const run = (fetchFn: ProbeFetch, seconds = 30, requireFresh = false) => probeV2({
  fetchFn,
  dataOrigin: "https://data.example",
  requireFresh,
  now: () => Date.parse(captured) + seconds * 1_000,
});

test("discovers cities, respects capabilities, and checks the announced record date", async () => {
  assert.deepEqual(await run(fixture()), []);
});

test("stale, well-formed live answers pass deploy verification and fail scheduled monitoring", async () => {
  assert.deepEqual(await run(fixture(), 120), []);
  assert.deepEqual(await run(fixture(), 120, true), [
    "v2 fixture fresh live failed (stale)",
    "v2 fixture live trips failed (stale)",
  ]);
});

const withFeed = (changes: Record<string, unknown>): ProbeFetch => {
  const changed = { ...feed, ...changes };
  const fetchFn = fixture();
  return async (url, init) => {
    const key = new URL(url instanceof Request ? url.url : url).pathname;
    if (key === "/v2/fixture/live") {
      return Response.json({ version: 2, city: "fixture", feeds: { trip_updates: changed } });
    }
    if (key === "/v2/fixture/live-trips") {
      return Response.json({ version: 2, city: "fixture", feed: changed, trip_updates: [] });
    }
    return fetchFn(url, init);
  };
};

test("scheduled monitoring passes a stale feed only while its source is still asked and failing", async () => {
  const at = (seconds: number) => new Date(Date.parse(captured) + seconds * 1_000).toISOString();
  const stale = ["v2 fixture fresh live failed (stale)", "v2 fixture live trips failed (stale)"];
  const recent = { attempted_at: at(110) };
  // Fresh feeds pass with or without the attempt fields.
  assert.deepEqual(await run(withFeed({ ...recent, attempt_failure: "source_unreadable" }), 30, true), []);
  // Stale, and the source answered with an unreadable file or did not answer 10 s ago.
  for (const attempt_failure of ["source_unreadable", "source_unreachable"]) {
    assert.deepEqual(await run(withFeed({ ...recent, attempt_failure }), 120, true), []);
  }
  // A long outage: the worker backs off, and its last attempt is four minutes old.
  assert.deepEqual(
    await run(withFeed({ attempted_at: at(360), attempt_failure: "source_unreachable" }), 600, true),
    [],
  );
  const failing: Array<Record<string, unknown>> = [
    // The last attempt is older than the retry ceiling: nobody is asking the source any more.
    { attempted_at: at(-240), attempt_failure: "source_unreadable" },
    // The publisher could not read what was captured.
    { ...recent, attempt_failure: "source_unreadable", read_failed: true },
    // Today's answers carry no attempt fields.
    {},
    // The attempt is known but did not fail on the source's side.
    recent,
    { ...recent, attempt_failure: "capture" },
    { attempted_at: "unavailable", attempt_failure: "source_unreadable" },
    // An attempt dated in the future is not accepted.
    { attempted_at: at(180), attempt_failure: "source_unreachable" },
  ];
  for (const changes of failing) {
    assert.deepEqual(await run(withFeed(changes), 120, true), stale);
  }
});

test("monitoring and deploy smoke excuse a feed with no capture time only while its source is failing", async () => {
  const at = (seconds: number) => new Date(Date.parse(captured) + seconds * 1_000).toISOString();
  const shape = ["v2 fixture fresh live failed (shape)", "v2 fixture live trips failed (shape)"];
  const deployShape = ["v2 fixture live answer failed (shape)", "v2 fixture live trips failed (shape)"];
  const uncaptured = {
    captured_at: null,
    source_at: null,
    attempted_at: at(110),
    attempt_failure: "source_unreachable",
  };
  // After a restart or spool age prune during a long source outage, both scheduled monitoring
  // and deploy smoke accept a verified fresh source gap on an individual city.
  assert.deepEqual(await run(withFeed(uncaptured), 120, true), []);
  assert.deepEqual(await run(withFeed(uncaptured), 120, false), []);
  // Without a valid recent source failure, or with a corrupt timestamp, both fail with shape.
  for (const changes of [
    { captured_at: null, source_at: null },
    { ...uncaptured, attempt_failure: "capture" },
    { ...uncaptured, read_failed: true },
    { ...uncaptured, attempted_at: at(-240) },
    { ...uncaptured, captured_at: "unavailable" },
  ]) {
    assert.deepEqual(await run(withFeed(changes), 120, true), shape);
    assert.deepEqual(await run(withFeed(changes), 120, false), deployShape);
  }
});

test("monitoring and deploy smoke accept a snapshot without readings only while paused covers now", async () => {
  const pause = {
    from: "2026-12-26T02:00:00-07:00",
    until: "2026-12-26T04:00:00-07:00",
  };
  const duringMs = Date.parse("2026-12-26T10:33:00Z"); // 03:33 -07:00
  const beforeMs = Date.parse("2026-12-26T08:59:59Z"); // 01:59:59 -07:00
  const graceMs = Date.parse("2026-12-26T11:00:30Z"); // 04:00:30 -07:00 (inside poll interval + 60 s)
  const pastGraceMs = Date.parse("2026-12-26T11:06:00Z"); // 04:06:00 -07:00 (past 300 + 60 s)

  const probeAt = (changes: Record<string, unknown>, nowMs: number, requireFresh: boolean) =>
    probeV2({
      fetchFn: withFeed(changes),
      dataOrigin: "https://data.example",
      requireFresh,
      now: () => nowMs,
    });

  const pausedEmpty = {
    captured_at: null,
    source_at: null,
    read_failed: false,
    expected_every_seconds: 300,
    paused: pause,
  };
  // Inside the pause and during the post-pause grace window before the first capture arrives,
  // both deploy smoke and scheduled monitoring accept no readings and stale pre-pause readings.
  for (const okNow of [duringMs, graceMs]) {
    assert.deepEqual(await probeAt(pausedEmpty, okNow, false), []);
    assert.deepEqual(await probeAt(pausedEmpty, okNow, true), []);
    assert.deepEqual(
      await probeAt({
        captured_at: "2026-12-26T08:58:00Z",
        source_at: "2026-12-26T08:58:00Z",
        expected_every_seconds: 300,
        paused: pause,
      }, okNow, true),
      [],
    );
  }

  // Outside the pause window (before start or past until + poll interval + 60 s), no readings fail shape
  // and stale retained readings fail monitoring.
  const deployShape = ["v2 fixture live answer failed (shape)", "v2 fixture live trips failed (shape)"];
  const freshShape = ["v2 fixture fresh live failed (shape)", "v2 fixture live trips failed (shape)"];
  for (const outside of [beforeMs, pastGraceMs]) {
    assert.deepEqual(await probeAt(pausedEmpty, outside, false), deployShape);
    assert.deepEqual(await probeAt(pausedEmpty, outside, true), freshShape);
  }
  assert.deepEqual(
    await probeAt({
      captured_at: "2026-12-26T08:58:00Z",
      source_at: "2026-12-26T08:58:00Z",
      expected_every_seconds: 300,
      paused: pause,
    }, pastGraceMs, true),
    ["v2 fixture fresh live failed (stale)", "v2 fixture live trips failed (stale)"],
  );

  // Read failures, malformed pause fields, and corrupt timestamps still fail inside the pause.
  for (const broken of [
    { ...pausedEmpty, read_failed: true },
    { ...pausedEmpty, paused: { from: "2026-12-26T02:00:00", until: "2026-12-26T04:00:00" } },
    { ...pausedEmpty, paused: { from: pause.until, until: pause.from } },
    { ...pausedEmpty, paused: "2026-12-26T04:00:00-07:00" },
    { ...pausedEmpty, captured_at: "unavailable" },
  ]) {
    assert.deepEqual(await probeAt(broken, duringMs, false), deployShape);
    assert.deepEqual(await probeAt(broken, duringMs, true), freshShape);
  }

  // Another network without paused still fails when it has no readings while translink is paused.
  const twoCities: ProbeFetch = async (url) => {
    const [, , id, endpoint] = new URL(url instanceof Request ? url.url : url).pathname.split("/");
    if (id === "cities") {
      return Response.json({
        default_provider: "stm",
        providers: [
          { id: "stm", inputs: { trip_updates: true } },
          { id: "translink", inputs: { trip_updates: true } },
        ],
      });
    }
    const status = id === "translink"
      ? { ...feed, ...pausedEmpty }
      : { ...feed, captured_at: null, source_at: null };
    return endpoint === "live"
      ? Response.json({ version: 2, city: id, feeds: { trip_updates: status } })
      : Response.json({ version: 2, city: id, feed: status, trip_updates: [] });
  };
  assert.deepEqual(
    await probeV2({ fetchFn: twoCities, dataOrigin: "https://data.example", now: () => duringMs }),
    ["v2 stm live answer failed (shape)", "v2 stm live trips failed (shape)"],
  );
});

test("scheduled monitoring still fails a city with one feed excused and another stale", async () => {
  const now = Date.parse(captured) + 120_000;
  const excused = {
    ...feed,
    family: "vehicle_positions",
    attempted_at: new Date(now - 10_000).toISOString(),
    attempt_failure: "source_unreachable",
  };
  const unattributedStale = { ...feed, family: "trip_updates" };
  const fetchFn: ProbeFetch = async (url) => {
    const key = new URL(url instanceof Request ? url.url : url).pathname;
    if (key === "/v2/cities") {
      return Response.json({
        default_provider: "fixture",
        providers: [
          {
            id: "fixture",
            inputs: { vehicle_positions: true, trip_updates: true },
          },
        ],
      });
    }
    if (key === "/v2/fixture/live") {
      return Response.json({
        version: 2,
        city: "fixture",
        feeds: { vehicle_positions: excused, trip_updates: unattributedStale },
      });
    }
    if (key === "/v2/fixture/live-trips") {
      return Response.json({
        version: 2,
        city: "fixture",
        feed: unattributedStale,
        trip_updates: [],
      });
    }
    assert.fail(`Unexpected public request ${key}`);
  };
  assert.deepEqual(
    await probeV2({ fetchFn, dataOrigin: "https://data.example", requireFresh: true, now: () => now }),
    ["v2 fixture fresh live failed (stale)", "v2 fixture live trips failed (stale)"],
  );
});

test("scheduled monitoring does not accept most cities blaming their source at once", async () => {
  const cities = ["a", "b", "c", "d", "e"];
  const now = Date.parse(captured) + 120_000;
  const blamed = { ...feed, attempted_at: new Date(now - 10_000).toISOString(), attempt_failure: "source_unreachable" };
  const fresh = { ...feed, captured_at: new Date(now - 10_000).toISOString() };
  const probe = (failing: number) => probeV2({
    dataOrigin: "https://data.example",
    requireFresh: true,
    now: () => now,
    wait: async () => {},
    fetchFn: async (url) => {
      const [, , id, answer] = new URL(url instanceof Request ? url.url : url).pathname.split("/");
      if (id === "cities") {
        return Response.json({
          default_provider: "a",
          providers: cities.map((city) => ({ id: city, inputs: { trip_updates: true } })),
        });
      }
      const status = cities.indexOf(id ?? "") < failing ? blamed : fresh;
      return answer === "live"
        ? Response.json({ version: 2, city: id, feeds: { trip_updates: status } })
        : Response.json({ version: 2, city: id, feed: status, trip_updates: [] });
    },
  });
  // Two of five sources failing is theirs; three of five points at this side.
  assert.deepEqual(await probe(2), []);
  assert.deepEqual(await probe(3), ["v2 live failed (sources failing in 3 of 5 cities)"]);
});

const markedStale = (headers: Record<string, string> = {}): ProbeFetch => {
  const fetchFn = fixture();
  return async (url, init) => {
    const response = await fetchFn(url, init);
    const target = new URL(url instanceof Request ? url.url : url);
    if (!target.pathname.startsWith("/v2/fixture/live")) return response;
    const body = await response.json() as Record<string, unknown>;
    return Response.json({ ...body, stale: true }, { headers });
  };
};

test("deploy verification permits explicit stale markers only for valid live answers", async () => {
  assert.deepEqual(await run(markedStale()), []);
  assert.deepEqual(await run(markedStale({ "x-transit-answer": "last-good" })), [
    "v2 fixture live answer failed (last-good)",
    "v2 fixture live trips failed (last-good)",
  ]);
});

test("scheduled monitoring rejects live answers explicitly marked stale", async () => {
  assert.deepEqual(await run(markedStale(), 30, true), [
    "v2 fixture fresh live failed (stale)",
    "v2 fixture live trips failed (stale)",
  ]);
});

test("unparseable feed timestamps fail deploy verification", async () => {
  const corrupted = { ...feed, captured_at: "unavailable" };
  const fetchFn = fixture("/v2/fixture/live-trips?stop=1", () =>
    Response.json({ version: 2, city: "fixture", feed: corrupted, trip_updates: [] }));
  assert.deepEqual(await run(fetchFn), ["v2 fixture live trips failed (shape)"]);
});

test("a legacy tile source, missing downloads and last-good Record answers fail independently", async () => {
  const cases: Array<[string, () => Response, string, string]> = [
    ["/v2/fixture/basemap/city.pmtiles", () => new Response("private detail", { status: 206 }), "clean PMTiles range", "source"],
    [`/v2/fixture/download?date=${day}`, () => Response.json({ city: "fixture", service_date: day, status: "missing", files: [] }), "dated downloads", "shape"],
    [`/v2/fixture/data-health?from=${day}&to=${day}`, () => Response.json({ city: "fixture", from: day, to: day, days: [{ service_date: day }] }, { headers: { "x-transit-answer": "last-good" } }), "Record answer", "last-good"],
  ];
  for (const [path, response, name, reason] of cases) {
    assert.deepEqual(await run(fixture(path, response)), [`v2 fixture ${name} failed (${reason})`]);
  }
});

test("web health requires the new worker and the deployed SHA when supplied", async () => {
  const commit = "a".repeat(40);
  const wrongCommit = "b".repeat(40);
  const health = { status: "ok", engine: "ok", proxy: "ok", branch: "main", service: "transit1-web", commit };
  assert.equal(
    await probeWebHealth({
      fetchFn: async (_url, init) => {
        const headers = new Headers(init?.headers);
        assert.equal(headers.get("cache-control"), "no-cache");
        assert.equal(headers.get("connection"), "close");
        return Response.json(health);
      },
      commit,
    }),
    null,
  );
  assert.equal(
    await probeWebHealth({ fetchFn: async () => Response.json({ ...health, service: "transit-web" }), commit }),
    "transit1-web health failed (shape)",
  );
  assert.equal(
    await probeWebHealth({ fetchFn: async () => Response.json({ ...health, commit: wrongCommit }), commit }),
    `transit1-web health failed (commit ${wrongCommit}, expected ${commit})`,
  );
  assert.equal(
    await probeWebHealth({ fetchFn: async () => Response.json({ ...health, commit: "not-a-sha" }), commit }),
    "transit1-web health failed (shape)",
  );
  assert.equal(
    await probeWebHealth({ fetchFn: async () => Response.json(health), commit: "not-a-sha" }),
    "transit1-web health failed (shape)",
  );
  // The staging Worker passes only when staging is what the check expects, and never as production.
  const staging = { ...health, service: "transit-web-staging" };
  assert.equal(await probeWebHealth({ fetchFn: async () => Response.json(staging), commit, service: "transit-web-staging" }), null);
  assert.equal(await probeWebHealth({ fetchFn: async () => Response.json(staging), commit }), "transit1-web health failed (shape)");
  assert.equal(
    await probeWebHealth({ fetchFn: async () => Response.json(health), commit, service: "transit-web-staging" }),
    "transit-web-staging health failed (shape)",
  );
});

test("web pages probe loads the default recorded-day city and first live first-day city while following redirects", async () => {
  // Pages take turns between the accepted names, so each one is probed.
  let served = 0;
  const html = () => new Response(`<!doctype html><html><head><title>${SITE_NAMES[served++ % SITE_NAMES.length]}</title></head><body></body></html>`, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  const catalog = {
    default_provider: "recorded_city",
    providers: [
      { id: "recorded_city", record_through: day, inputs: { vehicle_positions: true } },
      { id: "schedule_only", record_through: null, inputs: { static_schedule: true } },
      { id: "first_day_a", record_through: null, inputs: { trip_updates: true } },
      { id: "first_day_b", record_through: null, inputs: { vehicle_positions: true } },
    ],
  };

  const visited: string[] = [];
  const okFetch: ProbeFetch = async (url, init) => {
    const target = new URL(url instanceof Request ? url.url : url);
    if (target.origin === "https://data.example" && target.pathname === "/v2/cities") {
      assert.equal(init?.redirect, "manual");
      return Response.json(catalog);
    }
    assert.equal(target.origin, "https://web.example");
    assert.equal(init?.redirect, "follow");
    visited.push(target.pathname + target.search);
    return html();
  };
  assert.deepEqual(
    await probeWebPages({
      fetchFn: okFetch,
      dataOrigin: "https://data.example",
      webOrigin: "https://web.example",
      wait: async () => {},
    }),
    [],
  );
  assert.deepEqual(visited, ["/?provider=recorded_city", "/?provider=first_day_a"]);

  const cases: Array<[string, () => Response, string]> = [
    [
      "/?provider=first_day_a",
      () => new Response("secret stack url_hash_unavailable", { status: 500 }),
      "transit1-web first_day_a page failed (HTTP 500)",
    ],
    [
      "/?provider=recorded_city",
      () => new Response("secret upstream error", { status: 502 }),
      "transit1-web recorded_city page failed (HTTP 502)",
    ],
    [
      "/?provider=first_day_a",
      () => new Response("<html>missing marker</html>", { headers: { "content-type": "text/html" } }),
      "transit1-web first_day_a page failed (shape)",
    ],
    [
      "/?provider=first_day_a",
      () => Response.json({ secret: "not html" }),
      "transit1-web first_day_a page failed (shape)",
    ],
  ];
  for (const [failingPath, respond, expected] of cases) {
    const failures = await probeWebPages({
      dataOrigin: "https://data.example",
      webOrigin: "https://web.example",
      wait: async () => {},
      fetchFn: async (url, init) => {
        const target = new URL(url instanceof Request ? url.url : url);
        if (target.origin === "https://data.example") return Response.json(catalog);
        assert.equal(init?.redirect, "follow");
        return target.pathname + target.search === failingPath ? respond() : html();
      },
    });
    assert.deepEqual(failures, [expected]);
    assert.doesNotMatch(failures.join("\n"), /secret|url_hash_unavailable/);
  }

  // When every city has a recorded day, only the default city is fetched.
  const allRecordedVisited: string[] = [];
  assert.deepEqual(
    await probeWebPages({
      dataOrigin: "https://data.example",
      webOrigin: "https://web.example",
      wait: async () => {},
      fetchFn: async (url) => {
        const target = new URL(url instanceof Request ? url.url : url);
        if (target.origin === "https://data.example") {
          return Response.json({
            default_provider: "recorded_city",
            providers: [{ id: "recorded_city", record_through: day, inputs: { trip_updates: true } }],
          });
        }
        allRecordedVisited.push(target.pathname + target.search);
        return html();
      },
    }),
    [],
  );
  assert.deepEqual(allRecordedVisited, ["/?provider=recorded_city"]);
});

test("multi-endpoint live feeds match by family and reject any failed endpoint", async () => {
  const split = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, trip_updates_rail: feed },
    }));
  assert.deepEqual(await run(split), []);

  const brokenFresh = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, trip_updates_rail: { ...feed, read_failed: true } },
    }));
  assert.deepEqual(await run(brokenFresh, 30, true), ["v2 fixture fresh live failed (stale)"]);

  const corrupt = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, trip_updates_rail: { ...feed, captured_at: "unavailable" } },
    }));
  assert.deepEqual(await run(corrupt), ["v2 fixture live answer failed (shape)"]);

  const noMatch = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { alerts: { ...feed, family: "alerts" } },
    }));
  assert.deepEqual(await run(noMatch), ["v2 fixture live answer failed (shape)"]);

  const arrayFeeds = fixture("/v2/fixture/live", () =>
    Response.json({ version: 2, city: "fixture", feeds: [feed] }));
  assert.deepEqual(await run(arrayFeeds), ["v2 fixture live answer failed (shape)"]);

  const extraWithoutFamily = fixture("/v2/fixture/live", () =>
    Response.json({
      version: 2,
      city: "fixture",
      feeds: { trip_updates_bus: feed, metadata: { captured_at: "2026-11-26T12:00:00Z" } },
    }));
  assert.deepEqual(await run(extraWithoutFamily), []);
});

test("first-day cities without record_through skip Record and download checks for 48 hours only", async () => {
  const dayOne: ProbeFetch = async (url) => {
    const key = new URL(url instanceof Request ? url.url : url).pathname;
    if (key === "/v2/cities") {
      return Response.json({
        default_provider: "newcity",
        providers: [
          {
            id: "newcity",
            inputs: { static_schedule: true },
            record_from: "2026-11-26",
            record_through: null,
            download_licence: {},
          },
        ],
      });
    }
    assert.fail(`Unexpected request ${key}`);
  };
  assert.deepEqual(await run(dayOne), []);
  // After 48 hours from record_from, a missing record_through fails closed.
  assert.deepEqual(
    await probeV2({
      fetchFn: dayOne,
      dataOrigin: "https://data.example",
      now: () => Date.parse("2026-11-28T01:00:00Z"),
    }),
    ["v2 newcity dated downloads failed (shape)", "v2 newcity Record answer failed (shape)"],
  );
  // Future record_from (declared clean_days_from not yet reached) skips Record checks.
  assert.deepEqual(
    await probeV2({
      fetchFn: dayOne,
      dataOrigin: "https://data.example",
      now: () => Date.parse("2026-11-25T12:00:00Z"),
    }),
    [],
  );
  // Impossible calendar date (e.g. Feb 30) fails closed instead of rolling into March.
  const badCalendar: ProbeFetch = async () =>
    Response.json({
      default_provider: "newcity",
      providers: [
        {
          id: "newcity",
          inputs: { static_schedule: true },
          record_from: "2026-02-30",
          record_through: null,
          download_licence: {},
        },
      ],
    });
  assert.deepEqual(
    await probeV2({
      fetchFn: badCalendar,
      dataOrigin: "https://data.example",
      now: () => Date.parse("2026-03-02T12:00:00Z"),
    }),
    ["v2 newcity dated downloads failed (shape)", "v2 newcity Record answer failed (shape)"],
  );
});

test("probe reports safe failure reasons without leaking bodies, redirect targets or exceptions", async () => {
  const recordPath = `/v2/fixture/data-health?from=${day}&to=${day}`;
  const cases: Array<[string, () => Response, string]> = [
    [
      recordPath,
      () => new Response("secret body", { status: 500 }),
      "v2 fixture Record answer failed (HTTP 500)",
    ],
    [
      recordPath,
      () => new Response("unavailable", { status: 503 }),
      "v2 fixture Record answer failed (HTTP 503)",
    ],
    [
      recordPath,
      () => new Response(null, { status: 302, headers: { location: "https://private.invalid/redirect" } }),
      "v2 fixture Record answer failed (HTTP 302)",
    ],
    [
      recordPath,
      () => Response.json({ city: "fixture", from: day, to: day, stale: true, days: [{ service_date: day }] }),
      "v2 fixture Record answer failed (stale)",
    ],
    [
      recordPath,
      () => {
        throw new DOMException("secret timeout detail", "TimeoutError");
      },
      "v2 fixture Record answer failed (timeout)",
    ],
    [
      recordPath,
      () => {
        throw new TypeError("secret dns detail");
      },
      "v2 fixture Record answer failed (network)",
    ],
    [
      `/v2/fixture/download?date=${day}`,
      () => Response.json({ message: "busy" }, { status: 503, headers: { "retry-after": "1" } }),
      "v2 fixture dated downloads failed (busy)",
    ],
  ];

  for (const [path, response, expected] of cases) {
    const failures = await run(fixture(path, response));
    assert.deepEqual(failures, [expected]);
    assert.doesNotMatch(failures.join("\n"), /secret|private\.invalid/);
  }
});

test("Record check honours one Retry-After inside its 15 s budget and fails on a second busy or budget exhaustion", async () => {
  const recordPath = `/v2/fixture/data-health?from=${day}&to=${day}`;
  const okRecord = () =>
    Response.json({ city: "fixture", from: day, to: day, days: [{ service_date: day }] });
  const busyRecord = (retryAfter: string) =>
    Response.json({ message: "busy, try again" }, { status: 503, headers: { "retry-after": retryAfter } });

  // Single 503 Retry-After inside the 15 s budget waits once and passes.
  let attempts = 0;
  let clock = Date.parse(captured) + 30_000;
  const recordWait = (waits: number[]) => async (ms: number) => {
    waits.push(ms);
    clock += ms;
  };
  const firstWaits: number[] = [];
  const recovered = await probeV2({
    fetchFn: fixture(recordPath, () => (++attempts === 1 ? busyRecord("2") : okRecord())),
    dataOrigin: "https://data.example",
    now: () => clock,
    wait: recordWait(firstWaits),
  });
  assert.deepEqual(recovered, []);
  assert.equal(attempts, 2);
  assert.deepEqual(firstWaits, [2_000]);

  // A second 503 Retry-After fails immediately with (busy).
  attempts = 0;
  const secondWaits: number[] = [];
  const stillBusy = await probeV2({
    fetchFn: fixture(recordPath, () => {
      attempts++;
      return busyRecord("1");
    }),
    dataOrigin: "https://data.example",
    now: () => clock,
    wait: recordWait(secondWaits),
  });
  assert.deepEqual(stillBusy, ["v2 fixture Record answer failed (busy)"]);
  assert.equal(attempts, 2);
  assert.deepEqual(secondWaits, [1_000]);

  // Retry-After exceeding the remaining 15 s budget fails immediately without waiting.
  attempts = 0;
  const overBudgetWaits: number[] = [];
  const overBudget = await probeV2({
    fetchFn: fixture(recordPath, () => {
      attempts++;
      return busyRecord("15");
    }),
    dataOrigin: "https://data.example",
    now: () => clock,
    wait: recordWait(overBudgetWaits),
  });
  assert.deepEqual(overBudget, ["v2 fixture Record answer failed (busy)"]);
  assert.equal(attempts, 1);
  assert.deepEqual(overBudgetWaits, []);

  // A slow first attempt that leaves too little budget for Retry-After fails without waiting.
  attempts = 0;
  const exhaustedWaits: number[] = [];
  const exhaustedAfterFirst = await probeV2({
    fetchFn: fixture(recordPath, () => {
      attempts++;
      clock += 14_500;
      return busyRecord("1");
    }),
    dataOrigin: "https://data.example",
    now: () => clock,
    wait: recordWait(exhaustedWaits),
  });
  assert.deepEqual(exhaustedAfterFirst, ["v2 fixture Record answer failed (busy)"]);
  assert.equal(attempts, 1);
  assert.deepEqual(exhaustedWaits, []);
});

function manyCitiesCatalog(count = 39) {
  const ids = Array.from({ length: count }, (_, i) => `city-${String(i + 1).padStart(2, "0")}`);
  return {
    default_provider: ids[0],
    providers: ids.map((id) => ({
      id,
      inputs: { vehicle_positions: true, trip_updates: true },
      basemap_v2_url: `/v2/${id}/basemap/city.pmtiles`,
      record_through: day,
      download_licence: {},
    })),
  };
}

test("39-city probe and web smoke check every eligible city and stay at or below 85 admissions per 60s", async () => {
  let clock = Date.parse(captured) + 20_000;
  const startClock = clock;
  const wait = async (ms: number) => {
    clock += ms;
  };
  const catalog = manyCitiesCatalog(39);
  const admissions: number[] = [];
  const liveSeen = new Set<string>();
  const tripsSeen = new Set<string>();
  const basemapSeen = new Set<string>();
  const downloadsSeen = new Set<string>();
  const recordSeen = new Set<string>();
  let inFlightAdmitted = 0;
  let maxInFlightAdmitted = 0;
  let maxWindowAdmissions = 0;

  const admit = (count: number): Response | null => {
    const windowStart = clock - 60_000;
    while (admissions.length > 0 && (admissions[0] ?? 0) <= windowStart) {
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

  const fetchFn: ProbeFetch = async (url) => {
    const target = new URL(url instanceof Request ? url.url : url);
    if (target.origin === "https://web.example") {
      // A recorded Overview SSR page forwards x-transit-visitor-ip across up to 9 proxy reads.
      const denied = admit(9);
      if (denied) return denied;
      return new Response("<!doctype html><html><head><title>Transit</title></head><body></body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    const parts = target.pathname.split("/").filter(Boolean);
    if (target.pathname === "/v2/cities") {
      const denied = admit(1);
      return denied ?? Response.json(catalog);
    }
    const [, id, endpoint] = parts;
    assert.ok(id, `Expected city in ${target.pathname}`);
    if (endpoint === "basemap") {
      basemapSeen.add(id);
      return new Response("PMTiles", {
        status: 206,
        headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
      });
    }
    inFlightAdmitted += 1;
    maxInFlightAdmitted = Math.max(maxInFlightAdmitted, inFlightAdmitted);
    try {
      const denied = admit(1);
      if (denied) return denied;
      await Promise.resolve();
      const freshFeed = {
        ...feed,
        captured_at: new Date(clock - 10_000).toISOString(),
      };
      if (endpoint === "live") {
        liveSeen.add(id);
        return Response.json({
          version: 2,
          city: id,
          feeds: {
            vehicle_positions: { ...freshFeed, family: "vehicle_positions" },
            trip_updates: { ...freshFeed, family: "trip_updates" },
          },
        });
      }
      if (endpoint === "live-trips") {
        tripsSeen.add(id);
        return Response.json({ version: 2, city: id, feed: freshFeed, trip_updates: [] });
      }
      if (endpoint === "download") {
        downloadsSeen.add(id);
        return Response.json({ city: id, service_date: day, status: "complete", files: [{}] });
      }
      if (endpoint === "data-health") {
        recordSeen.add(id);
        return Response.json({ city: id, from: day, to: day, days: [{ service_date: day }] });
      }
      assert.fail(`Unexpected endpoint ${target.pathname}`);
    } finally {
      inFlightAdmitted -= 1;
    }
  };

  const pacer = createPacer({ now: () => clock, wait });
  const [v2Failures, pageFailures] = await Promise.all([
    probeV2({
      fetchFn,
      dataOrigin: "https://data.example",
      requireFresh: true,
      now: () => clock,
      wait,
      pacer,
    }),
    probeWebPages({
      fetchFn,
      dataOrigin: "https://data.example",
      webOrigin: "https://web.example",
      now: () => clock,
      wait,
      pacer,
    }),
  ]);

  assert.deepEqual(v2Failures, []);
  assert.deepEqual(pageFailures, []);
  assert.equal(liveSeen.size, 39);
  assert.equal(tripsSeen.size, 39);
  assert.equal(basemapSeen.size, 39);
  assert.equal(downloadsSeen.size, 39);
  assert.equal(recordSeen.size, 39);
  assert.ok(maxWindowAdmissions <= 85, `Expected <= 85 admissions per 60 s, got ${maxWindowAdmissions}`);
  assert.ok(maxInFlightAdmitted <= 20, `Expected bounded concurrency <= 20, got ${maxInFlightAdmitted}`);
  assert.ok(clock - startClock < 140_000, `Expected full smoke < 140 s, got ${clock - startClock} ms`);
});

test("scheduled probe rotation covers all 39 cities across 10 runs while keeping shape and warm-up checks intact", async () => {
  const catalog = manyCitiesCatalog(39);
  const allDownloads = new Set<string>();
  const allRecords = new Set<string>();

  // Irregular multi-hour spacing simulates dropped cron firings while run slots advance sequentially.
  for (let slot = 0; slot < 10; slot += 1) {
    let clock = Date.parse(captured) + slot * (5 * 3_600_000 + 7 * ROTATION_WINDOW_MS);
    const freshAt = () => new Date(clock - 10_000).toISOString();
    const runDownloads = new Set<string>();
    const runRecords = new Set<string>();
    const failures = await probeV2({
      dataOrigin: "https://data.example",
      requireFresh: true,
      historicalLimit: RECORD_ROTATION_COUNT,
      rotationSlot: 100 + slot,
      now: () => clock,
      wait: async (ms) => {
        clock += ms;
      },
      fetchFn: async (url) => {
        const target = new URL(url instanceof Request ? url.url : url);
        if (target.pathname === "/v2/cities") return Response.json(catalog);
        const [, , id, endpoint] = target.pathname.split("/");
        assert.ok(id);
        const freshFeed = { ...feed, captured_at: freshAt() };
        if (endpoint === "basemap") {
          return new Response("PMTiles", {
            status: 206,
            headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
          });
        }
        if (endpoint === "live") {
          return Response.json({
            version: 2,
            city: id,
            feeds: {
              vehicle_positions: { ...freshFeed, family: "vehicle_positions" },
              trip_updates: { ...freshFeed, family: "trip_updates" },
            },
          });
        }
        if (endpoint === "live-trips") {
          return Response.json({ version: 2, city: id, feed: freshFeed, trip_updates: [] });
        }
        if (endpoint === "download") {
          runDownloads.add(id);
          allDownloads.add(id);
          return Response.json({ city: id, service_date: day, status: "complete", files: [{}] });
        }
        if (endpoint === "data-health") {
          runRecords.add(id);
          allRecords.add(id);
          return Response.json({ city: id, from: day, to: day, days: [{ service_date: day }] });
        }
        assert.fail(`Unexpected endpoint ${target.pathname}`);
      },
    });
    assert.deepEqual(failures, []);
    assert.equal(runDownloads.size, RECORD_ROTATION_COUNT);
    assert.equal(runRecords.size, RECORD_ROTATION_COUNT);
    assert.ok(runDownloads.has("city-01"));
    assert.ok(runRecords.has("city-01"));
  }

  assert.equal(allDownloads.size, 39);
  assert.equal(allRecords.size, 39);

  // A malformed record_through on a non-rotated city still fails immediately, and a real Engine
  // warm-up busy on a selected city retries once without starving behind live pacing.
  let warmClock = Date.parse(captured);
  let warmAttempts = 0;
  const brokenCatalog = manyCitiesCatalog(39);
  const nonRotated = brokenCatalog.providers[29];
  assert.ok(nonRotated);
  nonRotated.record_through = "invalid-date";

  const failuresWithBrokenAndWarm = await probeV2({
    dataOrigin: "https://data.example",
    historicalLimit: RECORD_ROTATION_COUNT,
    rotationSlot: 0,
    now: () => warmClock,
    wait: async (ms) => {
      warmClock += ms;
    },
    fetchFn: async (url) => {
      const target = new URL(url instanceof Request ? url.url : url);
      if (target.pathname === "/v2/cities") return Response.json(brokenCatalog);
      const [, , id, endpoint] = target.pathname.split("/");
      assert.ok(id);
      if (endpoint === "basemap") {
        return new Response("PMTiles", {
          status: 206,
          headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
        });
      }
      if (endpoint === "live") {
        return Response.json({
          version: 2,
          city: id,
          feeds: {
            vehicle_positions: { ...feed, family: "vehicle_positions" },
            trip_updates: { ...feed, family: "trip_updates" },
          },
        });
      }
      if (endpoint === "live-trips") {
        return Response.json({ version: 2, city: id, feed, trip_updates: [] });
      }
      if (endpoint === "download") {
        return Response.json({ city: id, service_date: day, status: "complete", files: [{}] });
      }
      if (endpoint === "data-health" && id === "city-01" && ++warmAttempts === 1) {
        return Response.json(
          { message: "engine warming" },
          { status: 503, headers: { "retry-after": "3" } },
        );
      }
      return Response.json({ city: id, from: day, to: day, days: [{ service_date: day }] });
    },
  });

  assert.equal(warmAttempts, 2);
  assert.deepEqual(failuresWithBrokenAndWarm, [
    "v2 city-30 dated downloads failed (shape)",
    "v2 city-30 Record answer failed (shape)",
  ]);
});

test("cold promotion check with worst-case sitemap, recorded and first-day page costs stays under 100/60s at 45 and 61 cities", async () => {
  for (const [recordedCount, withFirstDay] of [
    [45, false],
    [45, true],
    [61, false],
    [61, true],
  ] as const) {
    let clock = Date.parse(captured) + 20_000;
    const wait = async (ms: number) => {
      // Match real timers: let microtasks released at the current timestamp start before advancing clock.
      await new Promise<void>((resolve) => setImmediate(resolve));
      clock += ms;
    };
    const base = manyCitiesCatalog(recordedCount);
    const catalog = {
      default_provider: base.default_provider,
      providers: withFirstDay
        ? [
            ...base.providers,
            {
              id: "first-day",
              inputs: { vehicle_positions: true, trip_updates: true },
              basemap_v2_url: "/v2/first-day/basemap/city.pmtiles",
              record_from: "2026-11-25",
              record_through: null,
              download_licence: {},
            },
          ]
        : base.providers,
    };
    const admissions: number[] = [];
    let maxWindowAdmissions = 0;

    const admit = (count: number): Response | null => {
      const windowStart = clock - 60_000;
      while (admissions.length > 0 && (admissions[0] ?? 0) < windowStart) {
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

    const fetchFn: ProbeFetch = async (url) => {
      const target = new URL(url instanceof Request ? url.url : url);
      if (target.origin === "https://web.example") {
        if (target.pathname === "/sitemap.xml") {
          // Production /sitemap.xml reads /v2/cities (1) only.
          const denied = admit(1);
          if (denied) return denied;
          return new Response(
            "<sitemapindex><sitemap><loc>https://web.example/sitemaps/city-01.xml</loc></sitemap></sitemapindex>",
            {
              status: 200,
              headers: { "content-type": "application/xml; charset=utf-8" },
            },
          );
        }
        if (target.pathname === "/sitemaps/city-01.xml") {
          // Cold city sitemap reads /v2/cities (1) + /schedule-index (1) = 2.
          const denied = admit(2);
          if (denied) return denied;
          return new Response("<urlset><loc>https://web.example/</loc></urlset>", {
            status: 200,
            headers: { "content-type": "application/xml; charset=utf-8" },
          });
        }
        const provider = target.searchParams.get("provider");
        // Worst-case cold Overview SSR costs:
        // - Recorded city with source_date_required: cities (1) + schedule-index (1) + data-health (1) + 6 Record = 9.
        // - First-day city (redirect: follow, record_from <= yesterday): hop 1 (2) + hop 2 (2 + 6 Record) = 10.
        const denied = admit(provider === "first-day" ? 10 : 9);
        if (denied) return denied;
        return new Response("<!doctype html><html><head><title>Transit</title></head><body></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (target.pathname === "/api/v1/kpis") {
        const denied = admit(1);
        return denied ?? Response.json({});
      }
      if (target.pathname === "/v2/cities") {
        const denied = admit(1);
        return denied ?? Response.json(catalog);
      }
      const [, , id, endpoint] = target.pathname.split("/");
      assert.ok(id, `Expected city in ${target.pathname}`);
      if (endpoint === "basemap") {
        return new Response("PMTiles", {
          status: 206,
          headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
        });
      }
      const denied = admit(1);
      if (denied) return denied;
      const freshFeed = {
        ...feed,
        captured_at: new Date(clock - 10_000).toISOString(),
      };
      if (endpoint === "live") {
        return Response.json({
          version: 2,
          city: id,
          feeds: {
            vehicle_positions: { ...freshFeed, family: "vehicle_positions" },
            trip_updates: { ...freshFeed, family: "trip_updates" },
          },
        });
      }
      if (endpoint === "live-trips") {
        return Response.json({ version: 2, city: id, feed: freshFeed, trip_updates: [] });
      }
      if (endpoint === "download") {
        return Response.json({ city: id, service_date: day, status: "complete", files: [{}] });
      }
      if (endpoint === "data-health") {
        return Response.json({ city: id, from: day, to: day, days: [{ service_date: day }] });
      }
      assert.fail(`Unexpected endpoint ${target.pathname}`);
    };

    const pacer = createPacer({ now: () => clock, wait });
    // Model the production indexing check ahead of smoke on the same IP:
    // /v2/cities (1), indexable /sitemap.xml (1), default Overview page (9), and one city sitemap (2).
    const gateCities = pacer.acquire(1);
    if (gateCities) await gateCities;
    const catalogRes = await fetchFn("https://data.example/v2/cities");
    assert.equal(catalogRes.status, 200);
    const [policySitemap, policyPage] = await Promise.all([
      (async () => {
        const gate = pacer.acquire(SITEMAP_INDEX_ADMISSION_COST);
        if (gate) await gate;
        return fetchFn("https://web.example/sitemap.xml");
      })(),
      (async () => {
        const gate = pacer.acquire(RECORDED_PAGE_ADMISSION_COST);
        if (gate) await gate;
        return fetchFn("https://web.example/?provider=city-01");
      })(),
    ]);
    assert.equal(policySitemap.status, 200);
    assert.equal(policyPage.status, 200);
    const gateCitySitemap = pacer.acquire(CITY_SITEMAP_ADMISSION_COST);
    if (gateCitySitemap) await gateCitySitemap;
    const policyCitySitemap = await fetchFn("https://web.example/sitemaps/city-01.xml");
    assert.equal(policyCitySitemap.status, 200);
    // Retired host /api/v1/kpis is answered by transit-data-proxy and bills 1 admission on a cold miss.
    const gateKpis = pacer.acquire(1);
    if (gateKpis) await gateKpis;
    const policyKpis = await fetchFn("https://data.example/api/v1/kpis");
    assert.equal(policyKpis.status, 200);

    const [v2Failures, pageFailures] = await Promise.all([
      probeV2({
        fetchFn,
        dataOrigin: "https://data.example",
        now: () => clock,
        wait,
        pacer,
      }),
      probeWebPages({
        fetchFn,
        dataOrigin: "https://data.example",
        webOrigin: "https://web.example",
        now: () => clock,
        wait,
        pacer,
      }),
    ]);

    const label = `${recordedCount} recorded + ${withFirstDay ? 1 : 0} first-day`;
    assert.deepEqual(v2Failures, [], label);
    assert.deepEqual(pageFailures, [], label);
    assert.ok(
      maxWindowAdmissions <= PACE_WINDOW_LIMIT,
      `${label}: expected <= ${PACE_WINDOW_LIMIT} admissions per 60 s, got ${maxWindowAdmissions}`,
    );
  }
});

test("createPacer waits until idle for costs above burst, charges full cost without clamping, and accepts large city counts", async () => {
  assert.equal(PACE_WINDOW_LIMIT, PACE_BURST + Math.floor(PACE_WINDOW_MS / PACE_INTERVAL_MS));
  assert.equal(RECORDED_PAGE_ADMISSION_COST, 9);
  assert.equal(FIRST_DAY_PAGE_ADMISSION_COST, 10);
  assert.equal(CITY_SITEMAP_ADMISSION_COST, 2);
  assert.equal(SITEMAP_INDEX_ADMISSION_COST, 1);

  let clock = 100_000;
  const wait = async (ms: number) => {
    clock += ms;
  };
  const pacer = createPacer({ now: () => clock, wait });

  // A 1-unit catalog read leaves nextSlot 1 interval ahead; a cost > burst waits until idle.
  assert.equal(pacer.acquire(1), undefined);
  await pacer.acquire(81);
  assert.equal(clock, 100_000 + PACE_INTERVAL_MS);

  // Full cost (81) was charged to nextSlot, so the next unit waits 81 - (burst - 1) intervals.
  await pacer.acquire(1);
  assert.equal(clock, 100_000 + PACE_INTERVAL_MS + (81 - (PACE_BURST - 1)) * PACE_INTERVAL_MS);

  // Valid costs above 80 or 100 never throw a RangeError in the pacer.
  await pacer.acquire(121);
  assert.equal(
    clock,
    100_000 + PACE_INTERVAL_MS + (81 + 1) * PACE_INTERVAL_MS,
  );

  for (const invalid of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => pacer.acquire(invalid), RangeError);
  }
});
