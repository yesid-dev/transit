import { cacheDelete, cacheMatch, CLOSED_TTL, scheduleCachePut } from "./answer-cache.ts";
import { cleanStorage, type CleanStorage } from "./clean-download-store.ts";
import type { ProxyContext } from "./context.ts";
import {
  formatContentRange,
  formatRangeHeader,
  formatUnsatisfiableRange,
  isForwardableByteRange,
  parseByteRange,
  parseContentRange,
  type ByteRange,
} from "./http-range.ts";
import { CITY_ID_SEGMENT } from "./question-catalogue.ts";
import type { EdgeCache, WaitUntil } from "./types.ts";
import { isRecord } from "./validate.ts";

// Map tiles load from the proxy that answered the catalog: data.yesid.dev for production,
// data1.yesid.dev for staging, so a staging map never reads through the production proxy.
const DATA_ORIGIN = /^https:\/\/data1?\.yesid\.dev$/;

const LEGACY_BASEMAP = new RegExp(
  String.raw`^/data/v1/(${CITY_ID_SEGMENT})/static/basemap/([a-zA-Z0-9_-]+\.pmtiles)$`,
);

export function publicBasemapUrl(
  city: string,
  legacyUrl: unknown,
  origin = "https://data.yesid.dev",
): string | null {
  if (typeof legacyUrl !== "string") return null;
  const match = LEGACY_BASEMAP.exec(legacyUrl);
  const base = DATA_ORIGIN.test(origin) ? origin : "https://data.yesid.dev";
  return match?.[1] === city ? `${base}/v2/${city}/basemap/${match[2]}` : null;
}

export function basemapKey(city: string, file: string): string {
  return `basemaps/v1/${city}/${file}`;
}

const CONDITIONAL_HEADERS = [
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since",
] as const;
const OBJECT_HEADERS = [
  "etag", "cache-control", "content-type", "content-disposition", "content-encoding",
  "content-language", "expires",
] as const;
const READ_START_TIMEOUT_MS = 10_000;
// A basemap can be republished under the same name, so its size and ETag are kept briefly.
const BASEMAP_HEAD_TTL = 300;
// Bytes are keyed by the ETag they belong to, so a kept range can never outlive its object.
const BASEMAP_BODY_TTL = CLOSED_TTL;
// PMTiles readers ask for headers, directories and tiles well under this. A larger range streams through.
export const MAX_CACHEABLE_BASEMAP_BYTES = 8 * 1024 * 1024;
// Conditions only clean storage can judge. Requests carrying them skip the edge copy.
const UNCACHED_CONDITIONS = ["if-match", "if-modified-since", "if-unmodified-since"] as const;

class CleanBasemapFailure extends Error {}

async function unusable(response: Response, kind = `${Math.floor(response.status / 100)}xx`): Promise<never> {
  await response.body?.cancel().catch(() => {});
  throw new CleanBasemapFailure(kind);
}

// Confirm the first bytes arrived before committing to the clean response.
async function readyBody(
  body: ReadableStream<Uint8Array> | null,
  length: number,
): Promise<ReadableStream<Uint8Array>> {
  if (!body) throw new CleanBasemapFailure("invalid response");
  const reader = body.getReader();
  let first: ReadableStreamReadResult<Uint8Array>;
  try {
    do {
      first = await reader.read();
      if (first.done) throw new CleanBasemapFailure("invalid response");
    } while (first.value.byteLength === 0);
  } catch (error) {
    reader.releaseLock();
    throw error;
  }

  const firstChunk = first.value;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(firstChunk);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          reader.releaseLock();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        reader.releaseLock();
        throw error;
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        reader.releaseLock();
      }
    },
  }, { highWaterMark: 0 });

  // Workers derives the wire Content-Length from the stream. Node tests use the standard stream.
  if (typeof FixedLengthStream === "undefined") return stream;
  const fixed = new FixedLengthStream(length);
  void stream.pipeTo(fixed.writable).catch(() => {});
  return fixed.readable;
}

export async function serveCleanBasemap(
  request: Request,
  ctx: Pick<ProxyContext, "env" | "fetch"> & Partial<Pick<ProxyContext, "cache" | "waitUntil">>,
  city: string,
  file: string,
): Promise<Response | null> {
  request.signal.throwIfAborted();
  const storage = cleanStorage(ctx);
  const controller = new AbortController();
  const signal = AbortSignal.any([request.signal, controller.signal]);
  const timer = setTimeout(() => {
    controller.abort(new DOMException("Clean basemap read timed out", "TimeoutError"));
  }, READ_START_TIMEOUT_MS);
  try {
    if (!storage) throw new CleanBasemapFailure("not configured");
    const key = basemapKey(city, file);
    const edge = ctx.cache && !UNCACHED_CONDITIONS.some((name) => request.headers.has(name))
      ? { cache: ctx.cache, waitUntil: ctx.waitUntil ?? null, origin: new URL(request.url).origin }
      : null;
    const response = edge
      ? await readEdgeBasemap(request, storage, key, signal, edge)
      : await readCleanBasemap(request, storage, key, signal);
    if (signal.aborted) {
      await response?.body?.cancel().catch(() => {});
      signal.throwIfAborted();
    }
    return response;
  } catch (error) {
    request.signal.throwIfAborted();
    console.warn("Clean basemap read failed", error instanceof CleanBasemapFailure ? error.message : "read error");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readCleanBasemap(
  request: Request,
  storage: CleanStorage,
  key: string,
  signal: AbortSignal,
): Promise<Response | null> {
  const upstream = new Headers();
  for (const name of CONDITIONAL_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) upstream.set(name, value);
  }
  const range = request.method === "GET" ? request.headers.get("range") : null;
  if (isForwardableByteRange(range)) {
    upstream.set("range", range);
  }

  const response = await storage.request(request.method, key, upstream, signal);
  const headers = new Headers({ "accept-ranges": "bytes" });
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (response.status === 416) {
    await response.body?.cancel();
    headers.set("cache-control", "no-store");
    return new Response(null, { status: 416, headers });
  }

  let metadata = response.headers;
  if (response.status === 304 || response.status === 412) {
    await response.body?.cancel();
    // Conditional S3 responses may omit ETag or Content-Type headers.
    if (!metadata.get("etag") || !metadata.get("content-type")) {
      const head = await storage.request("HEAD", key, new Headers(), signal);
      if (head.status !== 200) return unusable(head);
      metadata = head.headers;
    }
  } else if (response.status !== (upstream.has("range") ? 206 : 200)) {
    return unusable(response);
  }
  if (!metadata.get("etag") || !metadata.get("content-type")) {
    return unusable(response, "invalid response");
  }

  for (const name of OBJECT_HEADERS) {
    const value = metadata.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (response.status === 412) headers.set("cache-control", "no-store");
  if (response.status === 304 || response.status === 412 || request.method === "HEAD") {
    return new Response(null, { status: response.status, headers });
  }
  const length = Number(response.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length <= 0) {
    return unusable(response, "invalid response");
  }
  if (range) {
    // Treat malformed and multiple ranges as a full-object 206 range response.
    const contentRange = upstream.has("range")
      ? response.headers.get("content-range")
      : formatContentRange(0, length, length);
    if (!contentRange || !parseContentRange(contentRange)) {
      return unusable(response, "invalid response");
    }
    headers.set("content-length", String(length));
    headers.set("content-range", contentRange);
  }
  return new Response(await readyBody(response.body, length), { status: range ? 206 : 200, headers });
}

interface BasemapMetadata {
  size: number;
  etag: string;
  /** The object headers a reply carries (OBJECT_HEADERS that clean storage sent). */
  headers: [string, string][];
}

interface EdgeAdapters {
  cache: EdgeCache;
  waitUntil: WaitUntil | null;
  origin: string;
}

const headCacheKey = (origin: string, key: string): Request =>
  new Request(`${origin}/__transit_basemap_cache/v1/head/${key}`);

// One entry per object generation and normalized byte range, so equal ranges written differently share it.
function bodyCacheKey(origin: string, key: string, etag: string, range: ByteRange | null): Request {
  const span = range ? `${range.offset}-${range.offset + range.length - 1}` : "full";
  return new Request(
    `${origin}/__transit_basemap_cache/v1/body/${key}?etag=${encodeURIComponent(etag)}&range=${span}`,
  );
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((tag) => {
    const candidate = tag.trim().replace(/^W\//, "");
    return candidate === "*" || candidate === etag;
  });
}

function parseMetadata(value: unknown): BasemapMetadata | null {
  if (!isRecord(value) || typeof value.etag !== "string" || !value.etag) return null;
  if (typeof value.size !== "number" || !Number.isSafeInteger(value.size) || value.size <= 0) return null;
  if (!Array.isArray(value.headers)) return null;
  const headers: [string, string][] = [];
  for (const entry of value.headers) {
    if (!Array.isArray(entry) || entry.length !== 2) return null;
    const [name, text] = entry as unknown[];
    if (typeof name !== "string" || typeof text !== "string") return null;
    if (!(OBJECT_HEADERS as readonly string[]).includes(name)) return null;
    headers.push([name, text]);
  }
  if (!headers.some(([name]) => name === "content-type")) return null;
  return { size: value.size, etag: value.etag, headers };
}

async function readMetadata(
  storage: CleanStorage,
  key: string,
  signal: AbortSignal,
  { cache, waitUntil, origin }: EdgeAdapters,
): Promise<{ metadata: BasemapMetadata; cached: boolean } | null> {
  const cacheKey = headCacheKey(origin, key);
  const saved = await cacheMatch(cache, cacheKey);
  if (saved) {
    try {
      const metadata = parseMetadata(await saved.json());
      if (metadata) return { metadata, cached: true };
    } catch {}
  }
  const head = await storage.request("HEAD", key, new Headers(), signal);
  if (head.status === 404) {
    await head.body?.cancel().catch(() => {});
    return null;
  }
  if (head.status !== 200) return unusable(head);
  await head.body?.cancel().catch(() => {});
  const etag = head.headers.get("etag");
  const size = Number(head.headers.get("content-length"));
  if (!etag || !head.headers.get("content-type") || !Number.isSafeInteger(size) || size <= 0) {
    throw new CleanBasemapFailure("invalid response");
  }
  const headers: [string, string][] = [];
  for (const name of OBJECT_HEADERS) {
    const value = head.headers.get(name);
    if (value !== null) headers.push([name, value]);
  }
  const metadata: BasemapMetadata = { size, etag, headers };
  scheduleCachePut(cache, cacheKey, JSON.stringify(metadata), {
    ttl: BASEMAP_HEAD_TTL,
    contentType: "application/json",
    waitUntil,
    label: "Transit basemap head cache write failed",
  });
  return { metadata, cached: false };
}

/**
 * Serve a basemap through the edge cache. Its size and ETag come from a short-lived edge copy of
 * the object's HEAD; a byte range comes from an edge copy keyed by that ETag and the normalized
 * range. A miss reads exactly that range from clean storage under If-Match, so bytes of a
 * republished object never mix with the old ones.
 */
async function readEdgeBasemap(
  request: Request,
  storage: CleanStorage,
  key: string,
  signal: AbortSignal,
  edge: EdgeAdapters,
): Promise<Response | null> {
  const found = await readMetadata(storage, key, signal, edge);
  if (!found) return null;
  const { metadata } = found;
  const headers = new Headers(metadata.headers);
  headers.set("accept-ranges", "bytes");

  if (matchesIfNoneMatch(request.headers.get("if-none-match"), metadata.etag)) {
    headers.set("x-transit-cache", found.cached ? "hit" : "miss");
    return new Response(null, { status: 304, headers });
  }
  if (request.method === "HEAD") {
    headers.set("content-length", String(metadata.size));
    headers.set("x-transit-cache", found.cached ? "hit" : "miss");
    return new Response(null, { status: 200, headers });
  }

  // An If-Range for another generation asks for the whole current object instead.
  const rangeHeader = request.headers.get("range");
  const ifRange = request.headers.get("if-range");
  let range: ByteRange | null = null;
  if (rangeHeader !== null && (!ifRange || ifRange.trim() === metadata.etag)) {
    if (isForwardableByteRange(rangeHeader)) {
      const parsed = parseByteRange(rangeHeader, metadata.size);
      if (!parsed) {
        headers.set("cache-control", "no-store");
        headers.set("content-range", formatUnsatisfiableRange(metadata.size));
        return new Response(null, { status: 416, headers });
      }
      range = parsed;
    } else {
      // Treat malformed and multiple ranges as a full-object 206 range response.
      range = { offset: 0, length: metadata.size };
    }
  }
  const length = range ? range.length : metadata.size;
  const status = range ? 206 : 200;
  headers.set("content-length", String(length));
  if (range) headers.set("content-range", formatContentRange(range.offset, range.length, metadata.size));

  const cacheable = length <= MAX_CACHEABLE_BASEMAP_BYTES;
  const bodyKey = cacheable ? bodyCacheKey(edge.origin, key, metadata.etag, range) : null;
  if (bodyKey) {
    const saved = await cacheMatch(edge.cache, bodyKey);
    if (saved?.body && Number(saved.headers.get("content-length") ?? length) === length) {
      headers.set("x-transit-cache", "hit");
      return new Response(saved.body, { status, headers });
    }
    await saved?.body?.cancel().catch(() => {});
  }

  const upstream = new Headers({ "if-match": metadata.etag });
  if (range) upstream.set("range", formatRangeHeader(range.offset, range.length));
  const response = await storage.request("GET", key, upstream, signal);
  if (response.status === 404 || response.status === 412) {
    // Republished or removed since its HEAD was kept: forget it and ask clean storage directly.
    await response.body?.cancel().catch(() => {});
    await cacheDelete(edge.cache, headCacheKey(edge.origin, key));
    return readCleanBasemap(request, storage, key, signal);
  }
  if (response.status !== status) return unusable(response);
  if (Number(response.headers.get("content-length")) !== length) return unusable(response, "invalid response");
  if (range) {
    const served = parseContentRange(response.headers.get("content-range"));
    if (!served || served.start !== range.offset || served.end !== range.offset + range.length - 1 ||
        served.size !== metadata.size) {
      return unusable(response, "invalid response");
    }
  }
  headers.set("x-transit-cache", "miss");
  if (!bodyKey) return new Response(await readyBody(response.body, length), { status, headers });

  const bytes = new Uint8Array(await new Response(response.body).arrayBuffer());
  if (bytes.byteLength !== length) throw new CleanBasemapFailure("invalid response");
  scheduleCachePut(edge.cache, bodyKey, bytes, {
    ttl: BASEMAP_BODY_TTL,
    contentType: headers.get("content-type") ?? "application/octet-stream",
    headers: { "content-length": String(length) },
    waitUntil: edge.waitUntil,
    label: "Transit basemap cache write failed",
  });
  return new Response(bytes, { status, headers });
}
