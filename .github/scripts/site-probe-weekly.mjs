import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { WEB_ORIGIN } from "../../apps/data-proxy/scripts/probe-v2.mjs";
import { DEPLOY_TARGETS } from "./deploy-scope.mjs";

export const WEEKLY_CRON = "37 10 * * 1";
const TRANSIT_PAGES = ["/", "/fr", "/status", "/fr/status", "/map", "/fr/map"];
// yesid.dev pages can link to the product on either address: the old one redirects to the main one.
const RETIRED_HOST = new URL(DEPLOY_TARGETS.production.retiredOrigin).host;
export const PRODUCT_HOSTS = [new URL(WEB_ORIGIN).host, RETIRED_HOST];

/** @typedef {(...args: string[]) => unknown} Alert */
/** @typedef {{url: string, status?: {code?: number, text?: string}}} LinkEntry */
/** @typedef {{successful?: number, error_map?: Record<string, LinkEntry[]>, timeout_map?: Record<string, LinkEntry[]>}} LinkReport */

/** @param {Record<string, string | undefined>} env @param {string | undefined} schedule */
export function weeklyAllowed(env, schedule) {
  return (
    env.GITHUB_RUN_ATTEMPT === "1" &&
    ((env.GITHUB_EVENT_NAME === "schedule" && schedule === WEEKLY_CRON) ||
      (env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
        env.LINK_CHECK === "true"))
  );
}

// Bounded urlset, never Transit's 17k-entry sitemap. Fail closed on format/growth.
/** @param {string} xml */
export function sitemapPages(xml) {
  if (
    !/<urlset[\s>]/.test(xml) ||
    !/<\/urlset>\s*$/.test(xml) ||
    /<sitemapindex[\s>]/.test(xml)
  )
    throw new Error("expected complete urlset");
  const pages = [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((m) =>
    m[1].replaceAll("&amp;", "&"),
  );
  if (
    !pages.length ||
    pages.length > 200 ||
    pages.length !== [...xml.matchAll(/<loc\b/g)].length
  )
    throw new Error("sitemap page budget or incomplete entries");
  for (const page of pages) {
    const url = new URL(page);
    if (url.origin !== "https://yesid.dev" || url.username || url.password)
      throw new Error("unexpected sitemap host");
  }
  return [...new Set(pages)];
}

// The public site challenges visitors outside Canada; Transit's own checks pass by this name.
const PROBE_USER_AGENT = "Transit-site-probe";

/** @param {string[]} pages @param {string[]} targetHosts */
export function linkArguments(pages, targetHosts) {
  return [
    "--no-progress",
    "--user-agent",
    PROBE_USER_AGENT,
    "--format",
    "json",
    "--max-concurrency",
    "2",
    "--max-retries",
    "0",
    "--timeout",
    "15",
    "--max-redirects",
    "0",
    "--exclude-all-private",
    "--include",
    `^https://(?:${targetHosts.join("|").replaceAll(".", "\\.")})(?:/|$)`,
    ...pages,
  ];
}

/** @param {string} raw */
function publicLocation(raw) {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    !["yesid.dev", ...PRODUCT_HOSTS].includes(url.host)
  )
    throw new Error("unexpected report URL");
  return `${url.origin}${url.pathname}`;
}

/** @param {LinkReport} report */
function reportFailures(report) {
  try {
    return [
      ...new Set(
        [report.error_map, report.timeout_map].flatMap((map) =>
          Object.entries(map ?? {}).flatMap(([source, errors]) =>
            errors.map(
              (error) =>
                `${publicLocation(source)} -> ${publicLocation(error.url)}`,
            ),
          ),
        ),
      ),
    ].slice(0, 20);
  } catch {
    return [];
  }
}

/** @param {string | Buffer | undefined} stdout */
export function linkFailures(stdout) {
  try {
    /** @type {LinkReport} */
    const report = JSON.parse(stdout?.toString() ?? "");
    return reportFailures(report);
  } catch {
    return [];
  }
}

/** @param {LinkEntry} error */
function isRedirectFailure(error) {
  const code = error?.status?.code;
  return (
    typeof code === "number" &&
    Number.isInteger(code) &&
    code >= 300 &&
    code < 400 &&
    code !== 304 &&
    code !== 305
  );
}

/** @param {unknown} error @returns {LinkReport | null} */
function parseExit2Report(error) {
  if (
    !error ||
    typeof error !== "object" ||
    !("code" in error) ||
    error.code !== 2 ||
    ("signal" in error && error.signal) ||
    !("stdout" in error) ||
    (typeof error.stdout !== "string" && !Buffer.isBuffer(error.stdout))
  )
    return null;
  try {
    const parsed = JSON.parse(error.stdout.toString());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * One answer, and where it redirects to if it does. Redirects are never followed here.
 * @param {URL} url
 * @param {typeof fetch} fetchFn
 * @returns {Promise<{status: number, location?: URL}>}
 */
async function visit(url, fetchFn) {
  const response = await fetchFn(url.href, {
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: { "user-agent": PROBE_USER_AGENT },
  });
  const { status } = response;
  const location = response.headers.get("location")?.trim();
  await Promise.resolve(response.body?.cancel?.()).catch(() => {});
  const redirects =
    status >= 300 && status < 400 && status !== 304 && status !== 305;
  return redirects && location
    ? { status, location: new URL(location, url) }
    : { status };
}

/** @param {URL} url */
const page = (url) => `${url.origin}${url.pathname}${url.search}`;

/** The same page with nothing lost: at most more parameters, such as the nearest city. @param {URL} from @param {URL} to */
const onlyAddsParameters = (from, to) =>
  from.pathname === to.pathname &&
  [...from.searchParams].every(([name, value]) =>
    to.searchParams.getAll(name).includes(value),
  );

/**
 * A linked page may redirect once on its own address, and must then answer 200. A link to the
 * product's retired address may first move to the same page on the main one, whose own redirect
 * may then only add parameters.
 * @param {string} rawUrl
 * @param {string[]} targetHosts
 * @param {typeof fetch} fetchFn
 * @returns {Promise<{source: string, target: string, queryChanged: boolean} | null>}
 */
async function checkAllowedRedirect(rawUrl, targetHosts, fetchFn) {
  try {
    const source = new URL(rawUrl);
    if (
      !targetHosts.some((host) => source.origin === `https://${host}`) ||
      source.username ||
      source.password
    )
      return null;

    let target = source;
    let answer = await visit(target, fetchFn);
    if (
      source.host === RETIRED_HOST &&
      answer.location?.href === `${WEB_ORIGIN}${source.pathname}${source.search}`
    ) {
      target = answer.location;
      answer = await visit(target, fetchFn);
    }
    if (answer.location) {
      const next = answer.location;
      if (
        next.origin !== target.origin ||
        next.username ||
        next.password ||
        page(next) === page(target) ||
        (target !== source && !onlyAddsParameters(target, next))
      )
        return null;
      target = next;
      answer = await visit(target, fetchFn);
    }
    if (target === source || answer.status !== 200) return null;
    return {
      source: publicLocation(source.href),
      target: publicLocation(target.href),
      queryChanged: target.search !== source.search,
    };
  } catch {
    return null;
  }
}

/**
 * @param {LinkReport} report
 * @param {string[]} targetHosts
 * @param {typeof fetch} fetchFn
 * @param {(value: unknown) => void} log
 */
async function filterAllowedRedirects(report, targetHosts, fetchFn, log) {
  /** @type {Map<string, {source: string, target: string, queryChanged: boolean} | null>} */
  const checked = new Map();
  /** @type {Record<string, LinkEntry[]>} */
  const remainingErrors = {};
  let verified = 0;
  let unverified = 0;

  for (const [source, errors] of Object.entries(report.error_map ?? {})) {
    if (!Array.isArray(errors)) {
      unverified++;
      continue;
    }
    const kept = [];
    for (const error of errors) {
      if (typeof error?.url === "string" && isRedirectFailure(error)) {
        let allowed = checked.get(error.url);
        if (allowed === undefined) {
          allowed = await checkAllowedRedirect(
            error.url,
            targetHosts,
            fetchFn,
          );
          checked.set(error.url, allowed);
          if (allowed) log({ acceptedRedirect: allowed });
        }
        if (allowed) {
          verified++;
          continue;
        }
      }
      unverified++;
      kept.push(error);
    }
    if (kept.length) remainingErrors[source] = kept;
  }

  const timeouts = Object.values(report.timeout_map ?? {}).reduce(
    (sum, entries) => sum + (Array.isArray(entries) ? entries.length : 1),
    0,
  );

  return {
    verified,
    hasRemainingFailures: unverified > 0 || timeouts > 0,
    filteredReport: {
      ...report,
      error_map: remainingErrors,
    },
  };
}

/** @param {unknown} error */
function lycheeFailureReason(error) {
  if (!error || typeof error !== "object")
    return "lychee failed without process status";
  const reasons = [];
  if ("code" in error) {
    if (typeof error.code === "number" && Number.isInteger(error.code))
      reasons.push(`exit ${error.code}`);
    else if (
      typeof error.code === "string" &&
      /^[A-Z][A-Z0-9_]{0,31}$/.test(error.code)
    )
      reasons.push(error.code);
  }
  if (
    "signal" in error &&
    typeof error.signal === "string" &&
    /^SIG[A-Z0-9]{1,20}$/.test(error.signal)
  )
    reasons.push(`signal ${error.signal}`);
  // Only extract parser metadata, never arbitrary stderr, command text or page bodies.
  if (
    "code" in error &&
    error.code === 2 &&
    "stderr" in error &&
    (typeof error.stderr === "string" || Buffer.isBuffer(error.stderr))
  ) {
    const line =
      error.stderr
        .toString()
        .slice(0, 8192)
        .split(/\r?\n/)
        .find((value) => value.startsWith("error:")) ?? "";
    const option = line.match(/--[a-z][a-z0-9-]*/)?.[0];
    if (line.includes("unexpected argument"))
      reasons.push(`unexpected argument${option ? ` ${option}` : ""}`);
    else if (/invalid value|value is required|requires a value/.test(line))
      reasons.push(`invalid argument value${option ? ` for ${option}` : ""}`);
  }
  if (error instanceof SyntaxError) reasons.push("invalid lychee JSON report");
  if (error instanceof Error && error.name === "NoCrossSiteLinksError")
    reasons.push("no cross-site links found");
  return (reasons.join("; ") || "lychee failed without process status").slice(
    0,
    240,
  );
}

/** @param {{fetchFn?: typeof fetch, run?: (file: string, args: string[], options: {timeout: number, maxBuffer: number, windowsHide: boolean}) => Promise<{stdout: string | Buffer}>, alert: Alert, log?: (value: unknown) => void}} options */
export async function probeLinks({
  fetchFn = fetch,
  run = promisify(execFile),
  alert,
  log = (value) => console.log(JSON.stringify(value)),
}) {
  const failures = [];
  /** @type {string[]} */
  let pages = [];
  try {
    const response = await fetchFn("https://yesid.dev/sitemap.xml", {
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 200) throw new Error("sitemap unavailable");
    pages = sitemapPages(await response.text());
  } catch {
    failures.push("yesid.dev sitemap could not be read completely");
  }
  if (pages.length) {
    /** @type {[string[], string[]][]} */
    const directions = [
      [pages, PRODUCT_HOSTS],
      [TRANSIT_PAGES.map((p) => `${WEB_ORIGIN}${p}`), ["yesid.dev"]],
    ];
    for (const [sources, hosts] of directions) {
      const target = hosts.join(" or ");
      try {
        /** @type {LinkReport} */
        let report;
        /** @type {unknown} */
        let runError;
        try {
          const { stdout } = await run(
            "lychee",
            linkArguments(sources, hosts),
            {
              timeout: 240_000,
              maxBuffer: 16 * 1024 * 1024,
              windowsHide: true,
            },
          );
          report = JSON.parse(stdout.toString());
        } catch (error) {
          const parsed = parseExit2Report(error);
          if (!parsed) throw error;
          report = parsed;
          runError = error;
        }
        const redirectCheck = runError
          ? await filterAllowedRedirects(report, hosts, fetchFn, log)
          : {
              verified: 0,
              hasRemainingFailures: false,
              filteredReport: report,
            };
        if (
          runError &&
          (redirectCheck.hasRemainingFailures || !redirectCheck.verified)
        ) {
          const details = reportFailures(redirectCheck.filteredReport);
          const reason = lycheeFailureReason(runError);
          log({ linkCheckFailure: { linksTo: target, reason } });
          failures.push(
            `links to ${target} failed (${reason})${details.length ? `:\n${details.join("\n")}` : ""}`,
          );
          continue;
        }
        const successful =
          (typeof report.successful === "number" ? report.successful : 0) +
          redirectCheck.verified;
        if (!(successful > 0)) {
          const error = new Error("no cross-site links checked");
          error.name = "NoCrossSiteLinksError";
          throw error;
        }
        log({
          linksTo: target,
          sources: sources.length,
          successful,
        });
      } catch (error) {
        const stdout =
          error &&
          typeof error === "object" &&
          "stdout" in error &&
          (typeof error.stdout === "string" || Buffer.isBuffer(error.stdout))
            ? error.stdout
            : undefined;
        const details = linkFailures(stdout);
        const reason = lycheeFailureReason(error);
        log({ linkCheckFailure: { linksTo: target, reason } });
        failures.push(
          `links to ${target} failed (${reason})${details.length ? `:\n${details.join("\n")}` : ""}`,
        );
      }
    }
  }
  await alert(
    ...(failures.length
      ? [
          "fire",
          "cross-site-links",
          "[alert] Cross-site links failed",
          `${failures.join("\n")}\nRun: ${runUrl()}`,
        ]
      : [
          "resolve",
          "cross-site-links",
          `Cross-site links recovered (${pages.length} yesid.dev pages). Run: ${runUrl()}`,
        ]),
  );
  return failures.length ? 1 : 0;
}

function runUrl() {
  return `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${process.env.GITHUB_REPOSITORY ?? "yesid-dev/transit"}/actions/runs/${process.env.GITHUB_RUN_ID ?? "local"}`;
}
