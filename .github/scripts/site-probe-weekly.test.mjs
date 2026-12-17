import assert from "node:assert/strict";
import test from "node:test";
import {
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
  const args = linkArguments(["https://yesid.dev/new"], "transit.yesid.dev");
  assert.deepEqual(args.slice(-1), ["https://yesid.dev/new"]);
  assert.ok(args.includes("^https://transit\\.yesid\\.dev(?:/|$)"));
  assert.equal(args[args.indexOf("--max-concurrency") + 1], "2");
  assert.equal(args[args.indexOf("--max-retries") + 1], "0");
  assert.ok(args.includes("--exclude-all-private"));
  assert.equal(args[args.indexOf("--user-agent") + 1], "Transit-site-probe");
});

test("probe host boundaries reject lookalike hosts, userinfo and URLs embedded in paths or queries", () => {
  for (const host of ["yesid.dev", "transit.yesid.dev"]) {
    const args = linkArguments([], host);
    const include = new RegExp(args[args.indexOf("--include") + 1]);
    assert.equal(include.test(`https://${host}/new`), true);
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
              url: "https://transit.yesid.dev/removed?private=value",
              status: { text: "sensitive" },
            },
          ],
        },
      }),
    ),
    ["https://yesid.dev/work -> https://transit.yesid.dev/removed"],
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
      "https://transit.yesid.dev/receipt?ref=blog_not_a_trip_planner",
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
      "https://transit.yesid.dev/receipt?ref=blog_not_a_trip_planner&frameMode=record&recordFrom=2026-12-06&recordTo=2026-12-06",
      () => new Response("<html>Receipt</html>", { status: 200 }),
    ],
    [
      "https://transit.yesid.dev/fr/receipt?ref=blog_not_a_trip_planner",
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
      "https://transit.yesid.dev/fr/receipt?ref=blog_not_a_trip_planner&frameMode=record&recordFrom=2026-12-06&recordTo=2026-12-06",
      () => new Response("<html>Reçu</html>", { status: 200 }),
    ],
  ]);

  let lycheeCall = 0;
  const result = await probeLinks({
    fetchFn: async (input, init) => {
      const href = new URL(String(input)).href;
      fetched.push({ href, redirect: init?.redirect });
      // Every page fetch names Transit's checks, which the public site's challenge lets through.
      if (new URL(href).host === "transit.yesid.dev") {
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
              url: "https://transit.yesid.dev/receipt?ref=blog_not_a_trip_planner",
              status: { text: "Error (cached)", code: 307 },
            },
          ],
          [sitemap[1]]: [
            {
              url: "https://transit.yesid.dev/fr/receipt?ref=blog_not_a_trip_planner",
              status: {
                text: "Rejected status code: 307 Temporary Redirect",
                code: 307,
              },
            },
          ],
          [sitemap[2]]: [
            {
              url: "https://transit.yesid.dev/receipt?ref=blog_not_a_trip_planner",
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
        source: "https://transit.yesid.dev/receipt",
        target: "https://transit.yesid.dev/receipt",
        queryChanged: true,
      },
    },
    {
      acceptedRedirect: {
        source: "https://transit.yesid.dev/fr/receipt",
        target: "https://transit.yesid.dev/fr/receipt",
        queryChanged: true,
      },
    },
    {
      linksTo: "transit.yesid.dev",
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
      if (href === "https://transit.yesid.dev/out")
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
                url: "https://transit.yesid.dev/out",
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
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/out/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transit.yesid.dev/out",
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
      if (href === "https://transit.yesid.dev/hop-1")
        return new Response(null, {
          status: 307,
          headers: { location: "/hop-2" },
        });
      if (href === "https://transit.yesid.dev/hop-2")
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
                url: "https://transit.yesid.dev/hop-1",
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
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/hop-1/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transit.yesid.dev/hop-1",
    "https://transit.yesid.dev/hop-2",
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
      if (href === "https://transit.yesid.dev/moved")
        return new Response(null, {
          status: 307,
          headers: { location: "/missing" },
        });
      if (href === "https://transit.yesid.dev/missing")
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
                url: "https://transit.yesid.dev/moved",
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
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/moved/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transit.yesid.dev/moved",
    "https://transit.yesid.dev/missing",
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
      if (href === "https://transit.yesid.dev/receipt?ref=1")
        return new Response(null, {
          status: 307,
          headers: { location: "/dated-receipt?ref=1" },
        });
      if (href === "https://transit.yesid.dev/dated-receipt?ref=1")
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
                url: "https://transit.yesid.dev/receipt?ref=1",
                status: {
                  text: "Rejected status code: 307 Temporary Redirect",
                  code: 307,
                },
              },
              {
                url: "https://transit.yesid.dev/missing",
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
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/missing/,
  );
  assert.doesNotMatch(alerts[0].at(-1), /\/receipt/);
  assert.deepEqual(logs[0], {
    acceptedRedirect: {
      source: "https://transit.yesid.dev/receipt",
      target: "https://transit.yesid.dev/dated-receipt",
      queryChanged: false,
    },
  });
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transit.yesid.dev/receipt?ref=1",
    "https://transit.yesid.dev/dated-receipt?ref=1",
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
                url: "https://transit.yesid.dev/redirect?redirect=1",
                status: {
                  text: "Network error: error sending request for url (https://transit.yesid.dev/redirect?redirect=1): connection closed before message completed",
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
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/redirect/,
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
        if (withValidRedirect && href === "https://transit.yesid.dev/receipt")
          return new Response(null, {
            status: 307,
            headers: { location: "/dated-receipt?secret=1" },
          });
        if (
          withValidRedirect &&
          href === "https://transit.yesid.dev/dated-receipt?secret=1"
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
                        url: "https://transit.yesid.dev/receipt",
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
                  { url: "https://transit.yesid.dev/slow" },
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
      /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/slow/,
    );
    assert.doesNotMatch(alerts[0].at(-1), /\/receipt/);
    if (withValidRedirect) {
      assert.deepEqual(logs[0], {
        acceptedRedirect: {
          source: "https://transit.yesid.dev/receipt",
          target: "https://transit.yesid.dev/dated-receipt",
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
            "https://transit.yesid.dev/receipt",
            "https://transit.yesid.dev/dated-receipt?secret=1",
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
                  url: "https://transit.yesid.dev/receipt",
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
    /links to transit\.yesid\.dev failed \(exit 2\)/,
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
      if (href === "https://transit.yesid.dev/moved")
        return new Response(null, {
          status: 307,
          headers: { location: "/unavailable" },
        });
      if (href === "https://transit.yesid.dev/unavailable")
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
                url: "https://transit.yesid.dev/moved",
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
    /https:\/\/yesid\.dev\/blog\/post -> https:\/\/transit\.yesid\.dev\/moved/,
  );
  assert.deepEqual(fetched, [
    "https://yesid.dev/sitemap.xml",
    "https://transit.yesid.dev/moved",
    "https://transit.yesid.dev/unavailable",
  ]);
});

test("self-redirects and destination userinfo fail without fetching the target", async () => {
  for (const [sourcePath, location] of [
    ["/loop?a=1", "/loop?a=1#section"],
    ["/credentialed", "https://user:pass@transit.yesid.dev/dated"],
  ]) {
    const alerts = [],
      fetched = [];
    let lycheeCall = 0;
    const sourceHref = `https://transit.yesid.dev${sourcePath}`;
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
    "http://transit.yesid.dev/receipt",
    "https://user@transit.yesid.dev/receipt",
    "https://:pass@transit.yesid.dev/receipt",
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
        if (href === "https://transit.yesid.dev/non-redirect-3xx")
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
                  url: "https://transit.yesid.dev/non-redirect-3xx",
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
      "https://transit.yesid.dev/non-redirect-3xx",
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
                  url: "https://transit.yesid.dev/not-a-redirect",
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
                  url: "https://transit.yesid.dev/receipt",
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
