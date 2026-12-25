import assert from "node:assert/strict";
import test from "node:test";
import {
  PRODUCT_HOSTS,
  sitemapPages,
  linkArguments,
  weeklyAllowed,
  probeLinks,
  linkFailures,
} from "./site-probe-weekly.mjs";

test("sitemap discovers new CMS pages, decodes URLs and rejects an incomplete crawl", () => {
  assert.deepEqual(
    sitemapPages(
      "<urlset><url><loc>https://yesid.dev/new?a=1&amp;b=2</loc></url></urlset>",
    ),
    ["https://yesid.dev/new?a=1&b=2"],
  );
  for (const xml of [
    "<urlset/>",
    "<sitemapindex/>",
    "<urlset><loc>https://evil.example/</loc></urlset>",
    "<urlset><loc>http://yesid.dev/</loc></urlset>",
  ]) {
    assert.throws(() => sitemapPages(xml));
  }
  assert.throws(() =>
    sitemapPages(
      `<urlset>${"<loc>https://yesid.dev/</loc>".repeat(201)}</urlset>`,
    ),
  );
});

test("lychee reads live source pages and checks only the opposite product, with low concurrency and no retry", () => {
  const args = linkArguments(["https://yesid.dev/new"], ["transitstats.ca"]);
  assert.deepEqual(args.slice(-1), ["https://yesid.dev/new"]);
  assert.ok(args.includes("^https://(?:transitstats\\.ca)(?:/|$)"));
  assert.equal(args[args.indexOf("--max-concurrency") + 1], "2");
  assert.equal(args[args.indexOf("--max-retries") + 1], "0");
  assert.ok(args.includes("--exclude-all-private"));
  assert.equal(args[args.indexOf("--user-agent") + 1], "Transit-site-probe");
});

test("probe host boundaries reject lookalike hosts, userinfo and URLs embedded in paths or queries", () => {
  assert.deepEqual(PRODUCT_HOSTS, ["transitstats.ca", "transit.yesid.dev"]);
  for (const [host, hosts] of [
    ["yesid.dev", ["yesid.dev"]],
    ...PRODUCT_HOSTS.map((product) => [product, PRODUCT_HOSTS]),
  ]) {
    const args = linkArguments([], hosts);
    const include = new RegExp(args[args.indexOf("--include") + 1]);
    assert.equal(include.test(`https://${host}/new`), true);
    assert.equal(include.test(`https://${host}`), true);
    for (const deceptive of [
      `https://${host}.evil.example/new`,
      `https://${host}@evil.example/new`,
      `https://evil.example/https://${host}/new`,
      `https://evil.example/?next=https://${host}/new`,
    ]) {
      assert.equal(include.test(deceptive), false);
      assert.throws(() =>
        sitemapPages(`<urlset><loc>${deceptive}</loc></urlset>`),
      );
    }
  }
});

test("only the weekly schedule or explicit manual link check can run, and reruns never do", () => {
  const schedule = { GITHUB_EVENT_NAME: "schedule", GITHUB_RUN_ATTEMPT: "1" };
  assert.equal(weeklyAllowed(schedule, "37 10 * * 1"), true);
  assert.equal(weeklyAllowed(schedule, "4,19,34,49 * * * *"), false);
  assert.equal(
    weeklyAllowed({ ...schedule, GITHUB_RUN_ATTEMPT: "2" }, "37 10 * * 1"),
    false,
  );
  assert.equal(
    weeklyAllowed({ GITHUB_EVENT_NAME: "pull_request" }, "37 10 * * 1"),
    false,
  );
  assert.equal(
    weeklyAllowed({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_RUN_ATTEMPT: "1",
      LINK_CHECK: "true",
    }),
    true,
  );
  assert.equal(
    weeklyAllowed({
      GITHUB_EVENT_NAME: "workflow_dispatch",
      GITHUB_RUN_ATTEMPT: "1",
    }),
    false,
  );
});

test("link failures report once through the shared dedupe adapter and never include tool output", async () => {
  const alerts = [];
  let calls = 0;
  const result = await probeLinks({
    fetchFn: async () =>
      new Response("<urlset><loc>https://yesid.dev/new</loc></urlset>"),
    run: async () => {
      calls++;
      throw new Error("sensitive tool output");
    },
    alert: (...args) => alerts.push(args),
  });
  assert.equal(result, 1);
  assert.equal(calls, 2);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][1], "cross-site-links");
  assert.doesNotMatch(alerts[0].join(" "), /sensitive/);
});

test("an unreadable sitemap alerts rather than reporting an empty successful crawl", async () => {
  const alerts = [];
  assert.equal(
    await probeLinks({
      fetchFn: async () => new Response(null, { status: 503 }),
      run: async () => assert.fail(),
      alert: (...args) => alerts.push(args),
    }),
    1,
  );
  assert.equal(alerts[0][0], "fire");
});

test("a missing lychee executable explains ENOENT in both the log and issue without tool output", async () => {
  const alerts = [],
    logs = [];
  await probeLinks({
    fetchFn: async () =>
      new Response("<urlset><loc>https://yesid.dev/</loc></urlset>"),
    run: async () => {
      throw Object.assign(new Error("private command text"), {
        code: "ENOENT",
        stderr: "private page body",
      });
    },
    alert: (...args) => alerts.push(args),
    log: (entry) => logs.push(entry),
  });
  assert.match(alerts[0].at(-1), /ENOENT/);
  assert.match(JSON.stringify(logs), /ENOENT/);
  assert.doesNotMatch(JSON.stringify({ alerts, logs }), /private/);
});

test("lychee argument errors retain the exit code and option, never raw stderr or page content", async () => {
  const alerts = [],
    logs = [];
  await probeLinks({
    fetchFn: async () =>
      new Response("<urlset><loc>https://yesid.dev/</loc></urlset>"),
    run: async () => {
      throw Object.assign(new Error("private command"), {
        code: 2,
        stderr:
          "error: unexpected argument '--bad-option' found\nprivate page body",
      });
    },
    alert: (...args) => alerts.push(args),
    log: (entry) => logs.push(entry),
  });
  assert.match(alerts[0].at(-1), /exit 2.*unexpected argument --bad-option/);
  assert.match(
    JSON.stringify(logs),
    /exit 2.*unexpected argument --bad-option/,
  );
  assert.doesNotMatch(JSON.stringify({ alerts, logs }), /private/);
});

test("link reports give actionable public source and target URLs without copying tool text or query data", () => {
  assert.deepEqual(
    linkFailures(
      JSON.stringify({
        error_map: {
          "https://yesid.dev/work": [
            {
              url: "https://transitstats.ca/removed?private=value",
              status: { text: "sensitive" },
            },
          ],
        },
      }),
    ),
    ["https://yesid.dev/work -> https://transitstats.ca/removed"],
  );
  assert.deepEqual(linkFailures("not json"), []);
});

/** @param {Record<string, {url: string, status?: {code?: number, text?: string}}[]>} errorMap @param {number} [successful] */
function lycheeExit2(errorMap, successful = 0) {
  return Object.assign(new Error("lychee exit 2"), {
    code: 2,
    stdout: JSON.stringify({
      successful,
      error_map: errorMap,
      timeout_map: {},
    }),
  });
}

test("a single same-origin 3xx redirect to a 200 target passes, including /receipt and /fr/receipt", async () => {
  const alerts = [],
    logs = [],
    fetched = [];
  const sitemap = [
    "https://yesid.dev/blog/not-a-trip-planner-open-transit-data-for-every-rider",
    "https://yesid.dev/fr/blog/pas-un-planificateur-de-trajets-des-donnees-ouvertes-pour-tous-les-usagers",
    "https://yesid.dev/es/blog/no-es-un-planificador-de-viajes-datos-abiertos-de-transporte-para-todos",
  ];
  const responses = new Map([
    [
      "https://yesid.dev/sitemap.xml",
      () =>
        new Response(
          `<urlset>${sitemap.map((u) => `<loc>${u}</loc>`).join("")}</urlset>`,
        ),
    ],
    [
      "https://transitstats.ca/receipt?ref=blog_not_a_trip_planner",
      () =>
        new Response(null, {
          status: 307,
          headers: {
            location:
              "/receipt?ref=blog_not_a_trip_planner&frameMode=record&recordFrom=2026-12-06&recordTo=2026-12-06",
          },
        }),
    ],
    [
      "https://transitstats.ca/receipt?ref=blog_not_a_trip_planner&frameMode=record&recordFrom=2026-12-06&recordTo=2026-12-06",
      () => new Response("<html>Receipt</html>", { status: 200 }),
    ],
    [
      "https://transitstats.ca/fr/receipt?ref=blog_not_a_trip_planner",
      () =>
        new Response(null, {
          status: 307,
          headers: {
            location:
              "/fr/receipt?ref=blog_not_a_trip_planner&frameMode=record&recordFrom=2026-12-06&recordTo=2026-12-06",
          },
        }),
    ],
    [
      "https://transitstats.ca/fr/receipt?ref=blog_not_a_trip_planner&frameMode=record&recordFrom=2026-12-06&recordTo=2026-12-06",
      () => new Response("<html>Reçu</html>", { status: 200 }),
    ],
  ]);

  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input, init) => {
      const href = new URL(String(input)).href;
      fetched.push({ href, redirect: init?.redirect });
      // Every page fetch names Transit's checks, which the public site's challenge lets through.
      if (new URL(href).host === "transitstats.ca") {
        assert.equal(init?.headers?.["user-agent"], "Transit-site-probe");
      }
      const responder = responses.get(href);
      assert.ok(responder, `unexpected fetch: ${href}`);
      return responder();
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2({
          [sitemap[0]]: [
            {
              url: "https://transitstats.ca/receipt?ref=blog_not_a_trip_planner",
              status: { text: "Error (cached)", code: 307 },
            },
          ],
          [sitemap[1]]: [
            {
              url: "https://transitstats.ca/fr/receipt?ref=blog_not_a_trip_planner",
              status: {
                text: "Rejected status code: 307 Temporary Redirect",
                code: 307,
              },
            },
          ],
          [sitemap[2]]: [
            {
              url: "https://transitstats.ca/receipt?ref=blog_not_a_trip_planner",
              status: {
                text: "Rejected status code: 307 Temporary Redirect",
                code: 307,
              },
            },
          ],
        });
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: (entry) => logs.push(entry),
  });

  assert.equal(result, 0);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][0], "resolve");
  assert.deepEqual(
    fetched.slice(1).map((entry) => entry.redirect),
    ["manual", "manual", "manual", "manual"],
  );
  assert.deepEqual(logs, [
    {
      acceptedRedirect: {
        source: "https://transitstats.ca/receipt",
        target: "https://transitstats.ca/receipt",
        queryChanged: true,
      },
    },
    {
      acceptedRedirect: {
        source: "https://transitstats.ca/fr/receipt",
        target: "https://transitstats.ca/fr/receipt",
        queryChanged: true,
      },
    },
    {
      linksTo: "transitstats.ca or transit.yesid.dev",
      sources: 3,
      successful: 3,
    },
    {
      linksTo: "yesid.dev",
      sources: 6,
      successful: 6,
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /blog_not_a_trip_planner|frameMode/,
  );
});

/** Runs the probe on one yesid.dev page with one redirected link. @param {string} link @param {Record<string, [number, string?]>} answers */
async function checkLink(link, answers) {
  const alerts = [],
    fetched = [],
    logs = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      fetched.push(href);
      const answer = answers[href];
      assert.ok(answer, `unexpected fetch: ${href}`);
      const [status, location] = answer;
      return new Response(null, { status, headers: location ? { location } : {} });
    },
    run: async (_file, args) => {
      if (++lycheeCall === 2) {
        assert.deepEqual(args.slice(-6), [
          "https://transitstats.ca/",
          "https://transitstats.ca/fr",
          "https://transitstats.ca/status",
          "https://transitstats.ca/fr/status",
          "https://transitstats.ca/map",
          "https://transitstats.ca/fr/map",
        ]);
        return { stdout: JSON.stringify({ successful: 6 }) };
      }
      throw lycheeExit2({
        "https://yesid.dev/blog/post": [
          { url: link, status: { text: "Rejected status code", code: 302 } },
        ],
      });
    },
    alert: (...args) => alerts.push(args),
    log: (entry) => logs.push(entry),
  });
  return { result, alert: alerts[0], fetched, accepted: logs[0]?.acceptedRedirect };
}

test("a yesid.dev link to the old address passes when it moves to the same page on the main one", async () => {
  const old = "https://transit.yesid.dev";
  const main = "https://transitstats.ca";
  // What the main address answers: the page itself, or one redirect that adds the nearest city
  // or a record's dates. Every parameter of the link, such as ref, survives both hops.
  for (const [path, added] of [
    ["/", ""],
    ["/", "?provider=octranspo"],
    ["/fr", "?provider=octranspo"],
    ["/?ref=x", "&provider=octranspo"],
    ["/fr/lines?ref=x", "&provider=stm"],
    ["/receipt?ref=x", "&frameMode=record&recordFrom=2026-12-23&recordTo=2026-12-23"],
  ]) {
    const chosen = `${path}${added}`;
    const check = await checkLink(old + path, {
      [old + path]: [302, main + path],
      ...(added && { [main + path]: [307, chosen] }),
      [main + chosen]: [200],
    });
    assert.equal(check.result, 0, chosen);
    assert.deepEqual(check.fetched, [
      old + path,
      main + path,
      ...(added ? [main + chosen] : []),
    ]);
    const { pathname } = new URL(old + path);
    assert.deepEqual(check.accepted, {
      source: old + pathname,
      target: main + pathname,
      queryChanged: Boolean(added),
    });
  }
});

test("a link to the old address still passes while that address serves the pages itself", async () => {
  const link = "https://transit.yesid.dev/lines?ref=blog";
  const chosen = "https://transit.yesid.dev/lines?ref=blog&provider=stm";
  const check = await checkLink(link, {
    [link]: [307, "/lines?ref=blog&provider=stm"],
    [chosen]: [200],
  });
  assert.equal(check.result, 0);
  assert.deepEqual(check.fetched, [link, chosen]);
});

test("an address move that loses the page, loops, chains or ends in an error fails", async () => {
  const old = "https://transit.yesid.dev/lines?ref=blog";
  const main = "https://transitstats.ca/lines?ref=blog";
  for (const [link, answers] of [
    // The path or the query is dropped.
    [old, { [old]: [302, "https://transitstats.ca/"] }],
    [old, { [old]: [302, "https://transitstats.ca/lines"] }],
    // Each address sends the visitor to the other.
    [old, { [old]: [302, main], [main]: [302, old] }],
    [main, { [main]: [302, old] }],
    // The main address then loses the ref or the page.
    [old, { [old]: [302, main], [main]: [307, "/lines?provider=stm"] }],
    [old, { [old]: [302, main], [main]: [307, "/stops?ref=blog"] }],
    // The main address redirects twice.
    [
      old,
      {
        [old]: [302, main],
        [main]: [307, "/lines?ref=blog&a=1"],
        "https://transitstats.ca/lines?ref=blog&a=1": [307, "/lines?ref=blog&a=2"],
      },
    ],
    [old, { [old]: [302, main], [main]: [404] }],
  ]) {
    const check = await checkLink(link, answers);
    assert.equal(check.result, 1, JSON.stringify(answers));
    assert.equal(check.alert[0], "fire");
    assert.equal(check.accepted, undefined);
    assert.deepEqual(check.fetched, Object.keys(answers));
  }
});

test("an off-host redirect fails without following the external target", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      if (href === "https://transitstats.ca/out")
        return new Response(null, {
          status: 307,
          headers: { location: "https://evil.example/landing" },
        });
      return assert.fail(`unexpected off-host fetch: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2(
          {
            "https://yesid.dev/blog/post": [
              {
                url: "https://transitstats.ca/out",
                status: {
                  text: "Rejected status code: 307 Temporary Redirect",
                  code: 307,
                },
              },
            ],
          },
          5,
        );
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/out/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transitstats.ca/out",
  ]);
});

test("a two-hop same-origin redirect chain fails", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      if (href === "https://transitstats.ca/hop-1")
        return new Response(null, {
          status: 307,
          headers: { location: "/hop-2" },
        });
      if (href === "https://transitstats.ca/hop-2")
        return new Response(null, {
          status: 307,
          headers: { location: "/hop-3" },
        });
      return assert.fail(`unexpected third-hop fetch: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2(
          {
            "https://yesid.dev/blog/post": [
              {
                url: "https://transitstats.ca/hop-1",
                status: {
                  text: "Rejected status code: 307 Temporary Redirect",
                  code: 307,
                },
              },
            ],
          },
          5,
        );
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/hop-1/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transitstats.ca/hop-1",
    "https://transitstats.ca/hop-2",
  ]);
});

test("a same-origin redirect whose target answers 404 fails", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      if (href === "https://transitstats.ca/moved")
        return new Response(null, {
          status: 307,
          headers: { location: "/missing" },
        });
      if (href === "https://transitstats.ca/missing")
        return new Response("not found", { status: 404 });
      return assert.fail(`unexpected fetch: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2(
          {
            "https://yesid.dev/blog/post": [
              {
                url: "https://transitstats.ca/moved",
                status: {
                  text: "Rejected status code: 307 Temporary Redirect",
                  code: 307,
                },
              },
            ],
          },
          5,
        );
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/moved/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transitstats.ca/moved",
    "https://transitstats.ca/missing",
  ]);
});

test("a plain 404 fails without being retried and is not hidden by a valid /receipt redirect", async () => {
  const alerts = [],
    fetched = [],
    logs = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      if (href === "https://transitstats.ca/receipt?ref=1")
        return new Response(null, {
          status: 307,
          headers: { location: "/dated-receipt?ref=1" },
        });
      if (href === "https://transitstats.ca/dated-receipt?ref=1")
        return new Response("<html>Receipt</html>", { status: 200 });
      return assert.fail(`unexpected retry fetch: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2(
          {
            "https://yesid.dev/blog/post": [
              {
                url: "https://transitstats.ca/receipt?ref=1",
                status: {
                  text: "Rejected status code: 307 Temporary Redirect",
                  code: 307,
                },
              },
              {
                url: "https://transitstats.ca/missing",
                status: {
                  text: "Rejected status code: 404 Not Found",
                  code: 404,
                },
              },
            ],
          },
          5,
        );
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: (entry) => logs.push(entry),
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/missing/,
  );
  assert.doesNotMatch(alerts[0].at(-1), /\/receipt/);
  assert.deepEqual(logs[0], {
    acceptedRedirect: {
      source: "https://transitstats.ca/receipt",
      target: "https://transitstats.ca/dated-receipt",
      queryChanged: false,
    },
  });
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transitstats.ca/receipt?ref=1",
    "https://transitstats.ca/dated-receipt?ref=1",
  ]);
});

test("a code-less error whose text mentions redirect is not retried", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      return assert.fail(`unexpected retry fetch: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2(
          {
            "https://yesid.dev/blog/post": [
              {
                url: "https://transitstats.ca/redirect?redirect=1",
                status: {
                  text: "Network error: error sending request for url (https://transitstats.ca/redirect?redirect=1): connection closed before message completed",
                },
              },
            ],
          },
          5,
        );
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/redirect/,
  );
  assert.deepEqual(fetched, ["https://yesid.dev/sitemap.xml"]);
});

test("a timeout_map entry fails both alone and beside a valid redirect", async () => {
  for (const withValidRedirect of [false, true]) {
    const alerts = [],
      fetched = [],
      logs = [];
    let lycheeCall = 0;
    const result = await probeLinks({
      fetchFn: async (input) => {
        const href = new URL(String(input)).href;
        fetched.push(href);
        if (href === "https://yesid.dev/sitemap.xml")
          return new Response(
            "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
          );
        if (withValidRedirect && href === "https://transitstats.ca/receipt")
          return new Response(null, {
            status: 307,
            headers: { location: "/dated-receipt?secret=1" },
          });
        if (
          withValidRedirect &&
          href === "https://transitstats.ca/dated-receipt?secret=1"
        )
          return new Response("<html>Receipt</html>", { status: 200 });
        return assert.fail(`unexpected fetch: ${href}`);
      },
      run: async () => {
        lycheeCall++;
        if (lycheeCall === 1) {
          throw Object.assign(new Error("lychee exit 2"), {
            code: 2,
            stdout: JSON.stringify({
              successful: 5,
              error_map: withValidRedirect
                ? {
                    "https://yesid.dev/blog/post": [
                      {
                        url: "https://transitstats.ca/receipt",
                        status: {
                          text: "Rejected status code: 307 Temporary Redirect",
                          code: 307,
                        },
                      },
                    ],
                  }
                : {},
              timeout_map: {
                "https://yesid.dev/blog/post": [
                  { url: "https://transitstats.ca/slow" },
                ],
              },
            }),
          });
        }
        return { stdout: JSON.stringify({ successful: 6 }) };
      },
      alert: (...args) => alerts.push(args),
      log: (entry) => logs.push(entry),
    });

    assert.equal(result, 1);
    assert.equal(alerts[0][0], "fire");
    assert.match(
      alerts[0].at(-1),
      /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/slow/,
    );
    assert.doesNotMatch(alerts[0].at(-1), /\/receipt/);
    if (withValidRedirect) {
      assert.deepEqual(logs[0], {
        acceptedRedirect: {
          source: "https://transitstats.ca/receipt",
          target: "https://transitstats.ca/dated-receipt",
          queryChanged: true,
        },
      });
      assert.doesNotMatch(JSON.stringify(logs), /secret/);
    }
    assert.deepEqual(
      fetched,
      withValidRedirect
        ? [
            "https://yesid.dev/sitemap.xml",
            "https://transitstats.ca/receipt",
            "https://transitstats.ca/dated-receipt?secret=1",
          ]
        : ["https://yesid.dev/sitemap.xml"],
    );
  }
});

test("a non-2 lychee exit code fails even if stdout carries a redirect report", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      return assert.fail(`unexpected redirect check on exit 1: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw Object.assign(new Error("lychee exit 1"), {
          code: 1,
          stdout: JSON.stringify({
            successful: 5,
            error_map: {
              "https://yesid.dev/blog/post": [
                {
                  url: "https://transitstats.ca/receipt",
                  status: {
                    text: "Rejected status code: 307 Temporary Redirect",
                    code: 307,
                  },
                },
              ],
            },
            timeout_map: {},
          }),
        });
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(alerts[0].at(-1), /exit 1/);
  assert.deepEqual(fetched, ["https://yesid.dev/sitemap.xml"]);
});

test("an empty exit-2 report without any verified redirect still fails", async () => {
  const alerts = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async () =>
      new Response("<urlset><loc>https://yesid.dev/blog/post</loc></urlset>"),
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) return Promise.reject(lycheeExit2({}, 5));
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /links to transitstats\.ca or transit\.yesid\.dev failed \(exit 2\)/,
  );
});

test("a same-origin redirect whose target answers 5xx fails", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      if (href === "https://transitstats.ca/moved")
        return new Response(null, {
          status: 307,
          headers: { location: "/unavailable" },
        });
      if (href === "https://transitstats.ca/unavailable")
        return new Response("unavailable", { status: 503 });
      return assert.fail(`unexpected fetch: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw lycheeExit2(
          {
            "https://yesid.dev/blog/post": [
              {
                url: "https://transitstats.ca/moved",
                status: {
                  text: "Rejected status code: 307 Temporary Redirect",
                  code: 307,
                },
              },
            ],
          },
          5,
        );
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(
    alerts[0].at(-1),
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transitstats\.ca\/moved/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transitstats.ca/moved",
    "https://transitstats.ca/unavailable",
  ]);
});

test("self-redirects and destination userinfo fail without fetching the target", async () => {
  for (const [sourcePath, location] of [
    ["/loop?a=1", "/loop?a=1#section"],
    ["/credentialed", "https://user:pass@transitstats.ca/dated"],
  ]) {
    const alerts = [],
      fetched = [];
    let lycheeCall = 0;
    const sourceHref = `https://transitstats.ca${sourcePath}`;
    const result = await probeLinks({
      fetchFn: async (input) => {
        const href = new URL(String(input)).href;
        fetched.push(href);
        if (href === "https://yesid.dev/sitemap.xml")
          return new Response(
            "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
          );
        if (href === sourceHref)
          return new Response(null, {
            status: 307,
            headers: { location },
          });
        return assert.fail(`unexpected second-hop fetch: ${href}`);
      },
      run: async () => {
        lycheeCall++;
        if (lycheeCall === 1) {
          throw lycheeExit2(
            {
              "https://yesid.dev/blog/post": [
                {
                  url: sourceHref,
                  status: {
                    text: "Rejected status code: 307 Temporary Redirect",
                    code: 307,
                  },
                },
              ],
            },
            5,
          );
        }
        return { stdout: JSON.stringify({ successful: 6 }) };
      },
      alert: (...args) => alerts.push(args),
      log: () => {},
    });

    assert.equal(result, 1);
    assert.equal(alerts[0][0], "fire");
    assert.deepEqual(fetched, ["https://yesid.dev/sitemap.xml", sourceHref]);
  }
});

test("redirect entries with wrong source origin or source userinfo fail without being fetched", async () => {
  for (const badSourceUrl of [
    "https://yesid.dev/receipt",
    "http://transitstats.ca/receipt",
    "https://user@transitstats.ca/receipt",
    "https://:pass@transitstats.ca/receipt",
  ]) {
    const alerts = [],
      fetched = [];
    let lycheeCall = 0;
    const result = await probeLinks({
      fetchFn: async (input) => {
        const href = new URL(String(input)).href;
        fetched.push(href);
        if (href === "https://yesid.dev/sitemap.xml")
          return new Response(
            "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
          );
        return assert.fail(
          `unexpected fetch for untrusted source URL: ${href}`,
        );
      },
      run: async () => {
        lycheeCall++;
        if (lycheeCall === 1) {
          throw lycheeExit2(
            {
              "https://yesid.dev/blog/post": [
                {
                  url: badSourceUrl,
                  status: {
                    text: "Rejected status code: 307 Temporary Redirect",
                    code: 307,
                  },
                },
              ],
            },
            5,
          );
        }
        return { stdout: JSON.stringify({ successful: 6 }) };
      },
      alert: (...args) => alerts.push(args),
      log: () => {},
    });

    assert.equal(result, 1);
    assert.equal(alerts[0][0], "fire");
    assert.deepEqual(fetched, ["https://yesid.dev/sitemap.xml"]);
  }
});

test("304 and 305 responses on the first manual fetch fail without following Location", async () => {
  for (const firstStatus of [304, 305]) {
    const alerts = [],
      fetched = [];
    let lycheeCall = 0;
    const result = await probeLinks({
      fetchFn: async (input) => {
        const href = new URL(String(input)).href;
        fetched.push(href);
        if (href === "https://yesid.dev/sitemap.xml")
          return new Response(
            "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
          );
        if (href === "https://transitstats.ca/non-redirect-3xx")
          return new Response(null, {
            status: firstStatus,
            headers: { location: "/dated" },
          });
        return assert.fail(
          `unexpected second-hop fetch on ${firstStatus}: ${href}`,
        );
      },
      run: async () => {
        lycheeCall++;
        if (lycheeCall === 1) {
          throw lycheeExit2(
            {
              "https://yesid.dev/blog/post": [
                {
                  url: "https://transitstats.ca/non-redirect-3xx",
                  status: {
                    text: "Rejected status code: 307 Temporary Redirect",
                    code: 307,
                  },
                },
              ],
            },
            5,
          );
        }
        return { stdout: JSON.stringify({ successful: 6 }) };
      },
      alert: (...args) => alerts.push(args),
      log: () => {},
    });

    assert.equal(result, 1);
    assert.equal(alerts[0][0], "fire");
    assert.deepEqual(fetched, [
      "https://yesid.dev/sitemap.xml",
      "https://transitstats.ca/non-redirect-3xx",
    ]);
  }
});

test("304 and 305 status codes in the lychee report fail without being fetched", async () => {
  for (const reportedCode of [304, 305]) {
    const alerts = [],
      fetched = [];
    let lycheeCall = 0;
    const result = await probeLinks({
      fetchFn: async (input) => {
        const href = new URL(String(input)).href;
        fetched.push(href);
        if (href === "https://yesid.dev/sitemap.xml")
          return new Response(
            "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
          );
        return assert.fail(
          `unexpected fetch on reported ${reportedCode}: ${href}`,
        );
      },
      run: async () => {
        lycheeCall++;
        if (lycheeCall === 1) {
          throw lycheeExit2(
            {
              "https://yesid.dev/blog/post": [
                {
                  url: "https://transitstats.ca/not-a-redirect",
                  status: {
                    text: `Rejected status code: ${reportedCode}`,
                    code: reportedCode,
                  },
                },
              ],
            },
            5,
          );
        }
        return { stdout: JSON.stringify({ successful: 6 }) };
      },
      alert: (...args) => alerts.push(args),
      log: () => {},
    });

    assert.equal(result, 1);
    assert.equal(alerts[0][0], "fire");
    assert.deepEqual(fetched, ["https://yesid.dev/sitemap.xml"]);
  }
});

test("a signal-terminated exit-2 lychee run fails without re-checking redirects", async () => {
  const alerts = [],
    fetched = [];
  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input) => {
      const href = new URL(String(input)).href;
      fetched.push(href);
      if (href === "https://yesid.dev/sitemap.xml")
        return new Response(
          "<urlset><loc>https://yesid.dev/blog/post</loc></urlset>",
        );
      return assert.fail(`unexpected redirect check after signal: ${href}`);
    },
    run: async () => {
      lycheeCall++;
      if (lycheeCall === 1) {
        throw Object.assign(new Error("lychee killed"), {
          code: 2,
          signal: "SIGTERM",
          stdout: JSON.stringify({
            successful: 5,
            error_map: {
              "https://yesid.dev/blog/post": [
                {
                  url: "https://transitstats.ca/receipt",
                  status: {
                    text: "Rejected status code: 307 Temporary Redirect",
                    code: 307,
                  },
                },
              ],
            },
            timeout_map: {},
          }),
        });
      }
      return { stdout: JSON.stringify({ successful: 6 }) };
    },
    alert: (...args) => alerts.push(args),
    log: () => {},
  });

  assert.equal(result, 1);
  assert.equal(alerts[0][0], "fire");
  assert.match(alerts[0].at(-1), /exit 2; signal SIGTERM/);
  assert.deepEqual(fetched, ["https://yesid.dev/sitemap.xml"]);
});
