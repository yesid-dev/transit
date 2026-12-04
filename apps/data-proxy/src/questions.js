import {
  cacheMatch,
  CLOSED_TTL,
  createAnswerCache,
  createRefreshState,
  defaultEdgeCache,
  LAST_GOOD_TTL,
  OPEN_TTL,
  scheduleCachePut,
  SHARED_ANSWER_PREFIX,
} from "./answer-cache.js";
import { publicBasemapUrl } from "./basemap.js";
import { CleanObjectChanged, cleanStorage } from "./clean-download-store.js";
import { exposedCorsHeaders, jsonMessage, noStoreHeaders, noStoreJson, preflightResponse } from "./cors.js";
import { hasEngineBearer } from "./engine-auth.js";
import { readLiveArrivals } from "./live-arrivals.js";
import { readLiveTrips } from "./live-trips.js";
import { parseQuestion } from "./question-params.js";
import { loadPurgeState, pairReceiptScope, receiptScope, stretchReceiptScope } from "./record-cache.js";

const LIVE_TTL = 5;
// Timetables and vehicle IDs can change when the mirror updates without a code revision.
const INDEX_REFRESH_MS = 60 * 60 * 1000;
const INDEX_ROUTES = new Set(["schedule-index", "schedule-map", "corridor-map", "search-index"]);
const MAX_LIVE_BYTES = 8 * 1024 * 1024;
const CITY_CATALOG_KEY = "transit-city-catalog";
const VERSION_HEADER = "x-transit-cleaning-version";
const REVISION_HEADER = "x-transit-answer-revision";
const RECEIPTS_HEADER = "x-transit-record-receipts";
const PENDING_DAYS_HEADER = "x-transit-days-pending";
const MAX_RECORD_BUDGET_MS = 45_000;
const UNSUPPORTED_MAP_LAYER_ERRORS = new Set([
  "unknown measure",
  "unknown parameter",
  "map view requires a supported map reading",
  "map view requires network late share or time lost by segment",
  "provide city, from, measure, to and use each parameter once",
  "provide city, from, measure, to, and use each parameter once",
]);
const PUBLIC_HEADERS = noStoreHeaders(
  exposedCorsHeaders(
    "Retry-After",
    "X-Transit-Answer",
    "X-Transit-Cache",
    "X-Transit-Record-Receipts",
    "Server-Timing",
  ),
);

const refreshState = createRefreshState();

function answerCacheFor(env, cache, authorize, ctx) {
  return createAnswerCache({
    edgeCache: cache ?? null,
    kvStore: env.QUESTION_LAST_GOOD ?? null,
    r2Store: env.QUESTION_ANSWERS ?? null,
    admit: authorize,
    waitUntil: ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : null,
    refreshState,
  });
}

function publicJson(status, body, headers = {}) {
  return noStoreJson(body, { status, headers: { ...PUBLIC_HEADERS, ...headers } });
}

function message(status, text, headers = {}) {
  return jsonMessage(status, text, { headers: { ...PUBLIC_HEADERS, ...headers } });
}

function busy(retryAfter, timing) {
  return message(503, "busy, try again", {
    "retry-after": retryAfter,
    ...(timing && { "server-timing": timing }),
  });
}

function engineTiming(response, started) {
  const allowed = /^(queue|engine);dur=[0-9]{1,8}(?:\.[0-9]{1,3})?$/;
  const durations = (response.headers.get("server-timing") ?? "")
    .split(",").map((metric) => metric.trim()).filter((metric) => allowed.test(metric));
  return [`upstream;dur=${(performance.now() - started).toFixed(2)}`, ...durations].join(", ");
}

async function fetchEngine(env, path, { headers = {}, signal, redirect = "manual" } = {}) {
  const target = typeof path === "string" && path.startsWith("/")
    ? `https://transit-engine.internal${path}`
    : path;
  const started = performance.now();
  const response = await env.ENGINE.fetch(new Request(target, {
    headers: { authorization: `Bearer ${env.TRANSIT1_ENGINE_ACCESS_TOKEN}`, ...headers },
    ...(signal !== undefined && { signal }),
    redirect,
  }));
  return {
    response,
    timing: engineTiming(response, started),
    version: response.headers.get(VERSION_HEADER),
    revision: answerRevision(response.headers.get(REVISION_HEADER)),
    receipts: response.headers.get(RECEIPTS_HEADER),
  };
}

function answerTiming(source, state, timing) {
  return [`src;desc=${source}`, `cache;desc=${state}`, timing].filter(Boolean).join(", ");
}

function publicAnswer(body, contentType, {
  stale = false, lastGood = false, cached = false, source, timing,
} = {}) {
  const headers = { ...PUBLIC_HEADERS, "content-type": contentType };
  // Cache age or an unverified revision calls for revalidation. Probe failures use X-Transit-Answer.
  if (stale) headers["x-transit-cache"] = "stale";
  if (lastGood) headers["x-transit-answer"] = "last-good";
  if (cached) headers["cache-status"] = "Transit; hit";
  if (source) {
    headers["server-timing"] = answerTiming(
      source, stale || lastGood ? "stale" : cached ? "hit" : "miss", timing,
    );
  }
  return new Response(body, { headers });
}

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const hmac = { name: "HMAC", hash: "SHA-256" };
const textBytes = new TextEncoder();
const importRateKey = (bytes) => crypto.subtle.importKey("raw", bytes, hmac, false, ["sign"]);
let rateDayKey;

async function visitorLimitKey(secret, address) {
  // The data-only routes can still enforce one shared limit without engine credentials.
  if (!secret) return "shared";
  const day = new Date().toISOString().slice(0, 10);
  if (rateDayKey?.secret !== secret || rateDayKey.day !== day) {
    const key = importRateKey(textBytes.encode(secret))
      .then((master) => crypto.subtle.sign(hmac, master, textBytes.encode(`transit/question-limit/v1/${day}`)))
      .then(importRateKey);
    rateDayKey = { secret, day, key };
  }
  const digest = await crypto.subtle.sign(hmac, await rateDayKey.key, textBytes.encode(address || "unknown"));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function cleaningVersion(value) {
  const version = String(value ?? "");
  return /^[1-9][0-9]{0,15}$/.test(version) ? version : null;
}

function answerRevision(value) {
  return typeof value === "string" && /^[a-f0-9]{16}$/.test(value) ? value : null;
}

export function serviceToday(timezone) {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
  } catch {
    return null;
  }
}

export async function admit(env, visitorIp) {
  try {
    const key = await visitorLimitKey(env.TRANSIT1_ENGINE_ACCESS_TOKEN, visitorIp);
    const { success } = await env.QUESTION_LIMIT.limit({ key });
    return success ? null : busy("60");
  } catch {
    return message(503, "question limiter unavailable", { "retry-after": "60" });
  }
}

export async function loadPublicCities(env, cache, origin, authorize, ctx, refresh = false) {
  const answerCache = answerCacheFor(env, cache, authorize, ctx);
  const key = new Request(`${origin}/__transit_question_cache/v2/unversioned/cities`);
  const result = await answerCache.readSwr({
    edgeKey: key,
    kvKey: CITY_CATALOG_KEY,
    freshMs: OPEN_TTL * 1000,
    forceRefresh: refresh,
    textBody: true,
    edgeWriteLabel: "Transit city cache write failed",
    kvWriteLabel: "Last-good city catalog write failed",
    fetch: async () => {
      try {
        const { response, timing } = await fetchEngine(env, "/cities");
        if (response.ok && response.headers.get("content-type")?.startsWith("application/json")) {
          const body = await response.text();
          const catalog = JSON.parse(body);
          if (Array.isArray(catalog?.providers) &&
              catalog.providers.every((provider) =>
                typeof provider?.id === "string" && typeof provider?.timezone === "string") &&
              catalog.providers.some((provider) => provider.id === catalog.default_provider)) {
            return { ok: true, body, contentType: "application/json", cacheable: true, source: "engine", timing };
          }
        }
      } catch {}
      return { ok: false, response: message(503, "provider catalog unavailable"), failed: true };
    },
  });
  if (!result.ok) return { error: result.response, failed: result.failed };
  return {
    body: result.body,
    stale: result.stale,
    lastGood: result.lastGood,
    cached: result.cached,
    source: result.source,
    timing: result.timing,
    failed: false,
  };
}

export function serveQuestion(request, env, ctx, publicCities, { authorize } = {}) {
  return answerQuestion(request, env, ctx, publicCities, {
    visitorIp: request.headers.get("cf-connecting-ip"),
    authorize,
  });
}

export const WARM_ROUTE_PREFIX = "/v2/internal/warm/";
const WARM_ROUTES = new Set(["cities", "how-we-measure", "schedule-index", "measure", "ranking", "data-health", "missing-data", "gps-integrity"]);

export async function serveWarmQuestion(request, env, ctx, publicCities) {
  if (request.method !== "GET") return message(405, "use GET", { allow: "GET" });
  if (!await hasEngineBearer(request, env.TRANSIT1_ENGINE_ACCESS_TOKEN)) return message(401, "unauthorized");
  return answerQuestion(request, env, ctx, publicCities, { warm: true });
}

export function serveBoundQuestion(request, env, ctx, publicCities) {
  const deadline = Number(request.headers.get("x-transit-record-deadline"));
  return answerQuestion(request, env, ctx, publicCities, {
    visitorIp: request.headers.get("x-transit-visitor-ip"),
    deadline: deadline > Date.now() ? Math.min(deadline, Date.now() + MAX_RECORD_BUDGET_MS) : undefined,
  });
}

export async function probeEngine(env, signal) {
  let engine = "unconfigured";
  if (env.ENGINE && env.TRANSIT1_ENGINE_ACCESS_TOKEN) {
    engine = "unavailable";
    try {
      const { response } = await fetchEngine(env, "/healthz", { signal });
      if (response.ok && typeof (await response.json())?.boot_id === "string") engine = "ok";
    } catch {}
  }
  return noStoreJson({ engine }, { status: engine === "ok" ? 200 : 503, cors: false });
}

async function serveLive(env, ctx, origin, question, authorize) {
  if (env.TRANSIT1_LIVE_ENABLED === "0") return message(503, "live publication unavailable");
  const store = cleanStorage(env);
  if (!store) return message(503, "live publication unavailable");
  const cache = defaultEdgeCache();
  const waitUntil = ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : null;
  const key = new Request(`${origin}/__transit_question_cache/v2/live${question.key}`);
  const cached = await cacheMatch(cache, key);
  if (cached) return publicAnswer(cached.body, "application/json", { cached: true, source: "edge" });
  const denied = await authorize();
  if (denied) return denied;

  try {
    let body;
    if (question.arrivals) {
      const board = await readLiveArrivals(store, question.city, question.arrivals, {
        edgeCache: cache,
        origin,
        waitUntil,
      });
      if (!board) return message(404, "no live trip publication");
      body = JSON.stringify(board);
    } else if (question.scope) {
      const trips = await readLiveTrips(store, question.city, question.scope, {
        edgeCache: cache,
        origin,
        waitUntil,
      });
      if (!trips) return message(404, "no live trip publication");
      body = JSON.stringify(trips);
    } else {
      const object = await store.get(`live/v2/${question.city}.json`);
      if (!object) return message(404, "no live publication");
      if (object.size > MAX_LIVE_BYTES) {
        await object.body?.cancel();
        return message(503, "live publication unavailable");
      }
      body = object.body;
    }
    const response = publicAnswer(body, "application/json", { source: "r2" });
    if (cache) {
      scheduleCachePut(cache, key, response.clone().body, {
        ttl: LIVE_TTL,
        contentType: "application/json",
        waitUntil,
        label: "Transit live cache write failed",
      });
    }
    return response;
  } catch (error) {
    if (error instanceof CleanObjectChanged) {
      return publicJson(503, { message: "live trips refreshing", state: "refreshing" }, { "retry-after": "1" });
    }
    return message(503, "live publication unavailable");
  }
}

async function answerQuestion(
  request,
  env,
  ctx,
  publicCities,
  { visitorIp, deadline: boundDeadline, warm = false, authorize: sharedAuthorize },
) {
  const url = new URL(request.url);
  if (warm) url.pathname = `/v2/${url.pathname.slice(WARM_ROUTE_PREFIX.length)}`;
  if (request.method === "OPTIONS") {
    return preflightResponse({ "access-control-allow-methods": "GET, OPTIONS" });
  }
  if (request.method !== "GET") return message(405, "use GET", { allow: "GET, OPTIONS" });

  let question;
  try {
    question = parseQuestion(url);
  } catch (error) {
    return message(400, error instanceof URIError ? "invalid query encoding" : error.message);
  }
  if (!question) return message(404, "not found");
  if (warm && (!WARM_ROUTES.has(question.route) ||
      (question.city !== null && !publicCities?.has(question.city)))) return message(404, "not found");

  let admission;
  // The warmer uses the same cache key and engine queue as public requests.
  const authorize = sharedAuthorize ?? (() => warm ? null : admission ??= admit(env, visitorIp));

  const dated = Boolean(question.start || question.before);
  const deadline = warm && dated ? Date.now() + MAX_RECORD_BUDGET_MS : boundDeadline;
  if (question.route === "live" || question.route === "live-trips" || question.route === "live-arrivals") {
    if (!publicCities?.has(question.city)) return message(404, "not found");
    return serveLive(env, ctx, url.origin, question, authorize);
  }
  const cache = defaultEdgeCache();
  if (question.cacheOnly) {
    if (!publicCities?.has(question.city)) return message(404, "not found");
    return cachedVehicleIndex(env, cache, url.origin, question);
  }

  if (!env.ENGINE || !env.TRANSIT1_ENGINE_ACCESS_TOKEN) {
    return message(503, "engine not configured");
  }

  const waitUntil = ctx?.waitUntil ? (promise) => ctx.waitUntil(promise) : null;
  const [cities, purges] = await Promise.all([
    loadPublicCities(
      env, cache, url.origin, authorize, ctx,
      // The mirror's warm-up revalidates the public catalog immediately after copying.
      question.route === "cities" &&
        /(?:^|,)\s*no-cache\s*(?:,|$)/i.test(request.headers.get("cache-control") ?? ""),
    ),
    dated && publicCities?.has(question.city) && env.QUESTION_ANSWERS
      ? loadPurgeState(env.QUESTION_ANSWERS, question.city, {
        edgeCache: cache,
        origin: url.origin,
        waitUntil,
      })
      : {},
  ]);
  if (question.route === "cities") {
    if (cities.error) return cities.error;
    const catalog = JSON.parse(cities.body);
    const receiptsRevision = catalog.record_receipts_revision;
    delete catalog.record_receipts_revision;
    catalog.providers = catalog.providers.map(
      ({ basemap_url, record_receipts: _r, stretch_receipts: _s, ...provider }) => ({
        ...provider,
        basemap_v2_url: publicBasemapUrl(provider.id, basemap_url),
      }),
    );
    const response = publicAnswer(JSON.stringify(catalog), "application/json", cities);
    if (typeof receiptsRevision === "string" && /^[a-f0-9]{64}$/.test(receiptsRevision)) {
      response.headers.set(RECEIPTS_HEADER, receiptsRevision);
    }
    return response;
  }
  const catalog = cities.body && JSON.parse(cities.body);
  const index = INDEX_ROUTES.has(question.route);
  const city = catalog?.providers.find((entry) => entry.id === question.city);
  if ((dated || index) && catalog && !city) return message(400, "unknown city");

  const version = cleaningVersion(catalog?.cleaning_version);
  const revision = answerRevision(catalog?.answer_revision);
  // Check purge state before the local cache. A purge rotates the key even in locations that kept an old answer.
  const scope = dated && purges
    ? question.before
      ? pairReceiptScope(question.before, question.after, city?.record_receipts, purges)
      : question.stretch
        ? stretchReceiptScope(question.start, question.end, city?.stretch_receipts, purges)
        : receiptScope(question.start, question.end, city?.record_receipts, purges)
    : null;
  const edition = scope ? `/${await hash(scope)}` : "";
  // Stretch queries require stretch receipts in the catalog before caching; older engines stay uncached.
  const canKey = !question.stretch || scope !== null;
  const key = canKey && version && revision && purges !== null
    ? `${version}/${revision}${edition}${question.key}` : null;
  const cacheKey = key && new Request(`${url.origin}/__transit_question_cache/v2/${key}`);
  const today = dated && city && serviceToday(city.timezone);
  const closed = !!today && (question.before
    ? question.before < today && question.after < today
    : question.end < today);
  // The method registry is built from the same engine code as the answer revision.
  const registry = question.route === "how-we-measure";
  const reusable = closed || registry;
  if (index && key) {
    return serveIndex(env, ctx, cache, url.origin, question, version, revision, city, authorize);
  }

  const storageKey = key && (env.QUESTION_ANSWERS || env.QUESTION_LAST_GOOD) ? await hash(key) : null;
  const r2Key = reusable && storageKey ? `${SHARED_ANSWER_PREFIX}${storageKey}` : null;
  const answerCache = answerCacheFor(env, cache, authorize, ctx);

  const result = await answerCache.readVersioned({
    edgeKey: cacheKey,
    kvKey: storageKey,
    r2Key,
    reusable,
    edgeClosedTtl: CLOSED_TTL,
    edgeOpenTtl: OPEN_TTL,
    kvTtl: LAST_GOOD_TTL,
    awaitSharedWrite: warm,
    fallbackResponse: () => message(503, "engine unavailable", { "retry-after": "30" }),
    fetch: async () => {
      const headers = {};
      if (deadline) headers["x-transit-record-deadline"] = String(deadline);
      const requirePublicCity = dated && !catalog;
      if (requirePublicCity) headers["x-transit-require-public-city"] = "1";
      try {
        const signal = deadline
          ? AbortSignal.any([request.signal, AbortSignal.timeout(Math.max(0, deadline - Date.now()))])
          : request.signal;
        const {
          response,
          timing,
          version: reportedVersion,
          revision: reportedRevision,
          receipts: reportedReceipts,
        } = await fetchEngine(env, question.upstream, { headers, signal });
        // Older engines do not validate public city membership for dated questions.
        if (requirePublicCity && !reportedRevision) return { ok: false, response: cities.error };
        const retryAfter = response.headers.get("retry-after");
        if (response.status === 503 && retryAfter) {
          await response.body?.cancel();
          return { ok: false, response: busy(retryAfter, answerTiming("engine", "miss", timing)) };
        }
        if ((question.networkCorridors || question.layerMap) && response.status === 409) {
          const { reason, message: errorMessage } = await response.json();
          if (["segment_runs_version_required", "segment_runs_missing"].includes(reason)) {
            return { ok: false, response: publicJson(409, { reason, message: errorMessage }) };
          }
        }
        if (response.status === 400) {
          const error = await response.json().catch(() => null);
          if (question.layerMap && UNSUPPORTED_MAP_LAYER_ERRORS.has(error?.message)) {
            // A proxy deploy can arrive before the engine understands the new map questions.
            return { ok: false, response: publicJson(409, { reason: "map_layer_unsupported" }) };
          }
          if (question.networkCorridors && error?.message === "unknown parameter") {
            return { ok: false, response: publicJson(409, { reason: "network_corridors_unsupported" }) };
          }
          if (question.map && !question.networkCorridors && error?.message === "unknown parameter") {
            return { ok: false, fallback: true };
          }
          if (question.delayDistribution && error?.message === "unknown measure") {
            return {
              ok: false,
              response: publicJson(409, { reason: "delay_distribution_unsupported", message: "engine unavailable" }),
            };
          }
          return { ok: false, response: publicEngineError(error) };
        }
        if (!response.ok) {
          await response.body?.cancel();
          if (question.csv && [404, 409, 422].includes(response.status)) {
            return { ok: false, response: message(response.status, "invalid export selection") };
          }
          return { ok: false, fallback: true };
        }

        const contentType = response.headers.get("content-type");
        const mime = contentType?.split(";")[0].trim().toLowerCase();
        if (mime !== (question.csv ? "text/csv" : "application/json")) {
          return { ok: false, fallback: true };
        }
        const body = await response.text();
        const json = question.csv ? null : JSON.parse(body);
        if (!question.csv && (!json || typeof json !== "object" ||
            Array.isArray(json) !== (question.route === "how-we-measure"))) {
          return { ok: false, fallback: true };
        }
        if (question.map && !Array.isArray(json.state)) return { ok: false, fallback: true };
        const settled = registry || response.headers.get(PENDING_DAYS_HEADER) === "0";
        const receiptRevision = dated && catalog?.record_receipts_revision;
        const matchesCatalog = reportedVersion === version &&
          reportedRevision === revision &&
          (!receiptRevision || reportedReceipts === receiptRevision);
        return {
          ok: true,
          body,
          contentType,
          cacheable: Boolean(cacheKey && matchesCatalog),
          settled,
          source: "engine",
          timing,
        };
      } catch {
        return { ok: false, fallback: true };
      }
    },
  });

  if (!result.ok) return result.response;
  return publicAnswer(result.body, result.contentType, result);
}

const indexCacheKey = (origin, key) => new Request(`${origin}/__transit_question_cache/v2/index${key}`);
const indexStoreKey = (key) => hash(`index${key}`);

async function cachedVehicleIndex(env, cache, origin, question) {
  try {
    const answerCache = answerCacheFor(env, cache, null, null);
    const saved = await answerCache.readCachedSwr({
      edgeKey: indexCacheKey(origin, question.key),
      kvKey: env.QUESTION_LAST_GOOD ? await indexStoreKey(question.key) : null,
    });
    const body = saved && JSON.parse(saved.raw);
    if (body && typeof body.vehicle_state === "string" &&
        (body.vehicles === null || Array.isArray(body.vehicles))) {
      return publicAnswer(JSON.stringify({ vehicles: body.vehicles, vehicle_state: body.vehicle_state }),
        "application/json", { cached: true, stale: saved.stale });
    }
  } catch {
    // A missing or unreadable cache entry must never reach the engine on this path.
  }
  return message(504, "vehicle index not cached");
}

async function serveIndex(env, ctx, cache, origin, question, version, revision, city, authorize) {
  // The canonical cut identifies a single last copy. Its tag controls when it needs refreshing.
  const tag = `${version}/${revision}/${city.record_through ?? ""}`;
  const key = indexCacheKey(origin, question.key);
  const storeKey = env.QUESTION_LAST_GOOD ? await indexStoreKey(question.key) : null;
  const contentType = "application/json";
  const answerCache = answerCacheFor(env, cache, authorize, ctx);

  const result = await answerCache.readSwr({
    edgeKey: key,
    kvKey: storeKey,
    contentType,
    freshMs: INDEX_REFRESH_MS,
    tag,
    backfillEdgeOnStale: true,
    edgeWriteLabel: "Transit index cache write failed",
    kvWriteLabel: "Last-good transit index write failed",
    fetch: async () => {
      try {
        const {
          response,
          timing,
          version: reportedVersion,
          revision: reportedRevision,
        } = await fetchEngine(env, question.upstream);
        const retryAfter = response.headers.get("retry-after");
        if (response.status === 400) {
          return { ok: false, response: publicEngineError(await response.json()), failed: true };
        }
        if (!response.ok || !response.headers.get("content-type")?.startsWith(contentType)) {
          await response.body?.cancel();
          return {
            ok: false,
            response: retryAfter
              ? busy(retryAfter, answerTiming("engine", "miss", timing))
              : message(503, "index unavailable"),
            failed: true,
          };
        }
        const body = await response.text();
        const index = JSON.parse(body);
        if (!index || typeof index !== "object" || Array.isArray(index)) {
          return { ok: false, response: message(503, "index unavailable"), failed: true };
        }
        const matchesCatalog = reportedVersion === version && reportedRevision === revision;
        return {
          ok: true,
          body,
          contentType,
          cacheable: matchesCatalog,
          stale: !matchesCatalog,
          source: "engine",
          timing,
        };
      } catch {
        return { ok: false, response: message(503, "index unavailable"), failed: true };
      }
    },
  });

  if (!result.ok) return result.response;
  return publicAnswer(result.body, result.contentType, result);
}

function publicEngineError(payload) {
  return message(400, typeof payload?.message === "string" ? payload.message : "invalid question");
}
