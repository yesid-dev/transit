import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export const DATA_ORIGIN = "https://data.yesid.dev";
export const WEB_ORIGIN = "https://transit.yesid.dev";

const REQUEST_TIMEOUT_MS = 15_000;
const MIN_RETRY_RESPONSE_MARGIN_MS = 1_000;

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

async function readRecordJson(fetchFn, url, { now, wait }) {
  const deadline = now() + REQUEST_TIMEOUT_MS;
  const first = await readJson(fetchFn, url, { timeoutMs: REQUEST_TIMEOUT_MS });
  if (first.ok || first.reason !== "busy") return first;

  const retryHeader = first.retryAfter?.trim() ?? "";
  if (!/^\d+$/.test(retryHeader)) return first;
  const retryMs = Number(retryHeader) * 1_000;
  // Honour one Retry-After only if it fits inside the fixed Record check budget.
  if (retryMs + MIN_RETRY_RESPONSE_MARGIN_MS >= deadline - now()) return first;

  await wait(retryMs);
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

function checkFeed(feed, family, requireFresh, now) {
  if (feed?.family !== family) return "shape";
  // The live edge cache retains answers for five seconds.
  const deliveryGrace = 5_000;
  const limit = feed?.fresh_for_seconds * 1_000;
  if (feed.captured_at == null && feed.source_at == null) {
    if (requireFresh && sourceGap(feed, limit, deliveryGrace, now)) return "source";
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
    const result = await readJson(fetchFn, `${webOrigin}/health`, { headers: { "cache-control": "no-cache" } });
    if (!result.ok) return result.reason;
    const health = result.body;
    const valid = health?.status === "ok" && health.engine === "ok" && health.proxy === "ok" &&
      health.service === service && /^[a-f0-9]{40}$/.test(health.commit) &&
      typeof health.branch === "string" && health.branch.length > 0 &&
      (commit === undefined || health.commit === commit);
    return valid ? null : "shape";
  });
}

/** @param {{ fetchFn?: typeof fetch; dataOrigin?: string; webOrigin?: string }} [options] */
export async function probeWebPages({
  fetchFn = fetch,
  dataOrigin = DATA_ORIGIN,
  webOrigin = WEB_ORIGIN,
} = {}) {
  let catalog;
  const catalogFailure = await check("transit1-web cities", async () => {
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

  const results = await Promise.all(selected.map(({ id }) => check(`transit1-web ${id} page`, async () => {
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
    return body.includes("<html") && body.includes("Transit") ? null : "shape";
  })));
  return results.filter(Boolean);
}

/** @param {{ fetchFn?: typeof fetch; dataOrigin?: string; requireFresh?: boolean; now?: () => number; wait?: (ms: number) => Promise<void> }} [options] */
export async function probeV2({
  fetchFn = fetch,
  dataOrigin = DATA_ORIGIN,
  requireFresh = false,
  now = Date.now,
  wait = delay,
} = {}) {
  const root = `${dataOrigin}/v2`;
  let catalog;
  const catalogFailure = await check("v2 public cities", async () => {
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

  const checks = [];
  // Cities with a live check, and those whose stale feed is explained by their own source.
  let liveCities = 0;
  const sourceGaps = new Set();
  for (const { id, inputs, basemap_v2_url, record_from, record_through, download_licence } of catalog.providers) {
    const city = `${root}/${id}`;
    const feeds = ["vehicle_positions", "trip_updates"].filter((feed) => inputs[feed] === true);
    if (feeds.length) liveCities += 1;
    if (feeds.length) checks.push(check(`v2 ${id} ${requireFresh ? "fresh live" : "live answer"}`, async () => {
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
    }));
    if (inputs.trip_updates === true) checks.push(check(`v2 ${id} live trips`, async () => {
      // Stop scopes allow an empty array when no passing trip is being tracked.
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
    }));
    if (basemap_v2_url != null) checks.push(check(`v2 ${id} clean PMTiles range`, async () => {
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
    }));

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
      now() - recordFromMs < 48 * 3_600_000;
    if (download_licence && !awaitingFirstCleanDay) checks.push(check(`v2 ${id} dated downloads`, async () => {
      if (!validDate) return "shape";
      const result = await readJson(fetchFn, `${city}/download?date=${record_through}`);
      if (!result.ok) return result.reason;
      const day = result.body;
      const valid = day?.city === id && day.service_date === record_through &&
        day.status === "complete" && Array.isArray(day.files) && day.files.length > 0;
      return valid ? null : "shape";
    }));
    if ((record_through != null || download_licence) && !awaitingFirstCleanDay) checks.push(check(`v2 ${id} Record answer`, async () => {
      if (!validDate) return "shape";
      const result = await readRecordJson(
        fetchFn,
        `${city}/data-health?from=${record_through}&to=${record_through}`,
        { now, wait },
      );
      if (!result.ok) return result.reason;
      const answer = result.body;
      const valid = answer?.city === id && answer.from === record_through && answer.to === record_through &&
        Array.isArray(answer.days) && answer.days.some((day) => day.service_date === record_through);
      return valid ? null : "shape";
    }));
  }
  const failures = (await Promise.all(checks)).filter(Boolean);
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
  const result = await Promise.all([
    probeV2({ dataOrigin }),
    probeWebHealth({ webOrigin, commit: process.argv[2], service }),
    probeWebPages({ dataOrigin, webOrigin }),
  ]);
  const failures = result.flat().filter(Boolean);
  if (failures.length) {
    for (const failure of failures) console.error(failure);
    process.exitCode = 1;
  } else {
    console.log("SMOKE OK: public catalog, live, trips, clean tiles, Downloads, Record and transit1-web");
  }
}
