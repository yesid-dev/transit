import assert from "node:assert/strict";
import test from "node:test";
import { probeV2, probeWebHealth, probeWebPages } from "../scripts/probe-v2.mjs";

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

test("scheduled monitoring excuses a feed with no capture time only while its source is failing", async () => {
  const at = (seconds: number) => new Date(Date.parse(captured) + seconds * 1_000).toISOString();
  const shape = ["v2 fixture fresh live failed (shape)", "v2 fixture live trips failed (shape)"];
  const deployShape = ["v2 fixture live answer failed (shape)", "v2 fixture live trips failed (shape)"];
  const uncaptured = {
    captured_at: null,
    source_at: null,
    attempted_at: at(110),
    attempt_failure: "source_unreachable",
  };
  // After a restart during a long source outage, scheduled monitoring accepts the source gap.
  assert.deepEqual(await run(withFeed(uncaptured), 120, true), []);
  // Deploy verification (without requireFresh) keeps failing on a missing capture time.
  assert.deepEqual(await run(withFeed(uncaptured), 120, false), deployShape);
  // Without a valid recent source failure, or with a corrupt timestamp, it fails with shape.
  for (const changes of [
    { captured_at: null, source_at: null },
    { ...uncaptured, attempt_failure: "capture" },
    { ...uncaptured, read_failed: true },
    { ...uncaptured, attempted_at: at(-240) },
    { ...uncaptured, captured_at: "unavailable" },
  ]) {
    assert.deepEqual(await run(withFeed(changes), 120, true), shape);
  }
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
  const health = { status: "ok", engine: "ok", proxy: "ok", branch: "main", service: "transit1-web", commit };
  assert.equal(await probeWebHealth({ fetchFn: async () => Response.json(health), commit }), null);
  for (const change of [{ service: "transit-web" }, { commit: "b".repeat(40) }]) {
    assert.equal(await probeWebHealth({ fetchFn: async () => Response.json({ ...health, ...change }), commit }), "transit1-web health failed (shape)");
  }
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
  const html = () => new Response("<!doctype html><html><head><title>Transit</title></head><body></body></html>", {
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
