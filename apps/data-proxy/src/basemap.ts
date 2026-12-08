import { cleanStorage, type CleanStorage } from "./clean-download-store.ts";
import type { ProxyContext } from "./context.ts";
import { formatContentRange, isForwardableByteRange, parseContentRange } from "./http-range.ts";
import { CITY_ID_SEGMENT } from "./question-catalogue.ts";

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
  ctx: Pick<ProxyContext, "env" | "fetch">,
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
    const response = await readCleanBasemap(request, storage, basemapKey(city, file), signal);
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
