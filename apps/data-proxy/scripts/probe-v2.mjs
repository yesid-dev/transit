import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const DATA_ORIGIN = "https://data.yesid.dev";
export const WEB_ORIGIN = "https://transitstats.ca";

const REQUEST_TIMEOUT_MS = 15_000;
const MIN_RETRY_RESPONSE_MARGIN_MS = 1_000;
export const PACE_WINDOW_MS = 60_000;
// Stay under QUESTION_LIMIT (100 admissions / 60 s per visitor IP): 10 burst + floor(60_000 / 850)
// = at most 80 admitted requests in any 60 s window, leaving 20 admissions (17 s at 850 ms/req)
// for SSR/sitemap latency compression and Cloudflare rate-limiter window alignment.
export const PACE_BURST = 10;
export const PACE_INTERVAL_MS = 850;
export const PACE_WINDOW_LIMIT = PACE_BURST + Math.floor(PACE_WINDOW_MS / PACE_INTERVAL_MS);
// Worst-case cold Overview SSR admissions when nothing is kept:
// - Recorded city: /v2/cities (1) + /schedule-index (1) + optional /data-health when
//   source_date_required is true (1) + 6 Overview Record questions (screenQuestions.ts) = 9.
// - First-day city (record_through: null, redirect: follow): hop 1 /v2/cities + speculative
//   /schedule-index before 307 to frameMode=live (2), plus hop 2 /v2/cities + /schedule-index (2)
//   and up to 6 Overview Record questions when record_from <= yesterday before the first build = 10.
export const RECORDED_PAGE_ADMISSION_COST = 9;
export const FIRST_DAY_PAGE_ADMISSION_COST = 10;
const MAX_ADMITTED_CONCURRENCY = 20;
const MAX_PMTILES_CONCURRENCY = 14;

/**
 * The names a page of the website may give itself; a served page holds one of them.
 * Drop "Transit" once production serves the build named transitstats.ca: until then this check also
 * runs against the build before it. The word is ordinary English too, so on its own it proves little.
 */
export const SITE_NAMES = ["transitstats.ca", "Transit"];
export const RECORD_ROTATION_COUNT = 5;
export const ROTATION_WINDOW_MS = 15 * 60_000;

// Worst-case cold admissions of the sitemap files on an indexable host (production): the index reads
// /v2/cities only, a city file reads /v2/cities and that city's /schedule-index.
export const SITEMAP_INDEX_ADMISSION_COST = 1;
export const CITY_SITEMAP_ADMISSION_COST = 2;

/** @typedef {{ acquire: (cost?: number, options?: { priority?: boolean }) => Promise<void> | undefined }} RequestPacer */

/**
 * Pace admitted requests so concurrent checks and back-to-back runs never trip QUESTION_LIMIT.
 * Returns undefined synchronously when capacity is immediately available, or a Promise when waiting is needed.
 * A cost within `burst` fits once `burst - cost` slots remain; a cost above `burst` waits until the
 * pacer is idle and always charges its full cost to `nextSlot`, never clamped.
 * @param {{ burst?: number; intervalMs?: number; now?: () => number; wait?: (ms: number) => Promise<unknown> }} [options]
 * @returns {RequestPacer}
 */
export function createPacer({
  burst = PACE_BURST,
  intervalMs = PACE_INTERVAL_MS,
  now = Date.now,
  wait = delay,
} = {}) {
  let nextSlot = -Infinity;
  let running = false;
  /** @type {Array<{ cost: number; resolve: () => void }>} */
  const queue = [];

  function waitFor(cost, current) {
    const headroom = Math.max(0, burst - cost);
    return Math.max(0, Math.ceil(nextSlot - headroom * intervalMs - current));
  }

  async function drain() {
    running = true;
    try {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        const waitMs = waitFor(item.cost, now());
        if (waitMs > 0) await wait(waitMs);
        const current = now();
        nextSlot = Math.max(nextSlot, current) + item.cost * intervalMs;
        item.resolve();
      }
    } finally {
      running = false;
    }
  }

  return {
    /** @param {number} [cost] @param {{ priority?: boolean }} [options] */
    acquire(cost = 1, { priority = false } = {}) {
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) {
        throw new RangeError(`Pacer cost must be a positive finite number, got ${cost}`);
      }
      const units = Math.ceil(cost);
      if (!running && queue.length === 0) {
        const current = now();
        if (waitFor(units, current) === 0) {
          nextSlot = Math.max(nextSlot, current) + units * intervalMs;
          return undefined;
        }
      }
      return new Promise((resolve) => {
        const entry = { cost: units, resolve };
        if (priority) queue.unshift(entry);
        else queue.push(entry);
        if (!running) void drain();
      });
    },
  };
}

function createPool(limit) {
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];
  return async function run(task) {
    if (active >= limit) {
      await new Promise((resolve) => waiting.push(resolve));
    }
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiting.shift()?.();
    }
  };
}

/**
 * Pick a deterministic slice of eligible cities for per-city Record and dated-download checks.
 * Always includes the default city when eligible and steps through the remaining cities by run
 * slot (or 15-minute clock window when no run slot is supplied).
 * @param {string[]} eligibleIds
 * @param {string | undefined} defaultId
 * @param {number} timeMs
 * @param {number} [limit]
 * @param {number} [rotationSlot]
 */
export function selectHistoricalCities(
  eligibleIds,
  defaultId,
  timeMs,
  limit = RECORD_ROTATION_COUNT,
  rotationSlot = undefined,
) {
  if (!(limit < eligibleIds.length)) return new Set(eligibleIds);
  const selected = new Set();
  const hasDefault = typeof defaultId === "string" && eligibleIds.includes(defaultId);
  if (hasDefault) selected.add(defaultId);
  const pool = hasDefault ? eligibleIds.filter((id) => id !== defaultId) : eligibleIds;
  const slots = limit - selected.size;
  if (slots <= 0 || pool.length === 0) return selected;
  const batches = Math.ceil(pool.length / slots);
  const slot = Number.isInteger(rotationSlot) && rotationSlot >= 0
    ? rotationSlot
    : Math.floor(Math.max(0, timeMs) / ROTATION_WINDOW_MS);
  const offset = (slot % batches) * slots;
  for (let i = 0; i < slots && i < pool.length; i += 1) {
    selected.add(pool[(offset + i) % pool.length]);
  }
  return selected;
}

function errorReason(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "network";
}

function statusReason(response) {
  if (response.status === 503 && response.headers.has("retry-after")) return "busy";
  return Number.isInteger(response.status) ? `HTTP ${response.status}` : "network";
}

async function request(fetchFn, url, headers = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  return fetchFn(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))),
    headers: { "user-agent": "Transit-site-probe", ...headers },
  });
}

async function readJson(fetchFn, url, { headers, allowStale = false, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await request(fetchFn, url, headers, timeoutMs);
  } catch (error) {
    return { ok: false, reason: errorReason(error) };
  }
  const retryAfter = response.headers.get("retry-after");
  if (response.status === 503 && retryAfter !== null) {
    await response.body?.cancel();
    return { ok: false, reason: "busy", retryAfter };
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    return { ok: false, reason: statusReason(response) };
  }
  if (response.headers.get("x-transit-answer") === "last-good") {
    await response.body?.cancel();
    return { ok: false, reason: "last-good" };
  }
  let body;
  try {
    body = await response.json();
  } catch (error) {
    return { ok: false, reason: error?.name === "TimeoutError" || error?.name === "AbortError" ? "timeout" : "shape" };
  }
  if (!allowStale && body?.stale === true) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, body };
}

/** @param {RequestPacer} pacer @param {number} [cost] @param {{ priority?: boolean }} [options] */
async function acquire(pacer, cost = 1, options) {
  const gate = pacer.acquire(cost, options);
  if (gate) await gate;
}

async function readRecordJson(fetchFn, url, { now, wait, pacer }) {
  await acquire(pacer);
  const deadline = now() + REQUEST_TIMEOUT_MS;
  const first = await readJson(fetchFn, url, { timeoutMs: REQUEST_TIMEOUT_MS });
  if (first.ok || first.reason !== "busy") return first;

  const retryHeader = first.retryAfter?.trim() ?? "";
  if (!/^\d+$/.test(retryHeader)) return first;
  const retryMs = Number(retryHeader) * 1_000;
  // Honour one Retry-After only if it fits inside the fixed Record check budget.
  if (retryMs + MIN_RETRY_RESPONSE_MARGIN_MS >= deadline - now()) return first;

  await wait(retryMs);
  await acquire(pacer, 1, { priority: true });
  const remainingMs = deadline - now();
  if (remainingMs <= 0) return { ok: false, reason: "busy" };
  return readJson(fetchFn, url, { timeoutMs: remainingMs });
}

async function check(label, run) {
  try {
    const reason = await run();
    return reason ? `${label} failed (${reason})` : null;
  } catch (error) {
    // Do not expose response content, redirect targets, or exceptions.
    return `${label} failed (${errorReason(error)})`;
  }
}

const SOURCE_FAILURES = new Set(["source_unreadable", "source_unreachable"]);
// Keep aligned with LIVE_BACKOFF_SECONDS (150 s) in apps/db/src/transit_ops/raw_capture.py
// and SOURCE_RETRY_S (330 s) in apps/web/src/lib/live/feedHealth.ts.
// Arithmetic: 150 s backoff ceiling + up to 120 s of serial timeouts across a city's
// realtime feeds (20 s download deadline, 5 s socket timeout) + 20 s publisher re-check
// + 5 s edge cache = 295 to 300 s, leaving >= 30 s margin under 330 s (+ 5 s grace here).
const SOURCE_RETRY_MS = 330_000;

/**
 * Whether a stale feed is the source's gap: the last attempt failed on the source's side,
 * and the source is still being asked. An attempt older than the retry ceiling means the
 * capture worker or the publisher has stopped, which is a gap on this side.
 */
function sourceGap(feed, limit, deliveryGrace, now) {
  if (feed.read_failed !== false || !SOURCE_FAILURES.has(feed.attempt_failure)) return false;
  const attemptAge = now - Date.parse(feed.attempted_at);
  return attemptAge >= -deliveryGrace && attemptAge < Math.max(limit, SOURCE_RETRY_MS) + deliveryGrace;
}

const OFFSET_ISO_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const PAUSE_RESUME_GRACE_MS = 60_000;

/**
 * Whether a feed declares a valid planned pause window that covers `now` (including up to one
 * poll interval plus 60 s after `until` while waiting for the first post-pause capture).
 * A read failure or an expired/future window is never excused as a planned pause.
 */
function inPlannedPause(feed, now) {
  if (feed?.read_failed !== false) return false;
  const paused = feed.paused;
  if (!paused || typeof paused !== "object" || Array.isArray(paused)) return false;
  if (
    typeof paused.from !== "string" || typeof paused.until !== "string" ||
    !OFFSET_ISO_STAMP.test(paused.from) || !OFFSET_ISO_STAMP.test(paused.until)
  ) {
    return false;
  }
  const from = Date.parse(paused.from);
  const until = Date.parse(paused.until);
  if (!Number.isFinite(from) || !Number.isFinite(until) || from >= until || now < from) {
    return false;
  }
  if (now < until) return true;
  const captured = typeof feed.captured_at === "string" ? Date.parse(feed.captured_at) : Number.NaN;
  if (Number.isFinite(captured) && captured >= until) return false;
  const intervalS =
    typeof feed.expected_every_seconds === "number" &&
    Number.isFinite(feed.expected_every_seconds) &&
    feed.expected_every_seconds > 0
      ? feed.expected_every_seconds
      : 0;
  return now < until + intervalS * 1_000 + PAUSE_RESUME_GRACE_MS;
}

function checkFeed(feed, family, requireFresh, now) {
  if (feed?.family !== family) return "shape";
  // The live edge cache retains answers for five seconds.
  const deliveryGrace = 5_000;
  const limit = feed?.fresh_for_seconds * 1_000;
  if (feed.captured_at == null && feed.source_at == null) {
    if (inPlannedPause(feed, now)) return null;
    if (sourceGap(feed, limit, deliveryGrace, now)) return "source";
    return "shape";
  }
  const captured = Date.parse(feed.captured_at);
  const source = Date.parse(feed.source_at ?? feed.captured_at);
  if (!Number.isFinite(captured) || !Number.isFinite(source)) return "shape";
  if (!requireFresh) return null;

  const capturedAge = now - captured;
  const sourceAge = now - source;
  const fresh = feed?.read_failed === false &&
    capturedAge >= -deliveryGrace && capturedAge < limit + deliveryGrace &&
    sourceAge >= -deliveryGrace &&
    sourceAge < limit + feed.source_lag_seconds * 1_000 + Math.max(0, Math.min(deliveryGrace, capturedAge));
  if (fresh) return null;
  if (inPlannedPause(feed, now)) return null;
  return sourceGap(feed, limit, deliveryGrace, now) ? "source" : "stale";
}

/** @param {{ fetchFn?: typeof fetch; webOrigin?: string; commit?: string; service?: string }} [options] */
export async function probeWebHealth({
  fetchFn = fetch,
  webOrigin = WEB_ORIGIN,
  commit,
  // Production is transit1-web; the staging Worker names itself transit-web-staging.
  service = "transit1-web",
} = {}) {
  return check(`${service} health`, async () => {
    if (commit !== undefined && !/^[a-f0-9]{40}$/.test(commit)) return "shape";
    const result = await readJson(fetchFn, `${webOrigin}/health`, {
      headers: { "cache-control": "no-cache", connection: "close" },
    });
    if (!result.ok) return result.reason;
    const health = result.body;
    const validShape = health?.status === "ok" && health.engine === "ok" && health.proxy === "ok" &&
      health.service === service && /^[a-f0-9]{40}$/.test(health.commit) &&
      typeof health.branch === "string" && health.branch.length > 0;
    if (!validShape) return "shape";
    if (commit !== undefined && health.commit !== commit) {
      return `commit ${health.commit}, expected ${commit}`;
    }
    return null;
  });
}

/** @param {{ fetchFn?: typeof fetch; dataOrigin?: string; webOrigin?: string; now?: () => number; wait?: (ms: number) => Promise<unknown>; pacer?: RequestPacer }} [options] */
export async function probeWebPages({
  fetchFn = fetch,
  dataOrigin = DATA_ORIGIN,
  webOrigin = WEB_ORIGIN,
  now = Date.now,
  wait = delay,
  pacer = createPacer({ now, wait }),
} = {}) {
  let catalog;
  const catalogFailure = await check("transit1-web cities", async () => {
    await acquire(pacer);
    const result = await readJson(fetchFn, `${dataOrigin}/v2/cities`);
    if (!result.ok) return result.reason;
    catalog = result.body;
    const cities = catalog?.providers;
    const valid = Array.isArray(cities) && cities.length > 0 &&
      cities.every((city) => /^[a-z\d][a-z\d_-]{0,63}$/.test(city?.id ?? "") && city.inputs) &&
      cities.some(({ id }) => id === catalog.default_provider);
    return valid ? null : "shape";
  });
  if (catalogFailure) return [catalogFailure];

  const cities = catalog.providers;
  const defaultCity = cities.find(({ id }) => id === catalog.default_provider);
  const recordedCity = defaultCity?.record_through != null
    ? defaultCity
    : cities.find(({ record_through }) => record_through != null);
  const firstDayCity = cities.find(({ record_through, inputs }) =>
    record_through == null && (inputs.vehicle_positions === true || inputs.trip_updates === true),
  );
  const selected = [];
  for (const city of [defaultCity, recordedCity, firstDayCity]) {
    if (city && !selected.some(({ id }) => id === city.id)) selected.push(city);
  }

  // SSR forwards cf-connecting-ip as x-transit-visitor-ip, sharing QUESTION_LIMIT with direct v2 reads.
  const results = await Promise.all(selected.map(({ id, record_through }) => check(`transit1-web ${id} page`, async () => {
    const pageCost = record_through != null ? RECORDED_PAGE_ADMISSION_COST : FIRST_DAY_PAGE_ADMISSION_COST;
    await acquire(pacer, pageCost);
    let response;
    try {
      response = await fetchFn(`${webOrigin}/?provider=${id}`, {
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { "cache-control": "no-cache", "user-agent": "Transit-site-probe" },
      });
    } catch (error) {
      return errorReason(error);
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      return statusReason(response);
    }
    if (!response.headers.get("content-type")?.includes("text/html")) {
      await response.body?.cancel();
      return "shape";
    }
    const body = await response.text();
    return body.includes("<html") && SITE_NAMES.some((name) => body.includes(name)) ? null : "shape";
  })));
  return results.filter(Boolean);
}

/** @param {{ fetchFn?: typeof fetch; dataOrigin?: string; requireFresh?: boolean; now?: () => number; wait?: (ms: number) => Promise<unknown>; pacer?: RequestPacer; historicalLimit?: number; rotationSlot?: number }} [options] */
export async function probeV2({
  fetchFn = fetch,
  dataOrigin = DATA_ORIGIN,
  requireFresh = false,
  now = Date.now,
  wait = delay,
  pacer = createPacer({ now, wait }),
  historicalLimit = Number.POSITIVE_INFINITY,
  rotationSlot = undefined,
} = {}) {
  const root = `${dataOrigin}/v2`;
  let catalog;
  const catalogFailure = await check("v2 public cities", async () => {
    await acquire(pacer);
    const result = await readJson(fetchFn, `${root}/cities`);
    if (!result.ok) return result.reason;
    catalog = result.body;
    const cities = catalog?.providers;
    const valid = Array.isArray(cities) && cities.length > 0 &&
      cities.every((city) => /^[a-z\d][a-z\d_-]{0,63}$/.test(city?.id ?? "") && city.inputs) &&
      new Set(cities.map(({ id }) => id)).size === cities.length &&
      cities.some(({ id }) => id === catalog.default_provider);
    return valid ? null : "shape";
  });
  if (catalogFailure) return [catalogFailure];

  const selectionTime = now();
  const providerMeta = catalog.providers.map((provider) => {
    const { id, record_from, record_through, download_licence } = provider;
    const validDate = /^\d{4}-\d{2}-\d{2}$/.test(record_through ?? "");
    const recordFromMs = /^\d{4}-\d{2}-\d{2}$/.test(record_from ?? "")
      ? Date.parse(`${record_from}T00:00:00Z`)
      : Number.NaN;
    const validRecordFrom =
      Number.isFinite(recordFromMs) &&
      new Date(recordFromMs).toISOString().slice(0, 10) === record_from;
    const awaitingFirstCleanDay =
      record_through == null &&
      validRecordFrom &&
      selectionTime - recordFromMs < 48 * 3_600_000;
    const expectsDownloads = Boolean(download_licence) && !awaitingFirstCleanDay;
    const expectsRecord = (record_through != null || Boolean(download_licence)) && !awaitingFirstCleanDay;
    return {
      provider,
      validDate,
      expectsDownloads,
      expectsRecord,
      eligibleHistorical: validDate && (expectsDownloads || expectsRecord),
    };
  });
  const selectedHistorical = selectHistoricalCities(
    providerMeta.filter(({ eligibleHistorical }) => eligibleHistorical).map(({ provider }) => provider.id),
    catalog.default_provider,
    selectionTime,
    historicalLimit,
    rotationSlot,
  );

  const admittedPool = createPool(MAX_ADMITTED_CONCURRENCY);
  const basemapPool = createPool(MAX_PMTILES_CONCURRENCY);
  /** @type {Array<{ index: number; run: () => Promise<string | null> }>} */
  const recordTasks = [];
  /** @type {Array<{ index: number; run: () => Promise<string | null> }>} */
  const liveAndDownloadTasks = [];
  /** @type {Array<{ index: number; run: () => Promise<string | null> }>} */
  const basemapTasks = [];
  let nextIndex = 0;

  // Cities with a live check, and those whose stale feed is explained by their own source.
  let liveCities = 0;
  const sourceGaps = new Set();
  for (const { provider, validDate, expectsDownloads, expectsRecord } of providerMeta) {
    const { id, inputs, basemap_v2_url, record_through } = provider;
    const city = `${root}/${id}`;
    const feeds = ["vehicle_positions", "trip_updates"].filter((feed) => inputs[feed] === true);
    if (feeds.length) liveCities += 1;
    if (feeds.length) {
      const index = nextIndex++;
      liveAndDownloadTasks.push({
        index,
        run: () => admittedPool(() => check(`v2 ${id} ${requireFresh ? "fresh live" : "live answer"}`, async () => {
          await acquire(pacer);
          const result = await readJson(fetchFn, `${city}/live`, { allowStale: !requireFresh });
          if (!result.ok) return result.reason;
          const live = result.body;
          const time = now();
          if (
            live?.version !== 2 || live.city !== id ||
            !live.feeds || typeof live.feeds !== "object" || Array.isArray(live.feeds)
          ) {
            return "shape";
          }
          const entries = Object.values(live.feeds);
          let stale = false;
          for (const feed of feeds) {
            const matched = entries.filter((entry) => entry?.family === feed);
            if (matched.length === 0) return "shape";
            for (const entry of matched) {
              const reason = checkFeed(entry, feed, requireFresh, time);
              if (reason === "shape") return "shape";
              if (reason === "stale") stale = true;
              if (reason === "source") sourceGaps.add(id);
            }
          }
          return stale ? "stale" : null;
        })),
      });
    }
    if (inputs.trip_updates === true) {
      const index = nextIndex++;
      liveAndDownloadTasks.push({
        index,
        run: () => admittedPool(() => check(`v2 ${id} live trips`, async () => {
          // Stop scopes allow an empty array when no passing trip is being tracked.
          await acquire(pacer);
          const result = await readJson(fetchFn, `${city}/live-trips?stop=1`, { allowStale: !requireFresh });
          if (!result.ok) return result.reason;
          const trips = result.body;
          if (trips?.version !== 2 || trips.city !== id || !Array.isArray(trips.trip_updates)) {
            return "shape";
          }
          const reason = checkFeed(trips.feed, "trip_updates", requireFresh, now());
          if (reason !== "source") return reason;
          sourceGaps.add(id);
          return null;
        })),
      });
    }
    if (basemap_v2_url != null) {
      const index = nextIndex++;
      basemapTasks.push({
        index,
        run: () => basemapPool(() => check(`v2 ${id} clean PMTiles range`, async () => {
          const tile = new URL(basemap_v2_url, dataOrigin);
          const [, version, cityId, directory, name, ...rest] = tile.pathname.split("/");
          if (tile.origin !== new URL(dataOrigin).origin || tile.username || tile.password ||
              tile.search || tile.hash || version !== "v2" || cityId !== id || directory !== "basemap" ||
              !/^[\w-]+\.pmtiles$/.test(name ?? "") || rest.length) return "shape";
          const response = await request(fetchFn, tile.href, { range: "bytes=0-6" });
          if (response.status !== 206) {
            await response.body?.cancel();
            return statusReason(response);
          }
          if (response.headers.get("x-transit-source") !== "clean") {
            await response.body?.cancel();
            return "source";
          }
          if (!/^bytes 0-6\/\d+$/.test(response.headers.get("content-range") ?? "")) {
            await response.body?.cancel();
            return "shape";
          }
          return (await response.text()) === "PMTiles" ? null : "shape";
        })),
      });
    }
    if (expectsDownloads && (!validDate || selectedHistorical.has(id))) {
      const index = nextIndex++;
      liveAndDownloadTasks.push({
        index,
        run: () => validDate
          ? admittedPool(() => check(`v2 ${id} dated downloads`, async () => {
              await acquire(pacer);
              const result = await readJson(fetchFn, `${city}/download?date=${record_through}`);
              if (!result.ok) return result.reason;
              const day = result.body;
              const valid = day?.city === id && day.service_date === record_through &&
                day.status === "complete" && Array.isArray(day.files) && day.files.length > 0;
              return valid ? null : "shape";
            }))
          : Promise.resolve(`v2 ${id} dated downloads failed (shape)`),
      });
    }
    if (expectsRecord && (!validDate || selectedHistorical.has(id))) {
      const index = nextIndex++;
      // Queue Record checks ahead of live pacing so Engine warm-up overlaps with live checks.
      recordTasks.push({
        index,
        run: () => validDate
          ? admittedPool(() => check(`v2 ${id} Record answer`, async () => {
              const result = await readRecordJson(
                fetchFn,
                `${city}/data-health?from=${record_through}&to=${record_through}`,
                { now, wait, pacer },
              );
              if (!result.ok) return result.reason;
              const answer = result.body;
              const valid = answer?.city === id && answer.from === record_through && answer.to === record_through &&
                Array.isArray(answer.days) && answer.days.some((day) => day.service_date === record_through);
              return valid ? null : "shape";
            }))
          : Promise.resolve(`v2 ${id} Record answer failed (shape)`),
      });
    }
  }

  /** @type {Array<string | null>} */
  const ordered = new Array(nextIndex).fill(null);
  await Promise.all(
    [...recordTasks, ...liveAndDownloadTasks, ...basemapTasks].map(async ({ index, run }) => {
      ordered[index] = await run();
    }),
  );
  const failures = ordered.filter(Boolean);
  // Sources fail independently of each other. When most cities blame theirs at the same
  // moment, the common cause is on this side: the capture host cannot reach or read anyone.
  if (sourceGaps.size >= 3 && sourceGaps.size * 2 > liveCities) {
    failures.push(`v2 live failed (sources failing in ${sourceGaps.size} of ${liveCities} cities)`);
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataOrigin = process.env.CANONICAL_BASE;
  const webOrigin = process.env.V2_WEB_ORIGIN;
  const service = process.env.V2_WEB_SERVICE || undefined;
  const pacer = createPacer();
  const result = await Promise.all([
    probeV2({ dataOrigin, pacer, historicalLimit: Number.POSITIVE_INFINITY }),
    probeWebHealth({ webOrigin, commit: process.argv[2], service }),
    probeWebPages({ dataOrigin, webOrigin, pacer }),
  ]);
  const failures = result.flat().filter(Boolean);
  if (failures.length) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  } else {
    console.log("SMOKE OK: public catalog, live, trips, clean tiles, Downloads, Record and transit1-web");
  }
}
