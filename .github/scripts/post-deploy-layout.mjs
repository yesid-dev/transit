import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { setupFailureDetails } from "./layout-setup-result.mjs";
import { deployTarget, liveSha } from "./deploy-scope.mjs";
import {
  CITY_SITEMAP_ADMISSION_COST,
  FIRST_DAY_PAGE_ADMISSION_COST,
  RECORDED_PAGE_ADMISSION_COST,
  WEB_ORIGIN as CANONICAL_ORIGIN,
  createPacer,
  probeV2,
  probeWebHealth,
  probeWebPages,
  SITEMAP_INDEX_ADMISSION_COST,
} from "../../apps/data-proxy/scripts/probe-v2.mjs";

// A promotion deploys a named commit from a run started on the main tip.
const sourceSha = (env) => env.TRANSIT_SOURCE_SHA || env.GITHUB_SHA;

async function pace(pacer, cost, run) {
  const gate = pacer?.acquire(cost);
  if (gate) await gate;
  return run();
}

/**
 * The public v2 contract, the deployed Worker's health and the pages of the default, a recorded
 * and a first-day city, read from the address of the Worker just deployed.
 */
export async function smoke(target, sha, fetchFn = fetch, { now, wait, pacer } = {}) {
  const { origin, service, dataOrigin } = deployTarget(target);
  const sharedPacer = pacer ?? createPacer({ now, wait });
  const failures = (
    await Promise.all([
      probeV2({ fetchFn, dataOrigin, now, wait, pacer: sharedPacer, historicalLimit: Number.POSITIVE_INFINITY }),
      probeWebHealth({ fetchFn, webOrigin: origin, commit: sha, service }),
      probeWebPages({ fetchFn, dataOrigin, webOrigin: origin, now, wait, pacer: sharedPacer }),
    ])
  )
    .flat()
    .filter(Boolean);
  if (failures.length) throw new Error(`Smoke failed on ${origin}: ${failures.join("; ")}`);
}

/**
 * Run indexing policy checks and public v2/page smoke under one shared visitor pacer so
 * production's cold /sitemap.xml and Overview SSR reads are accounted for before probeV2 starts.
 */
export async function verifyPolicyAndSmoke(target, sha, fetchFn = fetch, { now, wait } = {}) {
  const pacer = createPacer({ now, wait });
  await verifySitePolicy(target, fetchFn, { pacer });
  await smoke(target, sha, fetchFn, { now, wait, pacer });
}

export const ROLLOUT_CONFIRMATIONS = 5;

export async function verifyDeployedSha(
  sha,
  fetcher = fetch,
  {
    target = "production",
    waitForDomain = false,
    confirmations = ROLLOUT_CONFIRMATIONS,
    deadlineMs = waitForDomain ? 300_000 : 90_000,
    intervalMs = 3_000,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    log = console.log,
  } = {},
) {
  const deployed = deployTarget(target);
  if (!/^[a-f0-9]{40}$/.test(sha ?? "")) {
    throw new Error(`${deployed.worker} does not report the deployed source SHA`);
  }
  if (!Number.isInteger(confirmations) || confirmations < 1) {
    throw new RangeError(`Expected confirmations to be a positive integer, got ${confirmations}`);
  }
  const start = now();
  let streak = 0;
  const seen = [];
  while (true) {
    const reported = await liveSha(deployed, fetcher);
    const label = reported ?? "nothing";
    if (!seen.includes(label)) seen.push(label);
    streak = reported === sha ? streak + 1 : 0;
    const elapsed = now() - start;
    const seconds = elapsed / 1_000;
    if (streak >= confirmations) {
      log(
        `${deployed.worker} reports the deployed source SHA (${streak}/${confirmations} consecutive reads) after ${seconds}s`,
      );
      return;
    }
    if (elapsed >= deadlineMs) {
      const detail =
        seen.length > 1
          ? `last reported ${label} (saw ${seen.join(", ")})`
          : `reported ${label}`;
      throw new Error(
        `${deployed.worker} does not report the deployed source SHA: expected ${sha} (${streak}/${confirmations} consecutive reads), ${detail}, waited ${seconds}s`,
      );
    }
    log(
      streak > 0
        ? `Confirming deployed source SHA (${streak}/${confirmations}): waited ${seconds}s`
        : `Waiting for deployed source SHA: waited ${seconds}s, reported ${label}`,
    );
    await sleep(intervalMs);
  }
}

// The main address's redirect rules let Transit's own checks through, so this check is a browser.
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36";

/**
 * Before a production web deploy: the main address must not send an ordinary visitor elsewhere. The
 * deployed Worker sends the retired address's visitors to the main one, so a rule there that still
 * forwards to the retired address would pass them back and forth without end. English and French
 * have a rule each. Only redirects are judged: an error or a challenge is not a loop, and stopping
 * on one would block the promotion that repairs the site.
 */
export async function verifyMainAddress(
  fetcher = fetch,
  { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
  const { origin, retiredOrigin } = deployTarget("production");
  const main = new URL(origin).hostname;
  const read = (url) => fetcher(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    headers: { "user-agent": BROWSER_USER_AGENT, "cache-control": "no-cache" },
  });
  for (const path of ["/", "/fr"]) {
    const url = `${origin}${path}`;
    const response = await read(url).catch(async () => {
      await sleep(5_000);
      return read(url).catch(() => {
        throw new Error(`Cannot read ${url} as a visitor; nothing was deployed`);
      });
    });
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) continue;
    const { hostname } = new URL(location, url);
    if (hostname === new URL(retiredOrigin).hostname)
      throw new Error(
        `${main} still forwards to the old address (${url} answers ${response.status} to ${hostname}): turn its redirect rules off first. Nothing was deployed`,
      );
    if (hostname !== main)
      throw new Error(`${url} sends visitors to ${hostname}; nothing was deployed`);
  }
}

/**
 * The deployed site's own indexing and analytics policy. Each deploy checks only its own Worker
 * and data address, so a broken production never blocks a staging fix and a broken staging never
 * fails a healthy promotion. Production is indexable and relays analytics; staging is neither.
 * Production also answers on the retired address, which must send its pages to the main one.
 */
export async function verifySitePolicy(target, fetcher = fetch, { pacer } = {}) {
  const { origin, dataOrigin, retiredOrigin } = deployTarget(target);
  const indexable = target === "production";
  const request = (base, path, options = {}) => fetcher(`${base}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
    ...options,
    // The public site challenges visitors outside Canada; Transit's own checks pass by this name.
    headers: { "user-agent": "Transit-site-probe", ...options.headers },
  });
  // The time limit also covers the body, and the page below can wait its turn for longer than that.
  const read = async (base, path) => {
    const response = await request(base, path);
    return { ok: response.ok, headers: response.headers, body: await response.text() };
  };
  const catalog = await pace(pacer, 1, () => request(dataOrigin, "/v2/cities"));
  const catalogBody = catalog.ok ? await catalog.json() : null;
  const city = catalogBody?.default_provider ?? null;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(city ?? ""))
    throw new Error("Cannot identify the default public city for the indexing check");
  const providers = Array.isArray(catalogBody?.providers) ? catalogBody.providers : [];
  const defaultProvider = providers.find((entry) => entry?.id === city);
  const pageCost = defaultProvider && defaultProvider.record_through == null
    ? FIRST_DAY_PAGE_ADMISSION_COST
    : RECORDED_PAGE_ADMISSION_COST;
  // Explicit city selection makes this independent of the runner's location.
  const query = `?provider=${city}`;
  const readSitemap = (path, cost) =>
    indexable ? pace(pacer, cost, () => read(origin, path)) : read(origin, path);
  const [sitemap, citySitemap, page, robots] = await Promise.all([
    readSitemap("/sitemap.xml", SITEMAP_INDEX_ADMISSION_COST),
    readSitemap(`/sitemaps/${city}.xml`, CITY_SITEMAP_ADMISSION_COST),
    pace(pacer, pageCost, () => read(origin, `/${query}`)),
    read(origin, "/robots.txt"),
  ]);
  if (!page.ok || !page.headers.get("content-type")?.includes("text/html"))
    throw new Error("Cannot read Transit HTML");
  const robotsTag = page.headers.get("x-robots-tag");
  const hasNoindex = /\bnoindex\b/i.test(robotsTag ?? "");
  if (hasNoindex === indexable) throw new Error("Unexpected Transit indexing header");
  const html = page.body;
  const head = html.split("</head>")[0];
  if (!head.includes(`rel="canonical" href="${CANONICAL_ORIGIN}/${query}"`) ||
      !head.includes(`hreflang="fr" href="${CANONICAL_ORIGIN}/fr${query}"`) ||
      /name="robots" content="[^"]*\bnoindex\b/.test(head) === indexable)
    throw new Error("Unexpected Transit canonical, hreflang or robots metadata");
  if (/static\.cloudflareinsights\.com\/beacon|\/cdn-cgi\/rum/i.test(html))
    throw new Error("Cloudflare Web Analytics beacon found on Transit");

  const cityFiles = providers.map(({ id }) => `<loc>${CANONICAL_ORIGIN}/sitemaps/${id}.xml</loc>`);
  const indexRight = indexable
    ? sitemap.body.includes("<sitemapindex") && cityFiles.length > 0 &&
      cityFiles.every((entry) => sitemap.body.includes(entry))
    : !sitemap.body.includes("<loc>");
  const homeListed = citySitemap.body.includes(`<loc>${CANONICAL_ORIGIN}/</loc>`);
  if (!robots.ok || !sitemap.ok || !citySitemap.ok || !robots.body.includes("Allow: /") ||
      robots.body.includes(`Sitemap: ${CANONICAL_ORIGIN}/sitemap.xml`) !== indexable ||
      !indexRight || homeListed !== indexable || (!indexable && citySitemap.body.includes("<loc>")))
    throw new Error("Unexpected Transit robots or sitemap policy");

  // An empty object cannot pass the relay's event schema or reach Plausible.
  const expected = indexable ? 400 : 404;
  const relay = await request(origin, "/relay/e", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (relay.status !== expected)
    throw new Error(`Expected analytics relay on ${origin} to return ${expected}, got ${relay.status}`);

  if (!retiredOrigin) return;
  const path = `/${query}&ref=policy`;
  const [moved, kpis] = await Promise.all([
    request(retiredOrigin, path, { redirect: "manual" }),
    // /api/v1/kpis is answered by transit-data-proxy and bills 1 admission on a cold miss.
    pace(pacer, 1, () => request(retiredOrigin, "/api/v1/kpis", { redirect: "manual" })),
  ]);
  const location = moved.headers.get("location");
  if (![301, 302].includes(moved.status) || location !== `${origin}${path}`)
    throw new Error(
      `Expected ${retiredOrigin}${path} to redirect to the same page on ${origin}, got ${moved.status} ${location ?? "without a location"}`,
    );
  if (!/\bno-store\b/i.test(moved.headers.get("cache-control") ?? ""))
    throw new Error(`Expected the redirect from ${retiredOrigin} to be no-store`);
  // The brand site reads this data proxy route at its old address.
  if (kpis.status !== 200)
    throw new Error(`Expected ${retiredOrigin}/api/v1/kpis to return 200, got ${kpis.status}`);
}

export function report(
  env = process.env,
  execute = execFileSync,
  { throwOnFailure = true } = {},
) {
  const sha = sourceSha(env);
  const staging = env.TRANSIT_DEPLOY_TARGET === "staging";
  if (
    !/^[\w.-]+\/[\w.-]+$/.test(env.GH_REPO ?? "") ||
    !/^[a-f0-9]{40}$/.test(sha ?? "") ||
    !/^[1-9][0-9]{0,19}$/.test(env.GITHUB_RUN_ID ?? "") ||
    !/^[1-9][0-9]{0,9}$/.test(env.GITHUB_RUN_ATTEMPT ?? "")
  )
    throw new Error("Invalid deployment report identity");
  const validVersion =
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
      env.ROLLBACK_VERSION ?? "",
    );
  const rollback = staging
    ? `Staging only: ${new URL(deployTarget("production").origin).host} did not change. Fix forward on main, and do not promote this commit.`
    : validVersion
    ? `Rollback command (captured pre-deployment Worker version):\n\n\`\`\`sh\ngh workflow run rollback.yml -R ${env.GH_REPO} --ref main -f version=${env.ROLLBACK_VERSION}\n\`\`\``
    : "No pre-deployment Worker version was captured. Promote the last good commit on main to replace this one.";
  const slug = `${env.LAYOUT_SETUP_FAILURE ? "layout-setup" : "layout"}-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  const url = `https://github.com/${env.GH_REPO}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${env.GITHUB_RUN_ATTEMPT}`;
  const failed =
    env.DEPLOY_RESULT !== "success" || env.LAYOUT_RESULT !== "success";
  const setup = env.LAYOUT_SETUP_FAILURE || null;
  const body = setup
    ? `Verification could not run for SHA ${sha}.\n${setup.startsWith("Shard/step evidence unavailable:") ? "Whether layout ran could not be confirmed." : "Layout was not checked on the affected shards."}\n${setup}\nHealth checks: ${env.HEALTH_RESULT === "success" ? "passed" : env.HEALTH_RESULT === "failure" ? "failed" : "not confirmed (" + (env.HEALTH_RESULT ?? "unknown") + ")"}.\nRun: ${url}, attempt ${env.GITHUB_RUN_ATTEMPT}.`
    : `${staging ? "Staging deployment" : "Deployment"} verification for SHA ${sha}: ${env.DEPLOY_RESULT ?? "unknown"}.\nFull layout grid: ${env.LAYOUT_RESULT}.\nRun: ${url}, attempt ${env.GITHUB_RUN_ATTEMPT}.\n\n${rollback}`;
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${body}\n`);
  const helper = fileURLToPath(new URL("./alert-issue.sh", import.meta.url));
  const args = failed
    ? [
        helper,
        "fire",
        slug,
        setup
          ? `Layout verification could not run for ${sha.slice(0, 12)}`
          : `${staging ? "Staging deployment" : "Deployment"} verification failed for ${sha.slice(0, 12)}`,
        body,
      ]
    : [helper, "resolve", slug, body];
  const output = execute("bash", args, { env, encoding: "utf8" });
  const existing = failed && output.match(/issue #(\d+) already open/);
  if (existing)
    execute(
      "gh",
      ["issue", "comment", existing[1], "--repo", env.GH_REPO, "--body", body],
      { env, encoding: "utf8" },
    );
  if (failed && throwOnFailure)
    throw new Error(
      setup
        ? "Layout verification could not run; setup alert published"
        : `Post-deploy verification failed; alert published${validVersion && !staging ? " and rollback command recorded" : ""}`,
    );
}

export function reportAttempt(env = process.env, execute = execFileSync) {
  const diagnosis = ["failure", "cancelled", "timed_out"].includes(
    env.LAYOUT_RESULT,
  )
    ? setupFailureDetails(env, execute)
    : { setup: null, layoutFailure: false };
  if (diagnosis.setup && diagnosis.layoutFailure)
    report({ ...env, LAYOUT_SETUP_FAILURE: diagnosis.setup }, execute, {
      throwOnFailure: false,
    });
  return report(
    {
      ...env,
      LAYOUT_SETUP_FAILURE: diagnosis.layoutFailure ? null : diagnosis.setup,
    },
    execute,
  );
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  if (process.argv[2] === "verify")
    await verifyDeployedSha(sourceSha(process.env), fetch, {
      target: process.env.TRANSIT_DEPLOY_TARGET,
      waitForDomain: process.env.TRANSIT_WAIT_FOR_DOMAIN === "true",
    });
  else if (process.argv[2] === "address") await verifyMainAddress();
  else if (process.argv[2] === "policy") await verifySitePolicy(process.env.TRANSIT_DEPLOY_TARGET);
  else if (process.argv[2] === "smoke")
    await smoke(process.env.TRANSIT_DEPLOY_TARGET, sourceSha(process.env));
  else if (process.argv[2] === "policy-smoke")
    await verifyPolicyAndSmoke(process.env.TRANSIT_DEPLOY_TARGET, sourceSha(process.env));
  else if (process.argv[2] === "report") reportAttempt();
  else throw new Error("Expected address, verify, policy, smoke, policy-smoke, or report");
}
