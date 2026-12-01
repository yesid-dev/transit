/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** @param {unknown} value @returns {value is number} */
function count(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
/** @param {unknown} value */
function delay(value) {
  return (
    value === null || (typeof value === "number" && Number.isSafeInteger(value))
  );
}

/** Worker cache TTL behind /api/v1/kpis; matches apps/data-proxy/src/live-kpis.js KPI_CADENCE_SECONDS. */
export const KPI_LIVE_TTL_S = 30;
/** Retry interval matching one cache cadence. */
export const KPI_COLD_RETRY_AFTER = String(KPI_LIVE_TTL_S);
/** Maximum vehicle live age for a live-eligible KPI sample; matches apps/data-proxy/src/live-kpis.js. */
export const KPI_FRESHNESS_LIMIT_S = KPI_LIVE_TTL_S * 2;

// Additive v1: all existing fields retain their types; extra fields are allowed.
// This is a response-shape check and a stateless classification of live-eligible vs demo samples,
// not the browser's two-poll hold state machine.
/** @param {unknown} body @param {number} status @param {string | null} [_retryAfter] @returns {'live' | 'demo' | null} */
export function kpiSampleState(body, status, _retryAfter = null) {
  if (!record(body) || status !== 200) return null;

  if (body.snapshotAt === null) {
    return body.freshnessS === null &&
      body.vehicles === null &&
      body.avgDelayS === null &&
      body.coverage === null &&
      body.routesLive === null &&
      (body.routesTotal === null || count(body.routesTotal)) &&
      Array.isArray(body.topRoutes) &&
      body.topRoutes.length === 0
      ? "demo"
      : null;
  }

  if (
    typeof body.snapshotAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(body.snapshotAt) ||
    !Number.isFinite(Date.parse(body.snapshotAt)) ||
    !count(body.freshnessS) ||
    body.freshnessS >= KPI_FRESHNESS_LIMIT_S ||
    !count(body.vehicles) ||
    !count(body.routesLive) ||
    !(body.routesTotal === null || count(body.routesTotal)) ||
    !delay(body.avgDelayS) ||
    !(
      body.coverage === null ||
      (typeof body.coverage === "number" &&
        Number.isFinite(body.coverage) &&
        body.coverage >= 0 &&
        body.coverage <= 1)
    ) ||
    !Array.isArray(body.topRoutes) ||
    !body.topRoutes.every(
      (route) =>
        record(route) &&
        typeof route.route === "string" &&
        route.route.length > 0 &&
        count(route.vehicles) &&
        delay(route.avgDelayS),
    )
  ) {
    return null;
  }

  return body.avgDelayS !== null &&
    body.coverage !== null &&
    body.routesTotal !== null &&
    body.topRoutes.some((route) => route.avgDelayS !== null)
    ? "live"
    : "demo";
}
