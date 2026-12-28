import {
  createAnswerCache,
  createRefreshState,
  DEFAULT_SHARED_CACHE_MIN_ENGINE_MS,
  DEFAULT_SHARED_WRITE_BUDGET,
  SHARED_ANSWER_PREFIX,
  type AnswerCache,
  type PersistMode,
  type VersionedFetchResult,
} from "./answer-cache.ts";
import { answerRevision, cleaningVersion, readCatalogueView } from "./catalogue-view.ts";
import { CleanObjectChanged } from "./clean-download-store.ts";
import type { ProxyContext } from "./context.ts";
import { CRAWLER_HEADER, isVerifiedCrawler } from "./crawler.ts";
import { exposedCorsHeaders, jsonMessage, noStoreHeaders, noStoreJson, preflightResponse, type HeaderRecord } from "./cors.ts";
import { hasEngineBearer } from "./engine-auth.ts";
import { shedSeconds, startShedding } from "./engine-shed.ts";
import {
  decide, engineCapabilities, refusedByAnotherRelease, type EngineCapabilities,
} from "./engine-skew.ts";
import { isTimeoutError, readFailureReason, tagFailureReason, type UsageFailureReason } from "./failure-reason.ts";
import { readLiveArrivals } from "./live-arrivals.ts";
import {
  LIVE_STALE_MS,
  LIVE_TTL,
  livePublicationCacheFor,
  readLiveSnapshot,
} from "./live-publication.ts";
import {
  r2LiveSource,
  readFreshest,
  tunnelLiveSource,
  type LiveSource,
} from "./live-source.ts";
import { readLiveTrips } from "./live-trips.ts";
import { QUESTIONS } from "./question-catalogue.ts";
import { parseQuestion, type ParsedQuestion } from "./question-params.ts";
import { loadPurgeState, pairReceiptScope, receiptScope, stretchReceiptScope } from "./record-cache.ts";
import type {
  Authorize,
  ProxyBindings,
  PublicCityProvider,
} from "./types.ts";
import {
  isCorridorReason,
  type CityId,
  type LiveTripsRefreshing,
  type ProxyHealthAnswer,
  type ProxyHealthState,
  type RecordConflictAnswer,
} from "../../../contracts/v2.ts";
import { isRecord } from "./validate.ts";

export { cleaningVersion };

const catalogue = [...QUESTIONS.values()];
// How long each index answer stays fresh before it is refreshed, from the Engine's catalogue.
const INDEX_REFRESH_MS = new Map(catalogue.flatMap(({ name, cache }) =>
  cache.kind === "index" && cache.refresh_s !== undefined ? [[name, cache.refresh_s * 1000] as const] : []));
const LIVE_ROUTES = new Set(catalogue.filter(({ cache }) => cache.kind === "live").map(({ name }) => name));
const CITY_CATALOG_KEY = "transit-city-catalog";
const VERSION_HEADER = "x-transit-cleaning-version";
const REVISION_HEADER = "x-transit-answer-revision";
const RECEIPTS_HEADER = "x-transit-record-receipts";
const PENDING_DAYS_HEADER = "x-transit-days-pending";
const MAX_RECORD_BUDGET_MS = 45_000;
const CITIES_REVALIDATE_WAIT_MS = 700;
const CITIES_ENGINE_TIMEOUT_MS = 10_000;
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

/** Forget which answers this isolate has already put in KV, for tests that start from an empty KV. */
export function resetKvWriteMemo(): void {
  refreshState.kvWrites.clear();
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^[0-9]+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}

function answerCacheFor(
  ctx: ProxyContext,
  authorize: Authorize | null,
): AnswerCache {
  return createAnswerCache({
    edgeCache: ctx.cache,
    kvStore: ctx.env.QUESTION_LAST_GOOD ?? null,
    r2Store: ctx.env.QUESTION_ANSWERS ?? null,
    admit: authorize,
    waitUntil: ctx.waitUntil,
    refreshState,
    minSharedWriteEngineMs: parseNonNegativeInt(
      ctx.env.SHARED_CACHE_MIN_ENGINE_MS,
      DEFAULT_SHARED_CACHE_MIN_ENGINE_MS,
    ),
    maxSharedWritesPerWindow: parseNonNegativeInt(
      ctx.env.SHARED_CACHE_MAX_WRITES_PER_MINUTE,
      DEFAULT_SHARED_WRITE_BUDGET,
    ),
  });
}

function publicJson(status: number, body: unknown, headers: HeaderRecord = {}): Response {
  return noStoreJson(body, { status, headers: { ...PUBLIC_HEADERS, ...headers } });
}

function message(status: number, text: string, headers: HeaderRecord = {}): Response {
  return jsonMessage(status, text, { headers: { ...PUBLIC_HEADERS, ...headers } });
}

function parseWarmReason(response: Response, warm: boolean): string | undefined {
  if (!warm) return undefined;
  const reason = response.headers.get("x-transit-warm-reason")?.trim();
  return reason && /^[a-z0-9_-]{1,32}$/.test(reason) ? reason : undefined;
}

function busy(retryAfter: string, reason: UsageFailureReason, timing?: string, warmReason?: string): Response {
  return tagFailureReason(
    message(503, "busy, try again", {
      "retry-after": retryAfter,
      ...(timing && { "server-timing": timing }),
      ...(warmReason && { "x-transit-warm-reason": warmReason }),
    }),
    reason,
  );
}

function engineUnavailable(reason: UsageFailureReason = "engine_error"): Response {
  return tagFailureReason(message(503, "engine unavailable", { "retry-after": "30" }), reason);
}

/** The Engine puts its revision on every answer; a busy without one is the Engine Worker's, whose VM did not answer. */
function engineBusyReason(response: Response): "engine_full" | "engine_busy" | "engine_error" {
  if (response.headers.get("x-transit-busy-reason") === "full") return "engine_full";
  return response.headers.has("x-transit-answer-revision") ? "engine_busy" : "engine_error";
}

/** The Engine Worker answers 504 when the Engine took too long; its other failures are errors. */
function engineFailureReason(response: Response): "timeout" | "engine_error" {
  return response.status === 504 ? "timeout" : "engine_error";
}

function engineTiming(response: Response, started: number): string {
  const allowed = /^(queue|engine);dur=[0-9]{1,8}(?:\.[0-9]{1,3})?$/;
  const durations = (response.headers.get("server-timing") ?? "")
    .split(",").map((metric) => metric.trim()).filter((metric) => allowed.test(metric));
  return [`upstream;dur=${(performance.now() - started).toFixed(2)}`, ...durations].join(", ");
}

/** The one way the proxy calls the Engine. */
export async function fetchEngine(
  env: ProxyBindings,
  path: string | URL,
  { headers = {}, signal, redirect = "manual" }: {
    headers?: HeaderRecord;
    signal?: AbortSignal;
    redirect?: RequestInit["redirect"];
  } = {},
): Promise<{
  response: Response;
  timing: string;
  version: string | null;
  revision: string | null;
  receipts: string | null;
}> {
  if (!env.ENGINE) throw new Error("engine not configured");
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

function answerTiming(source: string, state: string, timing?: string): string {
  return [`src;desc=${source}`, `cache;desc=${state}`, timing].filter(Boolean).join(", ");
}

function publicAnswer(
  body: BodyInit | null,
  contentType: string,
  { stale = false, lastGood = false, cached = false, source, timing }: {
    stale?: boolean;
    lastGood?: boolean;
    cached?: boolean;
    source?: string;
    timing?: string;
  } = {},
): Response {
  const headers: HeaderRecord = { ...PUBLIC_HEADERS, "content-type": contentType };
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

async function hash(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const hmac = { name: "HMAC", hash: "SHA-256" } as const;
const textBytes = new TextEncoder();
const importRateKey = (bytes: BufferSource): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", bytes, hmac, false, ["sign"]);
let rateDayKey: { secret: string; day: string; key: Promise<CryptoKey> } | undefined;

async function visitorLimitKey(secret: string | undefined, address: string | null | undefined): Promise<string> {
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

export function serviceToday(timezone: string): string | null {
  try {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
  } catch {
    return null;
  }
}

interface Refusal {
  status: number;
  headers: [string, string][];
  body: string;
  reason?: UsageFailureReason;
}

/**
 * One rate-limit decision for one request, however many parts of it ask. A refusal is kept as plain values and
 * each caller gets a Response of its own: a caller that cancels or reads its copy never leaves another holding a
 * used body. (A clone would share one tee, whose cancel waits for every branch.)
 */
export function admitOnce(env: ProxyBindings, visitorIp: string | null | undefined, crawler = false): Authorize {
  let decision: Promise<Refusal | null> | undefined;
  const decide = async (): Promise<Refusal | null> => {
    const denied = await admit(env, visitorIp, crawler);
    if (!denied) return null;
    return {
      status: denied.status,
      headers: [...denied.headers],
      body: await denied.text(),
      reason: readFailureReason(denied),
    };
  };
  return async () => {
    const refusal = await (decision ??= decide());
    if (!refusal) return null;
    const response = new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
    return refusal.reason ? tagFailureReason(response, refusal.reason) : response;
  };
}

/**
 * Verified crawlers have a limit of their own, so neither they nor the people behind a shared address use up what
 * the other may ask.
 */
export async function admit(
  env: ProxyBindings,
  visitorIp: string | null | undefined,
  crawler = false,
): Promise<Response | null> {
  try {
    const limiter = crawler ? env.CRAWLER_QUESTION_LIMIT : env.QUESTION_LIMIT;
    if (!limiter) throw new Error("question limiter unavailable");
    const key = await visitorLimitKey(env.TRANSIT1_ENGINE_ACCESS_TOKEN, visitorIp);
    const { success } = await limiter.limit({ key });
    return success ? null : busy("60", "limit");
  } catch {
    return tagFailureReason(message(503, "question limiter unavailable", { "retry-after": "60" }), "limiter_error");
  }
}

export type PublicCitiesResult =
  | {
      error?: undefined;
      body: string;
      stale: boolean;
      lastGood: boolean;
      cached: boolean;
      source: string;
      timing?: string;
      failed: false;
    }
  | {
      error: Response;
      body?: undefined;
      failed?: boolean;
    };

export async function loadPublicCities(
  ctx: ProxyContext,
  origin: string,
  authorize: Authorize | null,
  { forceRefresh = false, revalidateOnStale = false }: {
    forceRefresh?: boolean;
    revalidateOnStale?: boolean;
  } = {},
): Promise<PublicCitiesResult> {
  const answerCache = answerCacheFor(ctx, authorize);
  const key = new Request(`${origin}/__transit_question_cache/v2/unversioned/cities`);
  const result = await answerCache.readSwr({
    freshness: { class: "catalogue" },
    edgeKey: key,
    kvKey: CITY_CATALOG_KEY,
    forceRefresh,
    revalidateWaitMs: revalidateOnStale ? CITIES_REVALIDATE_WAIT_MS : 0,
    textBody: true,
    fetch: async () => {
      const timeout = new AbortController();
      const timer = setTimeout(() => timeout.abort(new Error("cities fetch timed out")), CITIES_ENGINE_TIMEOUT_MS);
      try {
        const { response, timing } = await fetchEngine(ctx.env, "/cities", { signal: timeout.signal });
        if (response.ok && response.headers.get("content-type")?.startsWith("application/json")) {
          const body = await response.text();
          const view = readCatalogueView(body);
          if (view?.hasDefaultProvider) {
            return { ok: true, body, contentType: "application/json", cacheable: true, source: "engine", timing };
          }
        }
      } catch {} finally {
        clearTimeout(timer);
      }
      return {
        ok: false,
        response: tagFailureReason(message(503, "provider catalog unavailable"), "catalogue"),
        failed: true,
      };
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

export function serveQuestion(
  request: Request,
  ctx: ProxyContext,
  { authorize }: { authorize?: Authorize } = {},
): Promise<Response> {
  return answerQuestion(request, ctx, {
    visitorIp: request.headers.get("cf-connecting-ip"),
    crawler: isVerifiedCrawler(request),
    authorize,
  });
}

export const WARM_ROUTE_PREFIX = "/v2/internal/warm/";
const WARM_ROUTES = new Set(catalogue.filter(({ warm }) => warm).map(({ name }) => name));

export async function serveWarmQuestion(
  request: Request,
  ctx: ProxyContext,
): Promise<Response> {
  if (request.method !== "GET") return message(405, "use GET", { allow: "GET" });
  if (!await hasEngineBearer(request, ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN)) return message(401, "unauthorized");
  return answerQuestion(request, ctx, { warm: true });
}

export function serveBoundQuestion(
  request: Request,
  ctx: ProxyContext,
): Promise<Response> {
  const deadline = Number(request.headers.get("x-transit-record-deadline"));
  return answerQuestion(request, ctx, {
    visitorIp: request.headers.get("x-transit-visitor-ip"),
    crawler: request.headers.get(CRAWLER_HEADER) === "1",
    deadline: deadline > Date.now() ? Math.min(deadline, Date.now() + MAX_RECORD_BUDGET_MS) : undefined,
  });
}

export async function probeEngine(
  ctx: Pick<ProxyContext, "env">,
  signal?: AbortSignal,
): Promise<Response> {
  let engine: ProxyHealthState = "unconfigured";
  if (ctx.env.ENGINE && ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN) {
    engine = "unavailable";
    try {
      const { response } = await fetchEngine(ctx.env, "/healthz", { signal });
      const body: unknown = response.ok ? await response.json() : null;
      if (isRecord(body) && typeof body.boot_id === "string") engine = "ok";
    } catch {}
  }
  const health: ProxyHealthAnswer = { engine };
  const reply = noStoreJson(health, { status: engine === "ok" ? 200 : 503, cors: false });
  return engine === "ok" ? reply : tagFailureReason(reply, "engine_error");
}

function isPublicCity(publicCities: ReadonlySet<string>, city: string | null): city is CityId {
  return city !== null && publicCities.has(city);
}

async function serveLive(
  ctx: ProxyContext,
  origin: string,
  question: ParsedQuestion,
  city: CityId,
  authorize: Authorize,
): Promise<Response> {
  if (ctx.env.TRANSIT1_LIVE_ENABLED === "0") {
    return tagFailureReason(message(503, "live publication unavailable"), "live");
  }
  const r2 = r2LiveSource(ctx);
  const tunnel = tunnelLiveSource(ctx);
  if (!r2 && !tunnel) return tagFailureReason(message(503, "live publication unavailable"), "live");
  const key = new Request(`${origin}/__transit_question_cache/v2/live${question.key}`);
  const memoKey = `${key.url}|${tunnel ? ctx.env.LIVE_ORIGIN ?? "" : ""}|${r2 ? ctx.env.TRANSIT1_R2_ENDPOINT ?? "" : ""}`;

  try {
    const reading = (store: LiveSource, onPublished: (publishedAtMs: number | null) => void) => ({
      edgeCache: ctx.cache,
      origin,
      waitUntil: ctx.waitUntil,
      source: store.name,
      onPublished,
    });
    const result = await livePublicationCacheFor(ctx.cache).read({
      edgeCache: ctx.cache,
      edgeKey: key,
      memoKey,
      freshMs: LIVE_TTL * 1000,
      staleMs: LIVE_STALE_MS,
      waitUntil: ctx.waitUntil,
      edgeWriteLabel: "Transit live cache write failed",
      authorize,
      load: async () => {
        if (question.arrivals) {
          const { arrivals } = question;
          const choice = await readFreshest(tunnel, r2, async (store) => {
            let publishedAtMs: number | null = null;
            const board = await readLiveArrivals(store, city, arrivals, reading(store, (at) => {
              publishedAtMs = at;
            }));
            return board ? { value: board, publishedAtMs } : null;
          });
          return choice.read ? { body: JSON.stringify(choice.read.value), source: choice.source } : null;
        }
        if (question.scope) {
          const { scope } = question;
          const choice = await readFreshest(tunnel, r2, async (store) => {
            let publishedAtMs: number | null = null;
            const trips = await readLiveTrips(store, city, scope, reading(store, (at) => {
              publishedAtMs = at;
            }));
            return trips ? { value: trips, publishedAtMs } : null;
          });
          return choice.read ? { body: JSON.stringify(choice.read.value), source: choice.source } : null;
        }
        return readLiveSnapshot(tunnel, r2, city);
      },
    });
    if (result.kind === "denied") return result.response;
    if (result.kind === "missing") {
      return message(404, question.arrivals || question.scope ? "no live trip publication" : "no live publication");
    }
    return publicAnswer(result.body, "application/json", {
      cached: result.cached,
      stale: result.stale,
      source: result.source,
    });
  } catch (error) {
    if (error instanceof CleanObjectChanged) {
      const refreshing: LiveTripsRefreshing = { message: "live trips refreshing", state: "refreshing" };
      return tagFailureReason(publicJson(503, refreshing, { "retry-after": "1" }), "live");
    }
    return tagFailureReason(message(503, "live publication unavailable"), "live");
  }
}

async function answerQuestion(
  request: Request,
  ctx: ProxyContext,
  { visitorIp, crawler = false, deadline: boundDeadline, warm = false, authorize: sharedAuthorize }: {
    visitorIp?: string | null;
    crawler?: boolean;
    deadline?: number;
    warm?: boolean;
    authorize?: Authorize;
  },
): Promise<Response> {
  const url = new URL(request.url);
  if (warm) url.pathname = `/v2/${url.pathname.slice(WARM_ROUTE_PREFIX.length)}`;
  if (request.method === "OPTIONS") {
    return preflightResponse({ "access-control-allow-methods": "GET, OPTIONS" });
  }
  if (request.method !== "GET") return message(405, "use GET", { allow: "GET, OPTIONS" });

  let question: ParsedQuestion | null;
  try {
    question = parseQuestion(url);
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : "invalid question";
    return message(400, error instanceof URIError ? "invalid query encoding" : errMessage);
  }
  if (!question) return message(404, "not found");
  if (warm && (!WARM_ROUTES.has(question.route) ||
      (question.city !== null && !ctx.publicCities.has(question.city)))) return message(404, "not found");

  // The warmer uses the same cache key as public requests and marks upstream fetches so the engine keeps public record capacity free.
  const authorize: Authorize = sharedAuthorize ?? (warm ? () => null : admitOnce(ctx.env, visitorIp, crawler));

  const dated = Boolean(question.start || question.before);
  const deadline = warm && dated ? Date.now() + MAX_RECORD_BUDGET_MS : boundDeadline;
  if (LIVE_ROUTES.has(question.route)) {
    if (!isPublicCity(ctx.publicCities, question.city)) return message(404, "not found");
    return serveLive(ctx, url.origin, question, question.city, authorize);
  }
  if (question.cacheOnly) {
    if (!question.city || !ctx.publicCities.has(question.city)) return message(404, "not found");
    return cachedVehicleIndex(ctx, url.origin, question);
  }

  if (!ctx.env.ENGINE || !ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN) {
    return tagFailureReason(message(503, "engine not configured"), "engine_error");
  }

  const citiesCacheControl =
    question.route === "cities" ? request.headers.get("cache-control") ?? "" : "";
  const [cities, purges] = await Promise.all([
    loadPublicCities(
      ctx, url.origin, authorize,
      {
        // The mirror's warm-up revalidates the public catalog immediately after copying.
        forceRefresh: /(?:^|,)\s*no-cache\s*(?:,|$)/i.test(citiesCacheControl),
        // The website asks with max-stale=0 so a stale edge or KV copy revalidates synchronously.
        revalidateOnStale: /(?:^|,)\s*max-stale=0\s*(?:,|$)/i.test(citiesCacheControl),
      },
    ),
    dated && question.city && ctx.publicCities.has(question.city) && ctx.env.QUESTION_ANSWERS
      ? loadPurgeState(ctx.env.QUESTION_ANSWERS, question.city, {
        edgeCache: ctx.cache,
        origin: url.origin,
        waitUntil: ctx.waitUntil,
      })
      : Promise.resolve<Record<string, string>>({}),
  ]);
  if (question.route === "cities") {
    if (cities.error) return cities.error;
    const view = readCatalogueView(cities.body);
    if (!view) return tagFailureReason(message(503, "provider catalog unavailable"), "catalogue");
    const response = publicAnswer(view.publicJson(url.origin), "application/json", cities);
    if (view.receiptsHeader) {
      response.headers.set(RECEIPTS_HEADER, view.receiptsHeader);
    }
    return response;
  }
  const view = cities.body ? readCatalogueView(cities.body) : null;
  const engine = view?.capabilities ?? engineCapabilities(undefined);
  const index = INDEX_REFRESH_MS.has(question.route);
  const city = view?.provider(question.city);
  if ((dated || index) && view && !city) return message(400, "unknown city");

  const version = view?.version ?? null;
  const revision = view?.revision ?? null;
  // Check purge state before the local cache. A purge rotates the key even in locations that kept an old answer.
  const scope = dated && purges
    ? question.before && question.after
      ? pairReceiptScope(question.before, question.after, view?.receipts(question.city), purges)
      : question.start && question.end
        ? question.stretch
          ? stretchReceiptScope(question.start, question.end, view?.stretchReceipts(question.city), purges)
          : receiptScope(question.start, question.end, view?.receipts(question.city), purges)
        : null
    : null;
  const edition = scope ? `/${await hash(scope)}` : "";
  // Stretch answers are keyed by their stretch receipts. An Engine reading R2 directly publishes
  // none, so its stretch answers stay uncached.
  const canKey = !question.stretch || scope !== null;
  const key = canKey && version && revision && purges !== null
    ? `${version}/${revision}${edition}${question.key}` : null;
  const cacheKey = key ? new Request(`${url.origin}/__transit_question_cache/v2/${key}`) : null;
  const today = dated && city ? serviceToday(city.timezone) : null;
  const closed = today !== null && (question.before && question.after
    ? question.before < today && question.after < today
    : Boolean(question.end && question.end < today));
  // The method registry is built from the same engine code as the answer revision.
  const registry = question.route === "how-we-measure";
  const reusable = closed || registry;
  if (index && key && version && revision && city) {
    return serveIndex(ctx, url.origin, question, engine, version, revision, city, authorize, warm);
  }

  const storageKey = key && (ctx.env.QUESTION_ANSWERS || ctx.env.QUESTION_LAST_GOOD) ? await hash(key) : null;
  const r2Key = reusable && storageKey ? `${SHARED_ANSWER_PREFIX}${storageKey}` : null;
  const answerCache = answerCacheFor(ctx, authorize);

  // A kept answer outlives the visitor who asked: its Engine call ignores the visitor leaving.
  const keepsAnswer = Boolean(cacheKey || r2Key || storageKey);
  // Verified crawlers never pay to persist answers into R2 or KV (Edge Cache only), and check
  // admission before touching R2 so a rate-limited bot burst cannot rack up Class B R2 reads.
  const persist: PersistMode = warm
    ? "awaited"
    : crawler
      ? "none"
      : registry || (question.stretch && reusable)
        ? "always"
        : "budgeted";
  const result = await answerCache.readVersioned({
    freshness: reusable ? "settled" : "open",
    persist,
    admitBeforeShared: crawler && !warm,
    edgeKey: cacheKey,
    kvKey: storageKey,
    r2Key,
    signal: request.signal,
    fallbackResponse: () => engineUnavailable("engine_error"),
    fetch: async function ask(duringPause = false): Promise<VersionedFetchResult> {
      const decision = decide(question, engine);
      if (decision.kind === "unavailable") {
        return decision.conflict
          ? { ok: false, response: publicJson(409, decision.conflict) }
          : { ok: false, fallback: true };
      }
      if (!warm && !duringPause) {
        const wait = await shedSeconds(ctx.cache, url.origin);
        // The Engine said it was full moments ago. A kept answer spares it a question; without one a
        // person still asks, and a crawler gets a quick busy.
        if (wait > 0) {
          return {
            ok: false,
            fallback: true,
            response: busy(String(wait), "paused", answerTiming("shed", "miss")),
            ...(!crawler && { otherwise: () => ask(true) }),
          };
        }
      }
      const headers: HeaderRecord = {};
      if (deadline) headers["x-transit-record-deadline"] = String(deadline);
      const requirePublicCity = dated && !view;
      if (requirePublicCity) headers["x-transit-require-public-city"] = "1";
      if (warm) headers["x-transit-warm"] = "1";
      if (crawler) headers[CRAWLER_HEADER] = "1";
      const timeoutSignal = deadline ? AbortSignal.timeout(Math.max(0, deadline - Date.now())) : undefined;
      try {
        const signal = keepsAnswer
          ? timeoutSignal
          : (timeoutSignal
            ? AbortSignal.any([request.signal, timeoutSignal])
            : request.signal);
        const {
          response,
          timing,
          version: reportedVersion,
          revision: reportedRevision,
          receipts: reportedReceipts,
        } = await fetchEngine(
          ctx.env, decision.kind === "narrower" ? decision.upstream : question.upstream, { headers, signal },
        );
        // Without the catalog, only an answer the Engine itself marked proves it checked that the
        // city is public. The Engine Worker's own errors carry no revision.
        if (requirePublicCity && !reportedRevision) {
          return {
            ok: false,
            response: cities.error ?? tagFailureReason(message(503, "provider catalog unavailable"), "catalogue"),
          };
        }
        const retryAfter = response.headers.get("retry-after");
        if (response.status === 503 && retryAfter) {
          await response.body?.cancel();
          // Only the Engine's full line means overload. A question still running, short of memory,
          // or an unreachable origin (the Engine Worker fails over by itself) says busy without it.
          const busyReason = engineBusyReason(response);
          if (!warm && busyReason === "engine_full") {
            startShedding(ctx.cache, url.origin, ctx.waitUntil);
          }
          return {
            ok: false,
            response: busy(retryAfter, busyReason, answerTiming("engine", "miss", timing), parseWarmReason(response, warm)),
          };
        }
        if ((question.networkCorridors || question.layerMap) && response.status === 409) {
          const conflictBody: unknown = await response.json();
          if (
            isRecord(conflictBody) &&
            isCorridorReason(conflictBody.reason) &&
            conflictBody.reason !== "network_corridors_unsupported"
          ) {
            const errorMessage = typeof conflictBody.message === "string" ? conflictBody.message : undefined;
            const conflict: RecordConflictAnswer = {
              reason: conflictBody.reason,
              ...(errorMessage !== undefined ? { message: errorMessage } : {}),
            };
            return { ok: false, response: publicJson(409, conflict) };
          }
        }
        if (response.status === 400) {
          const other = refusedByAnotherRelease(question, revision, reportedRevision);
          if (other?.kind === "unavailable") {
            await response.body?.cancel();
            return other.conflict
              ? { ok: false, response: publicJson(409, other.conflict) }
              : { ok: false, fallback: true };
          }
          return { ok: false, response: publicEngineError(await response.json().catch(() => null)) };
        }
        if (!response.ok) {
          await response.body?.cancel();
          if (question.csv && [404, 409, 422].includes(response.status)) {
            return { ok: false, response: message(response.status, "invalid export selection") };
          }
          return { ok: false, fallback: true, response: engineUnavailable(engineFailureReason(response)) };
        }

        const contentType = response.headers.get("content-type");
        const mime = contentType ? (contentType.split(";")[0] ?? "").trim().toLowerCase() : undefined;
        if (!contentType || mime !== (question.csv ? "text/csv" : "application/json")) {
          return { ok: false, fallback: true };
        }
        const body = await response.text();
        const json: unknown = question.csv ? null : JSON.parse(body);
        if (!question.csv && (!json || typeof json !== "object" ||
            Array.isArray(json) !== (question.route === "how-we-measure"))) {
          return { ok: false, fallback: true };
        }
        if (question.map && (!isRecord(json) || !Array.isArray(json.state))) return { ok: false, fallback: true };
        const settled = registry || response.headers.get(PENDING_DAYS_HEADER) === "0";
        const receiptRevision = dated && view?.receiptsRevision;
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
      } catch (error) {
        const reason: UsageFailureReason = timeoutSignal?.aborted || isTimeoutError(error)
          ? "timeout"
          : request.signal.aborted
            ? "left"
            : "engine_error";
        return { ok: false, fallback: true, response: engineUnavailable(reason) };
      }
    },
  });

  if (!result.ok) return result.response;
  return publicAnswer(result.body, result.contentType, result);
}

const indexCacheKey = (origin: string, key: string): Request =>
  new Request(`${origin}/__transit_question_cache/v2/index${key}`);
const indexStoreKey = (key: string): Promise<string> => hash(`index${key}`);

async function cachedVehicleIndex(
  ctx: ProxyContext,
  origin: string,
  question: ParsedQuestion,
): Promise<Response> {
  try {
    const answerCache = answerCacheFor(ctx, null);
    const saved = await answerCache.readCachedSwr({
      edgeKey: indexCacheKey(origin, question.key),
      kvKey: ctx.env.QUESTION_LAST_GOOD ? await indexStoreKey(question.key) : null,
    });
    const body: unknown = saved ? JSON.parse(saved.raw) : null;
    if (saved && isRecord(body) && typeof body.vehicle_state === "string" &&
        (body.vehicles === null || Array.isArray(body.vehicles))) {
      return publicAnswer(JSON.stringify({ vehicles: body.vehicles, vehicle_state: body.vehicle_state }),
        "application/json", { cached: true, stale: saved.stale });
    }
  } catch {
    // A missing or unreadable cache entry must never reach the engine on this path.
  }
  return message(504, "vehicle index not cached");
}

async function serveIndex(
  ctx: ProxyContext,
  origin: string,
  question: ParsedQuestion,
  engine: EngineCapabilities,
  version: string,
  revision: string,
  city: PublicCityProvider,
  authorize: Authorize,
  warm = false,
): Promise<Response> {
  // The canonical cut identifies a single last copy. Its tag controls when it needs refreshing.
  const tag = `${version}/${revision}/${city.record_through ?? ""}`;
  const key = indexCacheKey(origin, question.key);
  const storeKey = ctx.env.QUESTION_LAST_GOOD ? await indexStoreKey(question.key) : null;
  const contentType = "application/json";
  const answerCache = answerCacheFor(ctx, authorize);

  const result = await answerCache.readSwr({
    freshness: { class: "index", freshMs: INDEX_REFRESH_MS.get(question.route) ?? 0, tag },
    edgeKey: key,
    kvKey: storeKey,
    fetch: async () => {
      // Index questions have no unavailable form: an Engine without one refuses it itself.
      const decision = decide(question, engine);
      const narrower = decision.kind === "narrower";
      try {
        const {
          response,
          timing,
          version: reportedVersion,
          revision: reportedRevision,
        } = await fetchEngine(ctx.env, narrower ? decision.upstream : question.upstream, {
          headers: warm ? { "x-transit-warm": "1" } : {},
        });
        const retryAfter = response.headers.get("retry-after");
        if (response.status === 400) {
          return { ok: false, response: publicEngineError(await response.json()), failed: true };
        }
        if (!response.ok || !response.headers.get("content-type")?.startsWith(contentType)) {
          await response.body?.cancel();
          return {
            ok: false,
            response: retryAfter
              ? busy(
                retryAfter,
                engineBusyReason(response),
                answerTiming("engine", "miss", timing),
                parseWarmReason(response, warm),
              )
              : tagFailureReason(message(503, "index unavailable"), engineFailureReason(response)),
            failed: true,
          };
        }
        const body = await response.text();
        const index: unknown = JSON.parse(body);
        if (!index || typeof index !== "object" || Array.isArray(index)) {
          return {
            ok: false,
            response: tagFailureReason(message(503, "index unavailable"), "engine_error"),
            failed: true,
          };
        }
        const matchesCatalog = reportedVersion === version && reportedRevision === revision;
        return {
          ok: true,
          body,
          contentType,
          // A narrower answer holds more than was asked, so it is never kept under the question's key.
          cacheable: matchesCatalog && !narrower,
          stale: !matchesCatalog,
          source: "engine",
          timing,
        };
      } catch (error) {
        return {
          ok: false,
          response: tagFailureReason(
            message(503, "index unavailable"),
            isTimeoutError(error) ? "timeout" : "engine_error",
          ),
          failed: true,
        };
      }
    },
  });

  if (!result.ok) return result.response;
  return publicAnswer(result.body, result.contentType, result);
}

function publicEngineError(payload: unknown): Response {
  return message(400, isRecord(payload) && typeof payload.message === "string" ? payload.message : "invalid question");
}
