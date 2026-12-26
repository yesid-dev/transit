import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ROLLOUT_CONFIRMATIONS,
  report,
  smoke,
  verifyDeployedSha,
  verifyMainAddress,
  verifyPolicyAndSmoke,
  verifySitePolicy,
} from "./post-deploy-layout.mjs";

// A fake of both sites. `broken` names the site that misbehaves; a deploy must read only its own.
function sites({ broken = null, relay = {}, extraHtml = "", header = {}, sitemap = {}, citySitemap = {}, retired = {} } = {}) {
  const canonical = "https://transitstats.ca";
  const reads = [];
  const fetcher = async (url, options) => {
    const { origin, pathname, search } = new URL(url);
    reads.push(origin);
    assert.equal(options.headers["user-agent"], "Transit-site-probe");
    if (origin === "https://transit.yesid.dev") {
      assert.equal(options.redirect, "manual");
      if (pathname === "/api/v1/kpis") return Response.json({}, { status: retired.kpis ?? 200 });
      assert.equal(pathname + search, "/?provider=fixture&ref=policy");
      const {
        status = 302,
        location = `${canonical}/${search}`,
        cacheControl = "no-store",
      } = retired;
      return new Response(null, {
        status,
        headers: { ...(location && { location }), "cache-control": cacheControl },
      });
    }
    assert.equal(options.redirect, "error");
    if (pathname === "/v2/cities") {
      return Response.json({ default_provider: "fixture", providers: [{ id: "fixture" }] });
    }
    const indexable = origin === canonical;
    const site = indexable ? "production" : "staging";
    if (broken === site) return new Response("down", { status: 503 });
    if (pathname === "/") {
      assert.equal(options.method, undefined);
      assert.equal(search, "?provider=fixture");
      const robots = indexable ? "max-image-preview:large" : "noindex,nofollow";
      const html = `<html><head><link rel="canonical" href="${canonical}/${search}"><link rel="alternate" hreflang="fr" href="${canonical}/fr${search}"><meta name="robots" content="${robots}">${extraHtml}</head></html>`;
      const headers = { "content-type": "text/html" };
      const robotsTag = header[site] ?? (indexable ? null : "noindex, nofollow");
      if (robotsTag) headers["x-robots-tag"] = robotsTag;
      return new Response(html, { headers });
    }
    if (pathname === "/robots.txt") {
      return new Response("Allow: /\n" + (indexable ? `Sitemap: ${canonical}/sitemap.xml\n` : ""));
    }
    if (pathname === "/sitemap.xml") {
      const hasEntries = sitemap[site] ?? indexable;
      return new Response(
        hasEntries
          ? `<sitemapindex><sitemap><loc>${canonical}/sitemaps/fixture.xml</loc></sitemap></sitemapindex>`
          : "<sitemapindex/>",
      );
    }
    if (pathname === "/sitemaps/fixture.xml") {
      const hasEntries = citySitemap[site] ?? indexable;
      return new Response(hasEntries ? `<urlset><loc>${canonical}/</loc></urlset>` : "<urlset/>");
    }
    assert.equal(pathname, "/relay/e");
    assert.equal(options.method, "POST");
    assert.equal(options.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(options.body), {});
    return new Response(null, { status: relay[site] ?? (indexable ? 400 : 404) });
  };
  return { fetcher, reads };
}

test("each deploy checks only its own site's indexing and analytics policy", async () => {
  for (const [target, ...own] of [
    ["production", "https://transitstats.ca", "https://transit.yesid.dev", "https://data.yesid.dev"],
    ["staging", "https://transit1.yesid.dev", "https://data1.yesid.dev"],
  ]) {
    const { fetcher, reads } = sites();
    await verifySitePolicy(target, fetcher);
    assert.deepEqual([...new Set(reads)].sort(), own.sort(), target);
  }
  await assert.rejects(verifySitePolicy("production", sites({ relay: { production: 404 } }).fetcher), /transitstats\.ca to return 400/);
  await assert.rejects(verifySitePolicy("staging", sites({ relay: { staging: 400 } }).fetcher), /transit1\.yesid\.dev to return 404/);
  for (const src of ["https://static.cloudflareinsights.com/beacon.min.js", "/cdn-cgi/rum"]) {
    for (const target of ["production", "staging"])
      await assert.rejects(verifySitePolicy(target, sites({ extraHtml: `<script src="${src}"></script>` }).fetcher), /Cloudflare Web Analytics beacon/);
  }
  await assert.rejects(verifySitePolicy("staging", sites({ header: { staging: "index" } }).fetcher), /Unexpected Transit indexing header/);
  await assert.rejects(verifySitePolicy("production", sites({ header: { production: "noindex" } }).fetcher), /Unexpected Transit indexing header/);
  await assert.rejects(verifySitePolicy("staging", sites({ sitemap: { staging: true } }).fetcher), /Unexpected Transit robots or sitemap policy/);
  await assert.rejects(verifySitePolicy("staging", sites({ citySitemap: { staging: true } }).fetcher), /Unexpected Transit robots or sitemap policy/);
  await assert.rejects(verifySitePolicy("production", sites({ sitemap: { production: false } }).fetcher), /Unexpected Transit robots or sitemap policy/);
  await assert.rejects(verifySitePolicy("production", sites({ citySitemap: { production: false } }).fetcher), /Unexpected Transit robots or sitemap policy/);
  await assert.rejects(verifySitePolicy("preview", sites().fetcher), /Invalid deployment target/);
});

test("the policy check reads each answer before it waits for another", async () => {
  const turns = async (count) => {
    while (count-- > 0) await new Promise(setImmediate);
  };
  for (const order of [
    ["/robots.txt", "/", "/sitemap.xml"],
    ["/robots.txt", "/sitemap.xml", "/"],
  ]) {
    const { fetcher } = sites();
    await verifySitePolicy("production", async (url, options) => {
      const response = await fetcher(url, options);
      const { origin, pathname } = new URL(url);
      if (origin !== "https://transitstats.ca" || !order.includes(pathname)) return response;
      await turns(2 * order.indexOf(pathname) + 1);
      // A request's time limit also covers its body, so only a read in this turn is in time.
      let expired = false;
      setImmediate(() => (expired = true));
      const read = response.text.bind(response);
      response.text = async () => {
        if (expired) throw new DOMException(`${pathname} was read too late`, "TimeoutError");
        return read();
      };
      return response;
    });
  }
});

test("a promotion checks that the old address sends the same page to the main one and keeps its data route", async () => {
  const check = (retired) => verifySitePolicy("production", sites({ retired }).fetcher);
  await check({});
  await check({ status: 301 });
  for (const [retired, message] of [
    [{ status: 200, location: null }, /to redirect to the same page on https:\/\/transitstats\.ca, got 200 without a location/],
    [{ status: 307 }, /got 307/],
    [{ location: "https://transitstats.ca/" }, /got 302 https:\/\/transitstats\.ca\/$/],
    [{ location: "https://transitstats.ca/?provider=fixture" }, /to redirect to the same page/],
    [{ location: "https://evil.example/?provider=fixture&ref=policy" }, /to redirect to the same page/],
    [{ location: "/?provider=fixture&ref=policy" }, /to redirect to the same page/],
    [{ cacheControl: "public, max-age=3600" }, /to be no-store/],
    [{ kpis: 503 }, /\/api\/v1\/kpis to return 200, got 503/],
    [{ kpis: 302 }, /\/api\/v1\/kpis to return 200, got 302/],
  ])
    await assert.rejects(check(retired), message);
  // Staging has no old address, so nothing there can fail it.
  await verifySitePolicy("staging", sites({ retired: { status: 200, kpis: 503 } }).fetcher);
});

/** The main address as an ordinary visitor meets it: one answer for each path, in turn for each read. */
function visitor(answers) {
  const reads = [];
  const fetcher = async (url, options) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, "https://transitstats.ca");
    assert.equal(options.redirect, "manual");
    assert.match(options.headers["user-agent"], /^Mozilla\/5\.0 /);
    assert.doesNotMatch(options.headers["user-agent"], /Transit-site-probe/);
    reads.push(pathname);
    const queue = answers[pathname];
    const [status, location] = queue.length > 1 ? queue.shift() : queue[0];
    if (!status) throw new TypeError("fetch failed");
    return new Response(null, { status, headers: location ? { location } : {} });
  };
  return { fetcher, reads, sleep: async () => {} };
}

test("a web promotion goes ahead only when the main address keeps its own visitors", async () => {
  const ok = [[200]];
  for (const home of [
    [200],
    [307, "/?provider=stm"],
    [308, "https://transitstats.ca/?provider=stm"],
    // The check that meets visitors from outside Canada, and errors, are not a loop.
    [403],
    [503],
    [523],
  ]) {
    const { fetcher, reads, sleep } = visitor({ "/": [home], "/fr": ok });
    await verifyMainAddress(fetcher, { sleep });
    assert.deepEqual(reads, ["/", "/fr"]);
  }
  const old = "https://transit.yesid.dev/?ref=radio&provider=octranspo";
  const loop = /transitstats\.ca still forwards to the old address .*: turn its redirect rules off first\. Nothing was deployed$/;
  for (const status of [301, 302, 307])
    await assert.rejects(verifyMainAddress(visitor({ "/": [[status, old]], "/fr": ok }).fetcher), loop);
  // French has a rule of its own, which can stay on when the other is off.
  await assert.rejects(
    verifyMainAddress(visitor({ "/": ok, "/fr": [[302, "https://transit.yesid.dev/fr?ref=radio"]] }).fetcher),
    loop,
  );
  await assert.rejects(
    verifyMainAddress(visitor({ "/": [[302, "https://www.transitstats.ca/"]], "/fr": ok }).fetcher),
    /sends visitors to www\.transitstats\.ca; nothing was deployed/,
  );
});

test("the main address check retries a network failure once, then stops the promotion", async () => {
  const sleeps = [];
  const sleep = async (ms) => void sleeps.push(ms);
  const once = visitor({ "/": [[null], [200]], "/fr": [[200]] });
  await verifyMainAddress(once.fetcher, { sleep });
  assert.deepEqual(once.reads, ["/", "/", "/fr"]);
  assert.deepEqual(sleeps, [5_000]);
  const down = visitor({ "/": [[null]] });
  await assert.rejects(verifyMainAddress(down.fetcher, { sleep }), /Cannot read https:\/\/transitstats\.ca\/ as a visitor; nothing was deployed/);
  assert.deepEqual(down.reads, ["/", "/"]);
});

test("a broken production never blocks a staging fix, and a broken staging never fails a promotion", async () => {
  await verifySitePolicy("staging", sites({ broken: "production" }).fetcher);
  await verifySitePolicy("production", sites({ broken: "staging" }).fetcher);
  await assert.rejects(verifySitePolicy("staging", sites({ broken: "staging" }).fetcher), /Cannot read Transit HTML/);
  await assert.rejects(verifySitePolicy("production", sites({ broken: "production" }).fetcher), /Cannot read Transit HTML/);
});

test("layout replay verifies that production reports the intended source SHA", async () => {
  const sha = "a".repeat(40);
  const fetcher = async () => ({
    status: 200,
    json: async () => ({ service: "transit1-web", commit: sha }),
  });
  await verifyDeployedSha(sha, fetcher, fakeClock());
  await assert.rejects(
    verifyDeployedSha("b".repeat(40), fetcher, fakeClock({ deadlineMs: 5_000 })),
    /does not report/,
  );
});

function fakeClock(overrides = {}) {
  let time = 0;
  const sleeps = [];
  const logs = [];
  return {
    deadlineMs: 20_000,
    intervalMs: 3_000,
    sleeps, logs,
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    log: (line) => logs.push(line),
    ...overrides,
  };
}

const health = (commit, service = "transit1-web") => ({
  status: 200,
  json: async () => ({ service, commit }),
});

test("waits until production reports the deployed commit consistently", async () => {
  assert.equal(ROLLOUT_CONFIRMATIONS, 5);
  const sha = "a".repeat(40);
  const clock = fakeClock();
  let reads = 0;
  await verifyDeployedSha(sha, async () => health(++reads < 3 ? "b".repeat(40) : sha), clock);
  assert.equal(reads, 2 + ROLLOUT_CONFIRMATIONS);
  assert.deepEqual(clock.sleeps, Array(1 + ROLLOUT_CONFIRMATIONS).fill(3_000));
  assert.match(clock.logs.at(-1), /18s/);
});

test("a newly attached domain gets a longer window to report the deploy", async () => {
  const sha = "a".repeat(40);
  for (const waitForDomain of [false, true]) {
    const { deadlineMs, ...clock } = fakeClock();
    let reads = 0;
    const verifies = verifyDeployedSha(sha, async () => {
      reads++;
      return clock.now() >= 120_000 ? health(sha) : new Response(null, { status: 502 });
    }, { ...clock, waitForDomain });
    if (waitForDomain) {
      await verifies;
      assert.equal(clock.now(), 120_000 + (ROLLOUT_CONFIRMATIONS - 1) * 3_000);
    } else {
      await assert.rejects(verifies, /waited 90s/);
    }
    assert.equal(reads, clock.sleeps.length + 1);
  }
});

test("a read that fails is not the end", async () => {
  const sha = "a".repeat(40);
  const clock = fakeClock();
  let reads = 0;
  await verifyDeployedSha(sha, async () => {
    if (++reads === 1) throw new Error("unavailable");
    return health(sha);
  }, clock);
  assert.equal(reads, 1 + ROLLOUT_CONFIRMATIONS);
  assert.deepEqual(clock.sleeps, Array(ROLLOUT_CONFIRMATIONS).fill(3_000));
  assert.match(clock.logs[0], /nothing/);
});

test("fails when the deadline passes", async () => {
  const sha = "a".repeat(40);
  const previous = "b".repeat(40);
  const clock = fakeClock({ deadlineMs: 5_000 });
  const readTimes = [];
  await assert.rejects(verifyDeployedSha(sha, async () => {
    readTimes.push(clock.now());
    return health(previous);
  }, clock), (error) => {
    assert.match(error.message, /^transit1-web does not report the deployed source SHA/);
    assert.ok(error.message.includes(sha));
    assert.ok(error.message.includes(previous));
    assert.match(error.message, /0\/5 consecutive reads/);
    assert.match(error.message, /6s/);
    return true;
  });
  await Promise.resolve();
  assert.deepEqual(readTimes, [0, 3_000, 6_000]);
  assert.deepEqual(clock.sleeps, [3_000, 3_000]);
});

const fullHealth = (commit, service = "transit1-web") =>
  Response.json({
    status: "ok",
    engine: "ok",
    proxy: "ok",
    service,
    commit,
    branch: "main",
  });

function deployMock({ target, nextCommit }) {
  const indexable = target === "production";
  const webOrigin = indexable ? "https://transitstats.ca" : "https://transit1.yesid.dev";
  const dataOrigin = indexable ? "https://data.yesid.dev" : "https://data1.yesid.dev";
  const service = indexable ? "transit1-web" : "transit-web-staging";
  return async (url, init = {}) => {
    const { origin, pathname, search } = new URL(url instanceof Request ? url.url : url);
    if (indexable && origin === "https://transit.yesid.dev") {
      if (pathname === "/api/v1/kpis") return Response.json({});
      return new Response(null, {
        status: 302,
        headers: { location: `${webOrigin}${pathname}${search}`, "cache-control": "no-store" },
      });
    }
    if (origin === webOrigin) {
      if (pathname === "/health") {
        const headers = new Headers(init.headers);
        assert.equal(headers.get("cache-control"), "no-cache");
        assert.equal(headers.get("connection"), "close");
        return fullHealth(nextCommit(), service);
      }
      if (pathname === "/robots.txt") {
        return new Response(
          "Allow: /\n" + (indexable ? "Sitemap: https://transitstats.ca/sitemap.xml\n" : ""),
        );
      }
      if (pathname === "/sitemap.xml") {
        return new Response(
          indexable
            ? "<sitemapindex><sitemap><loc>https://transitstats.ca/sitemaps/fixture.xml</loc></sitemap></sitemapindex>"
            : "<sitemapindex/>",
        );
      }
      if (pathname === "/sitemaps/fixture.xml") {
        return new Response(
          indexable ? "<urlset><loc>https://transitstats.ca/</loc></urlset>" : "<urlset/>",
        );
      }
      if (pathname === "/relay/e") {
        assert.equal(init.method, "POST");
        return new Response(null, { status: indexable ? 400 : 404 });
      }
      const robots = indexable ? "max-image-preview:large" : "noindex,nofollow";
      const headers = { "content-type": "text/html; charset=utf-8" };
      if (!indexable) headers["x-robots-tag"] = "noindex, nofollow";
      const html = `<!doctype html><html><head><title>transitstats.ca</title><link rel="canonical" href="https://transitstats.ca/${search}"><link rel="alternate" hreflang="fr" href="https://transitstats.ca/fr${search}"><meta name="robots" content="${robots}"></head><body></body></html>`;
      return new Response(html, { headers });
    }
    assert.equal(origin, dataOrigin);
    if (pathname === "/v2/cities") {
      return Response.json({
        default_provider: "fixture",
        providers: [
          {
            id: "fixture",
            inputs: { static_schedule: true },
            record_through: null,
          },
        ],
      });
    }
    throw new Error(`Unexpected request to ${url}`);
  };
}

test("requires consecutive matching reads across fresh connections before staging or production smoke runs", async () => {
  const oldSha = "4".repeat(40);
  const newSha = "0".repeat(40);
  for (const target of ["staging", "production"]) {
    const sequence = [
      oldSha,
      newSha,
      oldSha,
      newSha,
      newSha,
      oldSha,
      newSha,
      newSha,
      newSha,
      newSha,
      newSha,
    ];
    let healthReads = 0;
    const fetcher = deployMock({
      target,
      nextCommit: () => sequence[healthReads++] ?? newSha,
    });
    const clock = fakeClock({ deadlineMs: 90_000 });
    await verifyDeployedSha(newSha, fetcher, { ...clock, target });
    assert.equal(healthReads, sequence.length);
    assert.deepEqual(clock.sleeps, Array(sequence.length - 1).fill(3_000));
    await verifySitePolicy(target, fetcher);
    await smoke(target, newSha, fetcher, { now: () => 0, wait: async () => {} });
    assert.equal(healthReads, sequence.length + 1);

    await assert.rejects(
      smoke(target, newSha, deployMock({ target, nextCommit: () => oldSha }), {
        now: () => 0,
        wait: async () => {},
      }),
      new RegExp(`health failed \\(commit ${oldSha}, expected ${newSha}\\)`),
    );
  }
});

test("fails with a clear message naming expected and observed commits when a rollout never converges", async () => {
  const oldSha = "4".repeat(40);
  const newSha = "0".repeat(40);
  const flapping = [oldSha, newSha, oldSha, newSha, newSha];
  let index = 0;
  const clock = fakeClock({ deadlineMs: 12_000 });
  await assert.rejects(
    verifyDeployedSha(
      newSha,
      async () => health(flapping[index++] ?? oldSha, "transit-web-staging"),
      { ...clock, target: "staging" },
    ),
    (error) => {
      assert.match(error.message, /^transit-web-staging does not report the deployed source SHA/);
      assert.ok(error.message.includes(`expected ${newSha}`));
      assert.match(error.message, /2\/5 consecutive reads/);
      assert.ok(error.message.includes(oldSha));
      assert.ok(error.message.includes(`saw ${oldSha}, ${newSha}`));
      assert.match(error.message, /waited 12s/);
      return true;
    },
  );
  assert.equal(index, 5);
});

test("an invalid commit fails at once", async () => {
  for (const sha of [undefined, "a".repeat(39), "A".repeat(40), "g".repeat(40)]) {
    const clock = fakeClock();
    let reads = 0;
    await assert.rejects(verifyDeployedSha(sha, async () => { reads++; }, clock),
      /^Error: transit1-web does not report the deployed source SHA$/);
    assert.equal(reads, 0);
    assert.deepEqual(clock.sleeps, []);
  }
});

test("a seeded failure opens the shared alert and records the rollback command; recovery resolves it", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-post-layout-"));
  try {
    const env = {
      GH_REPO: "yesid-dev/transit",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      DEPLOY_RESULT: "success",
      ROLLBACK_VERSION: "12345678-1234-1234-1234-123456789abc",
      LAYOUT_RESULT: "failure",
      GITHUB_STEP_SUMMARY: join(directory, "summary"),
    };
    const calls = [];
    const execute = (command, args) => {
      calls.push([command, args]);
      return "";
    };
    assert.throws(() => report(env, execute), /alert published/);
    assert.equal(calls[0][0], "bash");
    assert.deepEqual(calls[0][1].slice(1, 3), ["fire", "layout-123-1"]);
    assert.ok(calls[0][1].at(-1).includes(env.GITHUB_SHA));
    assert.match(
      readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"),
      /gh workflow run rollback.yml -R yesid-dev\/transit --ref main/,
    );
    report({ ...env, LAYOUT_RESULT: "success" }, execute);
    assert.deepEqual(calls[1][1].slice(1, 3), ["resolve", "layout-123-1"]);
    assert.throws(
      () =>
        report(env, (command, args) => {
          if (command === "bash")
            return "alert-issue: issue #42 already open for alert:layout-123-1; leaving as-is.";
          assert.deepEqual(args.slice(0, 3), ["issue", "comment", "42"]);
          return "";
        }),
      /alert published/,
    );
    assert.throws(
      () =>
        report(env, () => {
          throw new Error("alert transport failed");
        }),
      /alert transport failed/,
    );
    assert.throws(
      () => report({ ...env, ROLLBACK_VERSION: "" }, execute),
      /alert published$/,
    );
    assert.match(calls.at(-1)[1].at(-1), /No pre-deployment Worker version was captured/);
    assert.doesNotMatch(calls.at(-1)[1].at(-1), /gh workflow run rollback/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("staging identity is read from staging and never accepts the production Worker", async () => {
  const sha = "a".repeat(40);
  const answer = (service) => async (url) => {
    assert.equal(url, "https://transit1.yesid.dev/health");
    return { status: 200, json: async () => ({ service, commit: sha }) };
  };
  await verifyDeployedSha(sha, answer("transit-web-staging"), {
    ...fakeClock(),
    target: "staging",
  });
  await assert.rejects(
    verifyDeployedSha(sha, answer("transit1-web"), {
      ...fakeClock({ deadlineMs: 5_000 }),
      target: "staging",
    }),
    /^Error: transit-web-staging does not report/,
  );
  await assert.rejects(verifyDeployedSha(sha, answer("transit1-web"), { target: "preview" }), /Invalid deployment target/);
});

test("a failed staging deployment alerts without a production rollback and names the promoted commit", () => {
  const directory = mkdtempSync(join(tmpdir(), "transit-staging-alert-"));
  try {
    const env = {
      GH_REPO: "yesid-dev/transit",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      DEPLOY_RESULT: "failure",
      LAYOUT_RESULT: "not-run",
      ROLLBACK_VERSION: "12345678-1234-1234-1234-123456789abc",
      GITHUB_STEP_SUMMARY: join(directory, "summary"),
    };
    const calls = [];
    const execute = (_command, args) => {
      calls.push(args);
      return "";
    };
    assert.throws(() => report({ ...env, TRANSIT_DEPLOY_TARGET: "staging" }, execute), /alert published$/);
    assert.match(calls[0][3], /^Staging deployment verification failed for a{12}$/);
    assert.match(calls[0][4], /transitstats\.ca did not change/);
    assert.doesNotMatch(calls[0][4], /rollback\.yml/);
    const promoted = "c".repeat(40);
    assert.throws(() => report({ ...env, TRANSIT_SOURCE_SHA: promoted }, execute), /rollback command recorded/);
    assert.match(calls[1][3], /^Deployment verification failed for c{12}$/);
    assert.match(calls[1][4], /gh workflow run rollback\.yml/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("staging policy check followed by 39-city smoke covers all eligible cities and stays <= 85 smoke admissions per 60s", async () => {
  const sha = "a".repeat(40);
  let clock = Date.parse("2026-12-07T14:00:00Z");
  const startClock = clock;
  const admissions = [];
  const smokeAdmissions = [];
  let inSmoke = false;
  let maxSmokeWindow = 0;
  let maxTotalWindow = 0;
  const liveSeen = new Set();
  const tripsSeen = new Set();
  const basemapSeen = new Set();
  const downloadsSeen = new Set();
  const recordSeen = new Set();
  const providers = Array.from({ length: 39 }, (_, i) => {
    const id = `city-${String(i + 1).padStart(2, "0")}`;
    return {
      id,
      inputs: { vehicle_positions: true, trip_updates: true },
      basemap_v2_url: `/v2/${id}/basemap/city.pmtiles`,
      record_through: "2026-12-06",
      download_licence: {},
    };
  });
  const admit = (count) => {
    while (admissions.length > 0 && admissions[0] <= clock - 60_000) admissions.shift();
    while (smokeAdmissions.length > 0 && smokeAdmissions[0] <= clock - 60_000) smokeAdmissions.shift();
    for (let i = 0; i < count; i += 1) {
      if (admissions.length >= 100) {
        return Response.json(
          { message: "question limit exceeded" },
          { status: 503, headers: { "retry-after": "60" } },
        );
      }
      admissions.push(clock);
      maxTotalWindow = Math.max(maxTotalWindow, admissions.length);
      if (inSmoke) {
        smokeAdmissions.push(clock);
        maxSmokeWindow = Math.max(maxSmokeWindow, smokeAdmissions.length);
      }
    }
    return null;
  };
  const fetcher = async (url, options = {}) => {
    const { origin, pathname, search } = new URL(url instanceof Request ? url.url : url);
    if (origin === "https://transit1.yesid.dev") {
      if (pathname === "/health") {
        return Response.json({
          status: "ok",
          engine: "ok",
          proxy: "ok",
          service: "transit-web-staging",
          commit: sha,
          branch: "main",
        });
      }
      if (pathname === "/robots.txt") return new Response("Allow: /\n");
      if (pathname === "/sitemap.xml") return new Response("<sitemapindex/>");
      if (pathname === "/sitemaps/city-01.xml") return new Response("<urlset/>");
      if (pathname === "/relay/e") {
        assert.equal(options.method, "POST");
        return new Response(null, { status: 404 });
      }
      const denied = admit(9);
      if (denied) return denied;
      const html = `<!doctype html><html><head><title>transitstats.ca</title><link rel="canonical" href="https://transitstats.ca/${search}"><link rel="alternate" hreflang="fr" href="https://transitstats.ca/fr${search}"><meta name="robots" content="noindex,nofollow"></head><body></body></html>`;
      return new Response(html, {
        headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex, nofollow" },
      });
    }
    assert.equal(origin, "https://data1.yesid.dev");
    if (pathname === "/v2/cities") {
      const denied = admit(1);
      return denied ?? Response.json({ default_provider: "city-01", providers });
    }
    const [, , id, endpoint] = pathname.split("/");
    if (endpoint === "basemap") {
      basemapSeen.add(id);
      return new Response("PMTiles", {
        status: 206,
        headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
      });
    }
    const denied = admit(1);
    if (denied) return denied;
    const baseFeed = {
      captured_at: "2026-12-07T13:59:50Z",
      fresh_for_seconds: 90,
      source_lag_seconds: 0,
      read_failed: false,
    };
    if (endpoint === "live") {
      liveSeen.add(id);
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
      tripsSeen.add(id);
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
  };

  await verifySitePolicy("staging", fetcher);
  inSmoke = true;
  await smoke("staging", sha, fetcher, {
    now: () => clock,
    wait: async (ms) => {
      clock += ms;
    },
  });

  assert.equal(liveSeen.size, 39);
  assert.equal(tripsSeen.size, 39);
  assert.equal(basemapSeen.size, 39);
  assert.equal(downloadsSeen.size, 39);
  assert.equal(recordSeen.size, 39);
  assert.ok(maxSmokeWindow <= 85, `Expected smoke <= 85 admissions per 60 s, got ${maxSmokeWindow}`);
  assert.ok(maxTotalWindow < 100, `Expected policy + smoke < 100 admissions per 60 s, got ${maxTotalWindow}`);
  assert.ok(clock - startClock < 140_000, `Expected full smoke < 140 s, got ${clock - startClock} ms`);
});

test("production and staging policy-smoke checks share one pacer and keep worst-case sitemap and pages <= 80/60s at 45 and 61 cities", async () => {
  const sha = "a".repeat(40);
  for (const [target, recordedCount, withFirstDay] of [
    ["production", 45, true],
    ["staging", 45, true],
    ["production", 61, false],
    ["production", 61, true],
  ]) {
    const indexable = target === "production";
    const webOrigin = indexable ? "https://transitstats.ca" : "https://transit1.yesid.dev";
    const dataOrigin = indexable ? "https://data.yesid.dev" : "https://data1.yesid.dev";
    const service = indexable ? "transit1-web" : "transit-web-staging";
    let clock = Date.parse("2026-12-07T14:00:00Z");
    const startClock = clock;
    const admissions = [];
    let maxWindow = 0;
    let retiredRedirectChecked = false;
    let retiredKpisChecked = false;
    const liveSeen = new Set();
    const tripsSeen = new Set();
    const basemapSeen = new Set();
    const downloadsSeen = new Set();
    const recordSeen = new Set();
    const providers = [
      ...Array.from({ length: recordedCount }, (_, i) => {
        const id = `city-${String(i + 1).padStart(2, "0")}`;
        return {
          id,
          inputs: { vehicle_positions: true, trip_updates: true },
          basemap_v2_url: `/v2/${id}/basemap/city.pmtiles`,
          record_through: "2026-12-06",
          download_licence: {},
        };
      }),
      ...(withFirstDay
        ? [
            {
              id: "first-day",
              inputs: { vehicle_positions: true, trip_updates: true },
              basemap_v2_url: "/v2/first-day/basemap/city.pmtiles",
              record_from: "2026-12-06",
              record_through: null,
              download_licence: {},
            },
          ]
        : []),
    ];
    const admit = (count) => {
      while (admissions.length > 0 && admissions[0] < clock - 60_000) admissions.shift();
      for (let i = 0; i < count; i += 1) {
        if (admissions.length >= 100) {
          return Response.json(
            { message: "question limit exceeded" },
            { status: 503, headers: { "retry-after": "60" } },
          );
        }
        admissions.push(clock);
        maxWindow = Math.max(maxWindow, admissions.length);
      }
      return null;
    };
    const fetcher = async (url, options = {}) => {
      const { origin, pathname, search, searchParams } = new URL(url instanceof Request ? url.url : url);
      if (indexable && origin === "https://transit.yesid.dev") {
        assert.equal(options.redirect, "manual");
        if (pathname === "/api/v1/kpis") {
          retiredKpisChecked = true;
          const denied = admit(1);
          return denied ?? Response.json({});
        }
        assert.equal(pathname + search, "/?provider=city-01&ref=policy");
        retiredRedirectChecked = true;
        return new Response(null, {
          status: 302,
          headers: { location: `${webOrigin}${pathname}${search}`, "cache-control": "no-store" },
        });
      }
      if (origin === webOrigin) {
        if (pathname === "/health") {
          return Response.json({
            status: "ok",
            engine: "ok",
            proxy: "ok",
            service,
            commit: sha,
            branch: "main",
          });
        }
        if (pathname === "/robots.txt") {
          return new Response(
            "Allow: /\n" + (indexable ? "Sitemap: https://transitstats.ca/sitemap.xml\n" : ""),
          );
        }
        if (pathname === "/sitemap.xml") {
          if (indexable) {
            const denied = admit(1);
            if (denied) return denied;
          }
          const entries = providers
            .map(({ id }) => `<sitemap><loc>https://transitstats.ca/sitemaps/${id}.xml</loc></sitemap>`)
            .join("");
          return new Response(indexable ? `<sitemapindex>${entries}</sitemapindex>` : "<sitemapindex/>");
        }
        if (pathname === "/sitemaps/city-01.xml") {
          if (indexable) {
            const denied = admit(2);
            if (denied) return denied;
          }
          return new Response(
            indexable ? "<urlset><loc>https://transitstats.ca/</loc></urlset>" : "<urlset/>",
          );
        }
        if (pathname === "/relay/e") {
          assert.equal(options.method, "POST");
          return new Response(null, { status: indexable ? 400 : 404 });
        }
        const denied = admit(searchParams.get("provider") === "first-day" ? 10 : 9);
        if (denied) return denied;
        const robots = indexable ? "max-image-preview:large" : "noindex,nofollow";
        const headers = { "content-type": "text/html; charset=utf-8" };
        if (!indexable) headers["x-robots-tag"] = "noindex, nofollow";
        const html = `<!doctype html><html><head><title>transitstats.ca</title><link rel="canonical" href="https://transitstats.ca/${search}"><link rel="alternate" hreflang="fr" href="https://transitstats.ca/fr${search}"><meta name="robots" content="${robots}"></head><body></body></html>`;
        return new Response(html, { headers });
      }
      assert.equal(origin, dataOrigin);
      if (pathname === "/v2/cities") {
        const denied = admit(1);
        return denied ?? Response.json({ default_provider: "city-01", providers });
      }
      const [, , id, endpoint] = pathname.split("/");
      if (endpoint === "basemap") {
        basemapSeen.add(id);
        return new Response("PMTiles", {
          status: 206,
          headers: { "content-range": "bytes 0-6/1234", "x-transit-source": "clean" },
        });
      }
      const denied = admit(1);
      if (denied) return denied;
      const baseFeed = {
        captured_at: "2026-12-07T13:59:50Z",
        fresh_for_seconds: 90,
        source_lag_seconds: 0,
        read_failed: false,
      };
      if (endpoint === "live") {
        liveSeen.add(id);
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
        tripsSeen.add(id);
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
    };

    await verifyPolicyAndSmoke(target, sha, fetcher, {
      now: () => clock,
      wait: async (ms) => {
        // Match real timers: let microtasks released at the current timestamp start before advancing clock.
        await new Promise((resolve) => setImmediate(resolve));
        clock += ms;
      },
    });

    const label = `${target} (${recordedCount} recorded + ${withFirstDay ? 1 : 0} first-day)`;
    assert.equal(retiredRedirectChecked, indexable, label);
    assert.equal(retiredKpisChecked, indexable, label);
    assert.equal(liveSeen.size, providers.length, label);
    assert.equal(tripsSeen.size, providers.length, label);
    assert.equal(basemapSeen.size, providers.length, label);
    assert.equal(downloadsSeen.size, recordedCount, label);
    assert.equal(recordSeen.size, recordedCount, label);
    assert.ok(maxWindow <= 80, `${label}: expected <= 80 admissions per 60 s, got ${maxWindow}`);
    assert.ok(
      clock - startClock < (recordedCount === 61 ? 300_000 : 210_000),
      `${label}: unexpected duration ${clock - startClock} ms`,
    );
  }
});

test("production policy-smoke does not throw when public city count reaches 80 or more", async () => {
  const sha = "a".repeat(40);
  let clock = Date.parse("2026-12-07T14:00:00Z");
  const providers = Array.from({ length: 85 }, (_, i) => ({
    id: `city-${String(i + 1).padStart(2, "0")}`,
    inputs: { static_schedule: true },
    record_through: "2026-12-06",
  }));
  const admissions = [];
  let maxWindow = 0;
  const admit = (count) => {
    while (admissions.length > 0 && admissions[0] < clock - 60_000) admissions.shift();
    for (let i = 0; i < count; i += 1) {
      if (admissions.length >= 100) {
        return Response.json(
          { message: "question limit exceeded" },
          { status: 503, headers: { "retry-after": "60" } },
        );
      }
      admissions.push(clock);
      maxWindow = Math.max(maxWindow, admissions.length);
    }
    return null;
  };
  const fetcher = async (url, options = {}) => {
    const { origin, pathname, search } = new URL(url instanceof Request ? url.url : url);
    if (origin === "https://transit.yesid.dev") {
      if (pathname === "/api/v1/kpis") {
        const denied = admit(1);
        return denied ?? Response.json({});
      }
      return new Response(null, {
        status: 302,
        headers: { location: `https://transitstats.ca${pathname}${search}`, "cache-control": "no-store" },
      });
    }
    if (origin === "https://transitstats.ca") {
      if (pathname === "/health") {
        return Response.json({
          status: "ok",
          engine: "ok",
          proxy: "ok",
          service: "transit1-web",
          commit: sha,
          branch: "main",
        });
      }
      if (pathname === "/robots.txt") {
        return new Response("Allow: /\nSitemap: https://transitstats.ca/sitemap.xml\n");
      }
      if (pathname === "/sitemap.xml") {
        const denied = admit(1);
        const entries = providers
          .map(({ id }) => `<sitemap><loc>https://transitstats.ca/sitemaps/${id}.xml</loc></sitemap>`)
          .join("");
        return denied ?? new Response(`<sitemapindex>${entries}</sitemapindex>`);
      }
      if (pathname === "/sitemaps/city-01.xml") {
        const denied = admit(2);
        return denied ?? new Response("<urlset><loc>https://transitstats.ca/</loc></urlset>");
      }
      if (pathname === "/relay/e") {
        assert.equal(options.method, "POST");
        return new Response(null, { status: 400 });
      }
      const denied = admit(9);
      return (
        denied ??
        new Response(
          `<!doctype html><html><head><title>transitstats.ca</title><link rel="canonical" href="https://transitstats.ca/${search}"><link rel="alternate" hreflang="fr" href="https://transitstats.ca/fr${search}"><meta name="robots" content="max-image-preview:large"></head><body></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      );
    }
    const denied = admit(1);
    if (denied) return denied;
    if (pathname === "/v2/cities") {
      return Response.json({ default_provider: "city-01", providers });
    }
    const [, , id] = pathname.split("/");
    return Response.json({
      city: id,
      from: "2026-12-06",
      to: "2026-12-06",
      days: [{ service_date: "2026-12-06" }],
    });
  };

  await verifyPolicyAndSmoke("production", sha, fetcher, {
    now: () => clock,
    wait: async (ms) => {
      await new Promise((resolve) => setImmediate(resolve));
      clock += ms;
    },
  });
  // Index (1) + default city sitemap (2) keep 85-city policy-smoke within the 80/60s pacer ceiling.
  assert.ok(maxWindow <= 80, `Expected <= 80 admissions per 60 s, got ${maxWindow}`);
});
