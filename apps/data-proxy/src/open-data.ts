import { cacheMatch, CLOSED_TTL, scheduleCachePut } from "./answer-cache.ts";
import { CleanObjectChanged, cleanStorage, type CleanObject, type CleanStorage } from "./clean-download-store.ts";
import type { ProxyContext } from "./context.ts";
import { exposedCorsHeaders, jsonMessage, noStoreHeaders, preflightResponse, type HeaderRecord } from "./cors.ts";
import { isTimeoutError, tagFailureReason } from "./failure-reason.ts";
import { formatContentRange, formatUnsatisfiableRange, parseByteRange, type ByteRange } from "./http-range.ts";
import { CITY_ID_SEGMENT } from "./question-catalogue.ts";
import { serviceDate } from "./question-params.ts";
import { admitOnce } from "./questions.ts";
import type { EdgeCache, WaitUntil } from "./types.ts";
import { isRecord } from "./validate.ts";

const CATALOG_TTL = 300;
const MAX_CACHEABLE_BYTES = 16 * 1024 * 1024;
const OPEN_DATA_PREFIX = "open-data/v1";
const ALLOWED_TABLES = new Set([
  "stop_events.parquet",
  "trip_days.parquet",
  "scheduled_stop_times.parquet",
  "vehicle_positions.parquet",
  "alerts.parquet",
  "feed_polls.parquet",
  "prediction_samples.parquet",
  "segment_runs.parquet",
]);

const HEADERS = noStoreHeaders(exposedCorsHeaders("Retry-After", "X-Transit-Cache"));
const ALLOW = "GET, HEAD, OPTIONS";
const PREFLIGHT_HEADERS: HeaderRecord = {
  "access-control-allow-methods": ALLOW,
  "access-control-allow-headers": "If-Match, If-None-Match, If-Range, Range",
};

const SNAPSHOT_RE = /^\/v2\/open-data\/snapshots\/(transit-[a-f0-9]{16}\.ducklake)$/;
const FILE_RE = new RegExp(
  String.raw`^/v2/open-data/files/(${CITY_ID_SEGMENT})/([0-9]{4}-[0-9]{2}-[0-9]{2})/v([1-9][0-9]?)/([a-z0-9_]+\.parquet)$`,
);

interface OpenDataRoute {
  kind: "catalog" | "ducklake" | "snapshot" | "parquet";
  key: string;
  contentType: string;
  ttl: number;
  /** Whether the name can only ever mean these bytes. */
  immutable: boolean;
  allowRange: boolean;
}

interface HeadMetadata {
  size: number;
  etag: string | null;
  fromCache: boolean;
}

export function isOpenDataPath(pathname: string): boolean {
  return pathname === "/v2/open-data" || pathname.startsWith("/v2/open-data/");
}

function message(status: number, text: string, headers: HeaderRecord = {}): Response {
  return jsonMessage(status, text, { headers: { ...HEADERS, ...headers } });
}

function parseOpenDataRoute(pathname: string, openDataCities: ReadonlySet<string>): OpenDataRoute | null {
  if (pathname === "/v2/open-data/catalog.json") {
    return {
      kind: "catalog",
      key: `${OPEN_DATA_PREFIX}/catalog.json`,
      contentType: "application/json; charset=utf-8",
      ttl: CATALOG_TTL,
      immutable: false,
      allowRange: false,
    };
  }
  if (pathname === "/v2/open-data/catalog.ducklake") {
    return {
      kind: "ducklake",
      key: `${OPEN_DATA_PREFIX}/transit.ducklake`,
      contentType: "application/octet-stream",
      ttl: CATALOG_TTL,
      immutable: false,
      allowRange: true,
    };
  }
  const snap = SNAPSHOT_RE.exec(pathname);
  const snapFile = snap?.[1];
  if (snapFile) {
    return {
      kind: "snapshot",
      key: `${OPEN_DATA_PREFIX}/snapshots/${snapFile}`,
      contentType: "application/octet-stream",
      ttl: CLOSED_TTL,
      immutable: true,
      allowRange: true,
    };
  }
  const file = FILE_RE.exec(pathname);
  const city = file?.[1];
  const day = file?.[2];
  const version = file?.[3];
  const table = file?.[4];
  if (city && day && version && table) {
    if (!openDataCities.has(city)) return null;
    if (!Number.isFinite(serviceDate(day))) return null;
    if (!ALLOWED_TABLES.has(table)) return null;
    return {
      kind: "parquet",
      key: `${city}/${day}/v${version}/${table}`,
      contentType: "application/vnd.apache.parquet",
      ttl: CLOSED_TTL,
      // A closed day can be rebuilt under the same name.
      immutable: false,
      allowRange: true,
    };
  }
  return null;
}

function normalizeEtag(etag: string | null | undefined): string | null {
  if (typeof etag !== "string" || !etag) return null;
  const trimmed = etag.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed;
  return `"${trimmed.replaceAll('"', "")}"`;
}

function namesTag(header: string | null, etag: string | null): boolean {
  if (!header || !etag) return false;
  return header.split(",").some((tag) => {
    const candidate = tag.trim().replace(/^W\//, "");
    return candidate === "*" || candidate === etag;
  });
}

function headCacheRequest(origin: string, key: string): Request {
  return new Request(`${origin}/__transit_open_data_cache/v2/head/${key}`);
}

function bodyCacheRequest(origin: string, key: string, rangeSpec: ByteRange | null): Request {
  const suffix = rangeSpec ? `?range=${rangeSpec.offset}-${rangeSpec.offset + rangeSpec.length - 1}` : "?range=full";
  return new Request(`${origin}/__transit_open_data_cache/v1/body/${key}${suffix}`);
}

async function keptHeadMetadata(cache: EdgeCache | null, cacheKey: Request): Promise<HeadMetadata | null> {
  const cached = await cacheMatch(cache, cacheKey);
  if (cached) {
    try {
      const meta: unknown = await cached.json();
      if (isRecord(meta) && typeof meta.size === "number" && Number.isSafeInteger(meta.size) && meta.size >= 0) {
        const etag = typeof meta.etag === "string" ? meta.etag : null;
        return { size: meta.size, etag, fromCache: true };
      }
    } catch {}
  }
  return null;
}

async function readHeadMetadata(
  store: CleanStorage,
  cache: EdgeCache | null,
  waitUntil: WaitUntil,
  cacheKey: Request,
  route: OpenDataRoute,
): Promise<HeadMetadata | null> {
  const head = await store.head(route.key);
  if (!head || !Number.isSafeInteger(head.size)) return null;
  const meta = { size: head.size, etag: normalizeEtag(head.etag) };
  if (cache) {
    scheduleCachePut(cache, cacheKey, JSON.stringify(meta), {
      ttl: route.immutable ? route.ttl : CATALOG_TTL,
      contentType: "application/json",
      waitUntil,
      label: "Transit open-data head cache write failed",
    });
  }
  return { ...meta, fromCache: false };
}

/**
 * The first look at a file's size and tag is free, for tools that check many files. A second look and every read of
 * a body need the request's one admission. `reread` is that second look: it passes over a kept size and tag that no
 * longer describe the object.
 */
export async function serveOpenData(
  request: Request,
  ctx: ProxyContext,
  visitorIp?: string | null,
  authorize = admitOnce(ctx.env, visitorIp ?? request.headers.get("cf-connecting-ip")),
  reread = false,
): Promise<Response> {
  if (request.method === "OPTIONS") {
    return preflightResponse(PREFLIGHT_HEADERS);
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return message(405, "use GET or HEAD", { allow: ALLOW });
  }

  const url = new URL(request.url);
  if (url.search) return message(400, "query parameters are not supported");
  const route = parseOpenDataRoute(url.pathname, ctx.openDataCities);
  if (!route) return message(404, "not found");

  const store = cleanStorage(ctx);
  if (!store) return tagFailureReason(message(503, "open-data storage unavailable"), "storage");

  try {
    // Non-range JSON catalog path: check Edge cache first.
    if (!route.allowRange) {
      const cacheKey = bodyCacheRequest(url.origin, route.key, null);
      const cached = await cacheMatch(ctx.cache, cacheKey);
      if (cached) {
        const etag = cached.headers.get("etag");
        const baseHeaders: HeaderRecord = {
          ...HEADERS,
          "content-type": route.contentType,
          "x-transit-cache": "hit",
          ...(etag && { etag }),
        };
        if (namesTag(request.headers.get("if-none-match"), etag)) {
          await cached.body?.cancel?.().catch(() => {});
          return new Response(null, { status: 304, headers: baseHeaders });
        }
        if (request.method === "HEAD") {
          const size = cached.headers.get("content-length");
          await cached.body?.cancel?.().catch(() => {});
          return new Response(null, {
            status: 200,
            headers: { ...baseHeaders, ...(size && { "content-length": size }) },
          });
        }
        return new Response(cached.body, { status: 200, headers: baseHeaders });
      }

      const denied = await authorize();
      if (denied) return denied;
      const object = await store.get(route.key);
      if (!object) return message(404, "open-data catalog not published yet");
      const etag = normalizeEtag(object.etag);
      const bodyBytes = new Uint8Array(await new Response(object.body).arrayBuffer());
      const baseHeaders: HeaderRecord = {
        ...HEADERS,
        "content-type": route.contentType,
        "content-length": String(bodyBytes.byteLength),
        "x-transit-cache": "miss",
        ...(etag && { etag }),
      };
      if (ctx.cache && bodyBytes.byteLength <= MAX_CACHEABLE_BYTES) {
        scheduleCachePut(ctx.cache, cacheKey, bodyBytes, {
          ttl: route.ttl,
          contentType: route.contentType,
          headers: {
            ...(etag && { etag }),
            "content-length": String(bodyBytes.byteLength),
          },
          waitUntil: ctx.waitUntil,
          label: "Transit open-data catalog cache write failed",
        });
      }
      if (namesTag(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers: baseHeaders });
      }
      return new Response(request.method === "HEAD" ? null : bodyBytes, {
        status: 200,
        headers: baseHeaders,
      });
    }

    // Range-capable binary objects (.ducklake, immutable snapshots, Parquet files).
    const beingReplaced = (): Response => tagFailureReason(
      message(503, "this file is being replaced, try again later", { "retry-after": "60" }),
      "storage",
    );
    const lookAgain = (): Promise<Response> => serveOpenData(request, ctx, visitorIp, authorize, true);
    const headKey = headCacheRequest(url.origin, route.key);
    const kept = reread ? null : await keptHeadMetadata(ctx.cache, headKey);
    if (reread) {
      const denied = await authorize();
      if (denied) return denied;
    }
    const meta = kept ?? await readHeadMetadata(store, ctx.cache, ctx.waitUntil, headKey, route);
    if (!meta) return reread ? beingReplaced() : message(404, "not found");

    const baseHeaders: HeaderRecord = {
      ...HEADERS,
      "content-type": route.contentType,
      "accept-ranges": "bytes",
      ...(meta.etag && { etag: meta.etag }),
    };

    const ifMatch = request.headers.get("if-match");
    if (ifMatch && !namesTag(ifMatch, meta.etag)) {
      // The reader may know a newer file than the kept tag describes.
      if (kept && !route.immutable) return await lookAgain();
      return message(412, "this file has changed", { ...(meta.etag && { etag: meta.etag }) });
    }

    if (namesTag(request.headers.get("if-none-match"), meta.etag)) {
      return new Response(null, {
        status: 304,
        headers: { ...baseHeaders, "x-transit-cache": meta.fromCache ? "hit" : "miss" },
      });
    }

    if (request.method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          ...baseHeaders,
          "content-length": String(meta.size),
          "x-transit-cache": meta.fromCache ? "hit" : "miss",
        },
      });
    }

    const ifRange = request.headers.get("if-range");
    const useRange = !ifRange || Boolean(meta.etag && normalizeEtag(ifRange) === meta.etag);
    const range = useRange ? parseByteRange(request.headers.get("range"), meta.size) : undefined;
    if (range === null) {
      // The range may lie in a longer file than the kept size describes.
      if (kept && !route.immutable) return await lookAgain();
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, "content-range": formatUnsatisfiableRange(meta.size) },
      });
    }

    const expectedLength = range ? range.length : meta.size;
    const cacheable = expectedLength <= MAX_CACHEABLE_BYTES;
    const bodyKey = cacheable ? bodyCacheRequest(url.origin, route.key, range ?? null) : null;
    if (bodyKey) {
      const cached = await cacheMatch(ctx.cache, bodyKey);
      if (cached) {
        const cachedEtag = cached.headers.get("etag");
        if (meta.etag && cachedEtag === meta.etag) {
          return new Response(cached.body, {
            status: range ? 206 : 200,
            headers: {
              ...baseHeaders,
              "content-length": String(expectedLength),
              "x-transit-cache": "hit",
              ...(range && { "content-range": formatContentRange(range.offset, range.length, meta.size) }),
            },
          });
        }
        await cached.body?.cancel?.().catch(() => {});
      }
    }

    const denied = await authorize();
    if (denied) return denied;

    let object: CleanObject | null = null;
    try {
      // Never join parts of two versions: storage answers only while it holds the one described.
      object = await store.get(route.key, { ...(range && { range }), ...(meta.etag && { ifMatch: meta.etag }) });
    } catch (error) {
      if (!(error instanceof CleanObjectChanged)) throw error;
    }
    if (!object) return reread ? beingReplaced() : await lookAgain();

    const responseHeaders: HeaderRecord = {
      ...baseHeaders,
      "content-length": String(expectedLength),
      "x-transit-cache": "miss",
      ...(range && { "content-range": formatContentRange(range.offset, range.length, meta.size) }),
    };

    if (ctx.cache && bodyKey && cacheable) {
      const bytes = new Uint8Array(await new Response(object.body).arrayBuffer());
      scheduleCachePut(ctx.cache, bodyKey, bytes, {
        ttl: route.ttl,
        contentType: route.contentType,
        headers: {
          ...(meta.etag && { etag: meta.etag }),
          "content-length": String(bytes.byteLength),
        },
        waitUntil: ctx.waitUntil,
        label: "Transit open-data object cache write failed",
      });
      return new Response(bytes, {
        status: range ? 206 : 200,
        headers: { ...responseHeaders, "content-length": String(bytes.byteLength) },
      });
    }

    return new Response(object.body, {
      status: range ? 206 : 200,
      headers: responseHeaders,
    });
  } catch (error) {
    return tagFailureReason(
      message(503, "open-data storage unavailable", { "retry-after": "15" }),
      isTimeoutError(error) ? "timeout" : "storage",
    );
  }
}
