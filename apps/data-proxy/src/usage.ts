import type { ProxyContext } from "./context.ts";
import { CRAWLER_HEADER, isVerifiedCrawler } from "./crawler.ts";
import { jsonMessage, noStoreJson, type HeaderRecord } from "./cors.ts";
import { isDownloadPath } from "./downloads.ts";
import { hasEngineBearer } from "./engine-auth.ts";
import { failureReasonOf, tagFailureReason, type UsageFailureReason } from "./failure-reason.ts";
import { isOpenDataPath } from "./open-data.ts";
import { QUESTIONS } from "./question-catalogue.ts";
import { serviceDate } from "./question-params.ts";
import { WARM_ROUTE_PREFIX } from "./questions.ts";
import type { R2Store, UsageDataset } from "./types.ts";
import { isRecord } from "./validate.ts";

export const USAGE_TIMEZONE = "America/Toronto";
export const USAGE_DAILY_PREFIX = "usage/v1/daily/";
export const USAGE_SUMMARY_KEY = "usage/v1/summary.json";
// Keep all 24 hours of every backfilled Toronto calendar day inside WAE's 90-day retention window.
export const USAGE_BACKFILL_DAYS = 89;
const SQL_CHUNK_DAYS = 14;
const DAY_MS = 86_400_000;

export type UsageCaller = "website" | "direct" | "internal";
export type UsageCacheTier = "edge" | "r2" | "kv" | "last-good" | "miss" | "none";
export type UsageBotFlag = "verified-bot" | "unmarked";
export type UsageStatusClass =
  | "200"
  | "204"
  | "206"
  | "304"
  | "308"
  | "400"
  | "401"
  | "404"
  | "405"
  | "409"
  | "410"
  | "4xx"
  | "503"
  | "5xx"
  // A question for the saved copy only, when none is saved: an expected answer, not a failure.
  | "not-saved"
  | "other";

export type { UsageFailureReason };

export interface ClassifiedProxyUsage {
  day: string;
  caller: UsageCaller;
  route: string;
  city: string;
  status: UsageStatusClass;
  cache: UsageCacheTier;
  bot: UsageBotFlag;
  failureReason: UsageFailureReason | "";
}

export interface UsageBreakdownRow {
  caller: string;
  route: string;
  city: string;
  status: string;
  cache: string;
  bot: string;
  requests: number;
}

export interface UsageDayTotals {
  day: string;
  requests: number;
  by_caller: Record<string, number>;
  by_route: Record<string, number>;
  by_city: Record<string, number>;
  by_status: Record<string, number>;
  by_cache: Record<string, number>;
  by_bot: Record<string, number>;
}

export interface DailyUsageReport extends UsageDayTotals {
  version: 1;
  timezone: typeof USAGE_TIMEZONE;
  generated_at: string;
  rows: UsageBreakdownRow[];
}

export interface UsageSummaryReport {
  version: 1;
  timezone: typeof USAGE_TIMEZONE;
  updated_at: string | null;
  total_requests: number;
  days: UsageDayTotals[];
}

export type RollupOutcome =
  | { status: "skipped-no-token" }
  | { status: "missing-dataset"; writtenDays: string[] }
  | { status: "up-to-date"; writtenDays: string[] }
  | { status: "updated"; writtenDays: string[] };

const torontoFormatter = new Intl.DateTimeFormat("sv-SE", { timeZone: USAGE_TIMEZONE });
const WEBSITE_HOSTS = new Set(["transitstats.ca", "yesid.dev", "transit.yesid.dev", "transit1.yesid.dev"]);
const CITY_QUESTION_ROUTES = new Set(
  [...QUESTIONS.values()].filter((q) => q.city === "path").map((q) => q.name),
);
const NETWORK_QUESTION_ROUTES = new Set(
  [...QUESTIONS.values()].filter((q) => q.city === "none").map((q) => q.name),
);

const DOWNLOAD_RE = /^\/v2\/([^/]+)\/download(?:\/([^/]+)\/([^/]+))?$/;
const OPEN_DATA_SNAPSHOT_RE = /^\/v2\/open-data\/snapshots\/[^/]+$/;
const OPEN_DATA_FILE_RE = /^\/v2\/open-data\/files\/([^/]+)\//;
const BASEMAP_RE = /^\/v2\/([^/]+)\/basemap(?:\/|$)/;
const CITY_ROUTE_RE = /^\/v2\/([^/]+)\/([^/]+)$/;
const NETWORK_ROUTE_RE = /^\/v2\/([^/]+)$/;
const LEGACY_V1_RE = /^\/(?:data\/|api\/)?v1(?:\/|$)/;
const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const DATASET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function torontoDay(date: Date = new Date()): string {
  return torontoFormatter.format(date);
}

function addIsoDays(day: string, offset: number): string {
  return new Date(serviceDate(day) + offset * DAY_MS).toISOString().slice(0, 10);
}

function isoRange(from: string, to: string): string[] {
  const start = serviceDate(from);
  const end = serviceDate(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return [];
  const days: string[] = [];
  for (let ms = start; ms <= end; ms += DAY_MS) {
    days.push(new Date(ms).toISOString().slice(0, 10));
  }
  return days;
}

function checkCity(candidate: string | undefined, publicCities: ReadonlySet<string>): string {
  if (!candidate) return "none";
  return publicCities.has(candidate) ? candidate : "unknown";
}

function headerHostname(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function classifyCaller(request: Request, pathname: string): UsageCaller {
  if (
    pathname === "/v2/admin" ||
    pathname.startsWith("/v2/admin/") ||
    pathname.startsWith(WARM_ROUTE_PREFIX) ||
    request.headers.get("user-agent") === "Transit-site-probe"
  ) {
    return "internal";
  }
  const originHost = headerHostname(request.headers.get("origin"));
  if (originHost && WEBSITE_HOSTS.has(originHost)) return "website";
  const refererHost = headerHostname(request.headers.get("referer"));
  if (refererHost && WEBSITE_HOSTS.has(refererHost)) return "website";
  if (request.headers.get("sec-fetch-site")?.toLowerCase() === "same-site") return "website";
  return "direct";
}

function classifyRouteAndCity(
  pathname: string,
  publicCities: ReadonlySet<string>,
): { route: string; city: string } {
  if (pathname === "/v2/admin/usage") return { route: "admin-usage", city: "none" };
  if (pathname === "/v2/admin/purge-record") return { route: "admin-purge", city: "none" };
  if (pathname.startsWith("/v2/admin/")) return { route: "admin-other", city: "none" };

  if (pathname.startsWith(WARM_ROUTE_PREFIX)) {
    const rest = `/v2/${pathname.slice(WARM_ROUTE_PREFIX.length)}`;
    const network = NETWORK_ROUTE_RE.exec(rest);
    if (network?.[1] && NETWORK_QUESTION_ROUTES.has(network[1])) {
      return { route: "internal-warm", city: "none" };
    }
    const cityMatch = CITY_ROUTE_RE.exec(rest);
    if (cityMatch?.[1]) {
      return { route: "internal-warm", city: checkCity(cityMatch[1], publicCities) };
    }
    return { route: "internal-warm", city: "unknown" };
  }

  if (pathname === "/api/v1/kpis") return { route: "kpis-v1", city: "none" };

  if (isDownloadPath(pathname)) {
    const match = DOWNLOAD_RE.exec(pathname);
    const city = checkCity(match?.[1], publicCities);
    const filename = match?.[3];
    if (!filename) return { route: "download-list", city };
    if (filename === "README.txt") return { route: "download-readme", city };
    return { route: "download-file", city };
  }

  if (isOpenDataPath(pathname)) {
    if (pathname === "/v2/open-data/catalog.json") return { route: "open-data-catalog", city: "none" };
    if (pathname === "/v2/open-data/catalog.ducklake") return { route: "open-data-ducklake", city: "none" };
    if (OPEN_DATA_SNAPSHOT_RE.test(pathname)) return { route: "open-data-snapshot", city: "none" };
    const file = OPEN_DATA_FILE_RE.exec(pathname);
    if (file?.[1]) return { route: "open-data-parquet", city: checkCity(file[1], publicCities) };
    return { route: "open-data-other", city: "none" };
  }

  const basemap = BASEMAP_RE.exec(pathname);
  if (basemap?.[1]) {
    return { route: "basemap", city: checkCity(basemap[1], publicCities) };
  }

  const networkQuestion = NETWORK_ROUTE_RE.exec(pathname);
  if (networkQuestion?.[1] && NETWORK_QUESTION_ROUTES.has(networkQuestion[1])) {
    return { route: networkQuestion[1], city: "none" };
  }

  const cityQuestion = CITY_ROUTE_RE.exec(pathname);
  if (cityQuestion?.[1] && cityQuestion[2] && CITY_QUESTION_ROUTES.has(cityQuestion[2])) {
    return { route: cityQuestion[2], city: checkCity(cityQuestion[1], publicCities) };
  }

  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Keep literal pathname when percent-encoding is malformed.
  }
  if (LEGACY_V1_RE.test(decoded)) {
    return { route: "retired-v1", city: "none" };
  }

  return { route: "other", city: "none" };
}

function isSavedCopyMiss(searchParams: URLSearchParams, response: Response): boolean {
  return response.status === 504 && searchParams.get("cache") === "only";
}

function classifyStatus(status: number): UsageStatusClass {
  switch (status) {
    case 200:
      return "200";
    case 204:
      return "204";
    case 206:
      return "206";
    case 304:
      return "304";
    case 308:
      return "308";
    case 400:
      return "400";
    case 401:
      return "401";
    case 404:
      return "404";
    case 405:
      return "405";
    case 409:
      return "409";
    case 410:
      return "410";
    case 503:
      return "503";
    default:
      if (status >= 400 && status < 500) return "4xx";
      if (status >= 500 && status < 600) return "5xx";
      return "other";
  }
}

function classifyCacheTier(response: Response): UsageCacheTier {
  if (response.headers.get("x-transit-answer") === "last-good") return "last-good";

  const timing = response.headers.get("server-timing") ?? "";
  const source = /(?:^|,)\s*src;desc=(edge|r2|kv|engine|tunnel|shed)\b/.exec(timing)?.[1];
  const cacheHit = response.headers.get("cache-status")?.includes("Transit; hit") === true;
  if (cacheHit) {
    if (source === "r2") return "r2";
    if (source === "kv") return "kv";
    return "edge";
  }

  const xCache = response.headers.get("x-transit-cache")?.toLowerCase();
  if (xCache === "hit") return "edge";
  if (xCache === "miss") return "miss";
  if (source !== undefined) return "miss";
  return "none";
}

// The website's own questions carry its mark; anyone else's header proves nothing.
function classifyBot(request: Request, caller: UsageCaller | undefined): UsageBotFlag {
  const marked = caller === "website" && request.headers.get(CRAWLER_HEADER) === "1";
  return marked || isVerifiedCrawler(request) ? "verified-bot" : "unmarked";
}

export function classifyProxyUsage(
  request: Request,
  response: Response,
  publicCities: ReadonlySet<string>,
  now: Date = new Date(),
  caller?: UsageCaller,
): ClassifiedProxyUsage {
  const { pathname, searchParams } = new URL(request.url);
  const { route, city } = classifyRouteAndCity(pathname, publicCities);
  return {
    day: torontoDay(now),
    caller: caller ?? classifyCaller(request, pathname),
    route,
    city,
    status: isSavedCopyMiss(searchParams, response) ? "not-saved" : classifyStatus(response.status),
    cache: classifyCacheTier(response),
    bot: classifyBot(request, caller),
    failureReason: failureReasonOf(response),
  };
}

export function recordProxyUsage(
  dataset: UsageDataset | undefined,
  request: Request,
  response: Response,
  publicCities: ReadonlySet<string>,
  now?: Date,
  caller?: UsageCaller,
): void {
  if (!dataset) return;
  try {
    const point = classifyProxyUsage(request, response, publicCities, now, caller);
    dataset.writeDataPoint({
      indexes: [`${point.day}|${point.caller}|${point.route}`],
      blobs: [
        point.day,
        point.caller,
        point.route,
        point.city,
        point.status,
        point.cache,
        point.bot,
        point.failureReason,
      ],
      doubles: [1],
    });
  } catch {
    // Analytics writes are strictly best-effort and must never delay or fail a response.
  }
}

export function dailyUsageKey(day: string): string {
  return `${USAGE_DAILY_PREFIX}${day}.json`;
}

function emptySummary(): UsageSummaryReport {
  return {
    version: 1,
    timezone: USAGE_TIMEZONE,
    updated_at: null,
    total_requests: 0,
    days: [],
  };
}

function isCountMap(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every(
    (count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0,
  );
}

function isUsageDayTotals(value: unknown): value is UsageDayTotals {
  return (
    isRecord(value) &&
    typeof value.day === "string" &&
    Number.isFinite(serviceDate(value.day)) &&
    typeof value.requests === "number" &&
    Number.isSafeInteger(value.requests) &&
    value.requests >= 0 &&
    isCountMap(value.by_caller) &&
    isCountMap(value.by_route) &&
    isCountMap(value.by_city) &&
    isCountMap(value.by_status) &&
    isCountMap(value.by_cache) &&
    isCountMap(value.by_bot)
  );
}

function parseSummaryReport(value: unknown): UsageSummaryReport {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.timezone !== USAGE_TIMEZONE ||
    (value.updated_at !== null && typeof value.updated_at !== "string") ||
    typeof value.total_requests !== "number" ||
    !Number.isSafeInteger(value.total_requests) ||
    value.total_requests < 0 ||
    !Array.isArray(value.days) ||
    !value.days.every(isUsageDayTotals)
  ) {
    throw new Error("Invalid stored proxy usage summary");
  }
  return value as unknown as UsageSummaryReport;
}

function isUsageBreakdownRow(value: unknown): value is UsageBreakdownRow {
  return (
    isRecord(value) &&
    typeof value.caller === "string" &&
    typeof value.route === "string" &&
    typeof value.city === "string" &&
    typeof value.status === "string" &&
    typeof value.cache === "string" &&
    typeof value.bot === "string" &&
    typeof value.requests === "number" &&
    Number.isSafeInteger(value.requests) &&
    value.requests >= 0
  );
}

function parseDailyReport(value: unknown): DailyUsageReport {
  if (
    !isUsageDayTotals(value) ||
    !isRecord(value) ||
    value.version !== 1 ||
    value.timezone !== USAGE_TIMEZONE ||
    typeof value.generated_at !== "string" ||
    !Array.isArray(value.rows) ||
    !value.rows.every(isUsageBreakdownRow)
  ) {
    throw new Error("Invalid stored daily proxy usage report");
  }
  return value as unknown as DailyUsageReport;
}

function addCount(map: Record<string, number>, key: string, amount: number): void {
  map[key] = (map[key] ?? 0) + amount;
}

function sortRecord(map: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(map).sort(([a, left], [b, right]) => right - left || a.localeCompare(b)),
  );
}

function buildDailyReport(
  day: string,
  rows: UsageBreakdownRow[],
  generatedAt: string,
): DailyUsageReport {
  const byCaller: Record<string, number> = {};
  const byRoute: Record<string, number> = {};
  const byCity: Record<string, number> = {};
  const byStatus: Record<string, number> = {};
  const byCache: Record<string, number> = {};
  const byBot: Record<string, number> = {};
  let total = 0;

  const sortedRows = [...rows].sort((a, b) =>
    b.requests - a.requests ||
    a.caller.localeCompare(b.caller) ||
    a.route.localeCompare(b.route) ||
    a.city.localeCompare(b.city) ||
    a.status.localeCompare(b.status) ||
    a.cache.localeCompare(b.cache) ||
    a.bot.localeCompare(b.bot));

  for (const row of sortedRows) {
    total += row.requests;
    addCount(byCaller, row.caller, row.requests);
    addCount(byRoute, row.route, row.requests);
    addCount(byCity, row.city, row.requests);
    addCount(byStatus, row.status, row.requests);
    addCount(byCache, row.cache, row.requests);
    addCount(byBot, row.bot, row.requests);
  }

  return {
    version: 1,
    day,
    timezone: USAGE_TIMEZONE,
    generated_at: generatedAt,
    requests: total,
    by_caller: sortRecord(byCaller),
    by_route: sortRecord(byRoute),
    by_city: sortRecord(byCity),
    by_status: sortRecord(byStatus),
    by_cache: sortRecord(byCache),
    by_bot: sortRecord(byBot),
    rows: sortedRows,
  };
}

function toDayTotals(report: DailyUsageReport): UsageDayTotals {
  return {
    day: report.day,
    requests: report.requests,
    by_caller: report.by_caller,
    by_route: report.by_route,
    by_city: report.by_city,
    by_status: report.by_status,
    by_cache: report.by_cache,
    by_bot: report.by_bot,
  };
}

interface SqlDayRow extends UsageBreakdownRow {
  day: string;
}

interface SqlAccess {
  accountId: string;
  token: string;
}

function postUsageSql(
  ctx: Pick<ProxyContext, "fetch">,
  { accountId, token }: SqlAccess,
  sql: string,
): Promise<Response> {
  return ctx.fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "text/plain; charset=utf-8",
      },
      body: sql,
      // Workers reject "error". "manual" returns a 3xx as a failed response, so the token is
      // never forwarded.
      redirect: "manual",
    },
  );
}

// A "missing table" answer is believed only when the same token and account can list the tables
// and the dataset is not among them. Anything else is a configuration fault and must throw.
async function assertDatasetNotCreated(
  ctx: Pick<ProxyContext, "fetch">,
  access: SqlAccess,
  dataset: string,
  queryStatus: number,
): Promise<void> {
  const failure = `Analytics Engine SQL query failed with HTTP ${queryStatus} (${dataset} missing`;
  const response = await postUsageSql(ctx, access, "SHOW TABLES FORMAT JSON");
  if (!response.ok) throw new Error(`${failure}; SHOW TABLES failed with HTTP ${response.status})`);
  const payload: unknown = await response.json();
  if (!isRecord(payload) || !Array.isArray(payload.data) || !payload.data.every(isRecord)) {
    throw new Error(`${failure}; SHOW TABLES response is invalid)`);
  }
  if (payload.data.some((row) => Object.values(row).includes(dataset))) {
    throw new Error(`${failure}; SHOW TABLES lists it)`);
  }
}

// Returns null when Analytics Engine has not created the dataset yet.
async function queryUsageRange(
  ctx: Pick<ProxyContext, "fetch">,
  {
    accountId,
    dataset,
    token,
    fromDay,
    toDay,
    allowMissingDataset,
  }: {
    accountId: string;
    dataset: string;
    token: string;
    fromDay: string;
    toDay: string;
    allowMissingDataset: boolean;
  },
): Promise<SqlDayRow[] | null> {
  if (!ACCOUNT_ID_RE.test(accountId)) throw new Error("Invalid Cloudflare account id");
  if (!DATASET_NAME_RE.test(dataset)) throw new Error("Invalid Analytics Engine dataset name");
  if (!Number.isFinite(serviceDate(fromDay)) || !Number.isFinite(serviceDate(toDay))) {
    throw new Error("Invalid usage date range");
  }

  const sql = [
    "SELECT",
    "  blob1 AS day,",
    "  blob2 AS caller,",
    "  blob3 AS route,",
    "  blob4 AS city,",
    "  blob5 AS status,",
    "  blob6 AS cache,",
    "  blob7 AS bot,",
    "  SUM(_sample_interval) AS requests",
    `FROM ${dataset}`,
    "WHERE timestamp >= NOW() - INTERVAL '90' DAY",
    `  AND blob1 >= '${fromDay}'`,
    `  AND blob1 <= '${toDay}'`,
    "GROUP BY day, caller, route, city, status, cache, bot",
    "ORDER BY day ASC",
    "FORMAT JSON",
  ].join("\n");

  const response = await postUsageSql(ctx, { accountId, token }, sql);

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (
      allowMissingDataset &&
      response.status >= 400 &&
      (response.status === 404 || /unknown table|does(?:n't| not) exist/i.test(detail))
    ) {
      await assertDatasetNotCreated(ctx, { accountId, token }, dataset, response.status);
      console.warn(
        `Proxy usage rollup: dataset ${dataset} does not exist yet ` +
          `(query HTTP ${response.status}, not listed by SHOW TABLES)`,
      );
      return null;
    }
    throw new Error(`Analytics Engine SQL query failed with HTTP ${response.status}`);
  }

  const payload: unknown = await response.json();
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error("Invalid Analytics Engine SQL response");
  }

  const rows: SqlDayRow[] = [];
  for (const item of payload.data) {
    if (!isRecord(item)) throw new Error("Invalid Analytics Engine SQL row");
    const day = typeof item.day === "string" ? item.day : "";
    const caller = typeof item.caller === "string" && item.caller ? item.caller : "unknown";
    const route = typeof item.route === "string" && item.route ? item.route : "other";
    const city = typeof item.city === "string" && item.city ? item.city : "none";
    const status = typeof item.status === "string" && item.status ? item.status : "other";
    const cache = typeof item.cache === "string" && item.cache ? item.cache : "none";
    const bot = typeof item.bot === "string" && item.bot ? item.bot : "unmarked";
    const rawRequests = Number(item.requests);
    if (!Number.isFinite(serviceDate(day)) || !Number.isFinite(rawRequests) || rawRequests < 0) {
      throw new Error("Invalid Analytics Engine SQL row values");
    }
    const requests = Math.round(rawRequests);
    if (requests > 0) {
      rows.push({ day, caller, route, city, status, cache, bot, requests });
    }
  }
  return rows;
}

async function readStoredSummary(bucket: R2Store): Promise<UsageSummaryReport | null> {
  const object = await bucket.get(USAGE_SUMMARY_KEY);
  if (!object) return null;
  return parseSummaryReport(await object.json());
}

async function readStoredDaily(bucket: R2Store, day: string): Promise<DailyUsageReport | null> {
  const object = await bucket.get(dailyUsageKey(day));
  if (!object) return null;
  return parseDailyReport(await object.json());
}

export async function rollupProxyUsage(
  ctx: Pick<ProxyContext, "env" | "fetch">,
  { now = new Date() }: { now?: Date } = {},
): Promise<RollupOutcome> {
  const token = ctx.env.TRANSIT1_ANALYTICS_READ_TOKEN?.trim();
  if (!token) return { status: "skipped-no-token" };

  const bucket = ctx.env.QUESTION_ANSWERS;
  if (!bucket) throw new Error("QUESTION_ANSWERS bucket is not configured");
  const accountId = ctx.env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "";
  const dataset = ctx.env.PROXY_USAGE_DATASET?.trim() ?? "";

  const today = torontoDay(now);
  const yesterday = addIsoDays(today, -1);
  const windowStart = addIsoDays(today, -USAGE_BACKFILL_DAYS);

  const existingSummary = await readStoredSummary(bucket);
  const byDay = new Map<string, UsageDayTotals>(
    (existingSummary?.days ?? []).map((entry) => [entry.day, entry]),
  );
  const existingFirstDay = [...byDay.keys()].sort()[0] ?? null;
  // WAE timestamps are set at ingestion time, so once a first active day is recorded, no earlier
  // day can appear later; scanning from max(windowStart, existingFirstDay) avoids re-querying
  // pre-launch days every morning while still filling any gap inside the 90-day window.
  const scanStart = existingFirstDay && existingFirstDay > windowStart ? existingFirstDay : windowStart;

  const missingDays = isoRange(scanStart, yesterday).filter((day) => !byDay.has(day));
  if (missingDays.length === 0) {
    return { status: "up-to-date", writtenDays: [] };
  }

  const rowsByDay = new Map<string, UsageBreakdownRow[]>();
  const firstMissing = missingDays[0]!;
  const lastMissing = missingDays[missingDays.length - 1]!;
  const fullSpan = isoRange(firstMissing, lastMissing);

  for (let offset = 0; offset < fullSpan.length; offset += SQL_CHUNK_DAYS) {
    const chunkStart = fullSpan[offset]!;
    const chunkEnd = fullSpan[Math.min(offset + SQL_CHUNK_DAYS - 1, fullSpan.length - 1)]!;
    const rows = await queryUsageRange(ctx, {
      accountId,
      dataset,
      token,
      fromDay: chunkStart,
      toDay: chunkEnd,
      allowMissingDataset: existingSummary === null,
    });
    if (rows === null) return { status: "missing-dataset", writtenDays: [] };
    for (const { day, ...rest } of rows) {
      let bucketRows = rowsByDay.get(day);
      if (!bucketRows) {
        bucketRows = [];
        rowsByDay.set(day, bucketRows);
      }
      bucketRows.push(rest);
    }
  }

  const observedDays = [...byDay.keys(), ...rowsByDay.keys()].sort();
  const earliestActiveDay = observedDays[0] ?? null;
  if (!earliestActiveDay) {
    return { status: "up-to-date", writtenDays: [] };
  }

  const generatedAt = now.toISOString().replace(/\.\d{3}Z$/, "Z");
  const writtenDays: string[] = [];

  for (const day of missingDays) {
    if (day < earliestActiveDay) continue;
    // Reuse an already-written daily object if an earlier run stopped before updating summary.json.
    const existingDaily = await readStoredDaily(bucket, day);
    if (existingDaily) {
      byDay.set(day, toDayTotals(existingDaily));
      writtenDays.push(day);
      continue;
    }
    const report = buildDailyReport(day, rowsByDay.get(day) ?? [], generatedAt);
    await bucket.put(dailyUsageKey(day), JSON.stringify(report), {
      httpMetadata: { contentType: "application/json" },
    });
    byDay.set(day, toDayTotals(report));
    writtenDays.push(day);
  }

  if (writtenDays.length === 0) {
    return { status: "up-to-date", writtenDays: [] };
  }

  const mergedDays = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const totalRequests = mergedDays.reduce((sum, entry) => sum + entry.requests, 0);
  const summary: UsageSummaryReport = {
    version: 1,
    timezone: USAGE_TIMEZONE,
    updated_at: generatedAt,
    total_requests: totalRequests,
    days: mergedDays,
  };

  await bucket.put(USAGE_SUMMARY_KEY, JSON.stringify(summary), {
    httpMetadata: { contentType: "application/json" },
  });

  return { status: "updated", writtenDays };
}

export async function serveAdminUsage(
  request: Request,
  ctx: ProxyContext,
): Promise<Response> {
  const errorReply = (status: number, text: string, headers: HeaderRecord = {}): Response =>
    jsonMessage(status, text, { headers, cors: false });

  if (request.method !== "GET") return errorReply(405, "use GET", { allow: "GET" });
  if (!await hasEngineBearer(request, ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN)) {
    return errorReply(401, "unauthorized");
  }

  const { searchParams } = new URL(request.url);
  let requestedDay: string | null = null;
  if (searchParams.size > 0) {
    const day = searchParams.get("day");
    if (searchParams.size !== 1 || !day || !Number.isFinite(serviceDate(day))) {
      return errorReply(400, "provide no parameters or ?day=YYYY-MM-DD");
    }
    requestedDay = day;
  }

  const bucket = ctx.env.QUESTION_ANSWERS;
  if (!bucket) return tagFailureReason(errorReply(503, "shared answer cache unavailable"), "storage");

  try {
    if (requestedDay) {
      const daily = await readStoredDaily(bucket, requestedDay);
      if (!daily) return errorReply(404, "usage day not found");
      return noStoreJson(daily, { status: 200, cors: false });
    }
    const summary = (await readStoredSummary(bucket)) ?? emptySummary();
    return noStoreJson(summary, { status: 200, cors: false });
  } catch {
    return tagFailureReason(errorReply(503, "shared answer cache unavailable"), "storage");
  }
}
