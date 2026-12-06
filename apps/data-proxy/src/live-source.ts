import {
  CleanObjectChanged,
  cleanObjectFromResponse,
  cleanStorage,
  type CleanGetOptions,
  type CleanObject,
  type CleanStorage,
} from "./clean-download-store.ts";
import type { ProxyContext } from "./context.ts";
import { formatRangeHeader } from "./http-range.ts";

/** How long a tunnel copy may go unpublished before the R2 fallback is also read. */
export const LIVE_ORIGIN_STALE_SECONDS = 90;
export const LIVE_ORIGIN_TIMEOUT_MS = 2_500;
/** Bound on a whole tunnel object read without a declared length. */
const MAX_UNSIZED_BYTES = 8 * 1024 * 1024;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SNAPSHOT_PUBLISHED_AT = /"published_at(?:_utc)?":"([^"]{1,64})"\s*\}\s*$/;

export type LiveSourceName = "tunnel" | "r2";

/** The read half of CleanStorage that live publications need. */
export type LiveStore = Pick<CleanStorage, "get">;

export interface LiveSource extends LiveStore {
  readonly name: LiveSourceName;
  get(key: string, options?: CleanGetOptions): Promise<CleanObject | null>;
}

export interface LiveRead<T> {
  value: T;
  publishedAtMs: number | null;
}

export interface LiveChoice<T> {
  read: LiveRead<T> | null;
  source: LiveSourceName;
}

function originBase(value: string | undefined): URL | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash) {
    return null;
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function bufferedObject(bytes: Uint8Array, etag: string | null): CleanObject {
  return {
    size: bytes.byteLength,
    etag,
    body: new Response(bytes).body,
    json: <T = unknown>() => new Response(bytes).json() as Promise<T>,
  };
}

async function readUnsized(response: Response): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_UNSIZED_BYTES) {
      await reader.cancel();
      throw new Error("Oversized live origin object");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function expectedContentType(key: string): string | null {
  if (key.endsWith(".json")) return "application/json";
  if (key.endsWith(".bin")) return "application/octet-stream";
  return null;
}

/** Read live/v2 files from the publisher's local origin through its Cloudflare Tunnel. */
export function tunnelLiveSource(
  ctx: Pick<ProxyContext, "env" | "fetch">,
  { timeoutMs = LIVE_ORIGIN_TIMEOUT_MS }: { timeoutMs?: number } = {},
): LiveSource | null {
  const base = originBase(ctx.env.LIVE_ORIGIN);
  if (!base) return null;
  const token = ctx.env.TRANSIT1_LIVE_ORIGIN_TOKEN || ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN;
  return {
    name: "tunnel",
    async get(key, options) {
      const url = new URL(key.split("/").map(encodeURIComponent).join("/"), base);
      const headers = new Headers();
      if (token) headers.set("authorization", `Bearer ${token}`);
      const range = options?.range;
      if (range) headers.set("range", formatRangeHeader(range.offset, range.length));
      if (options?.ifMatch) headers.set("if-match", options.ifMatch);
      const response = await ctx.fetch(url, {
        headers,
        // A redirect would carry the bearer token to another host.
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (response.status === 412 && options?.ifMatch) {
        await response.body?.cancel();
        throw new CleanObjectChanged("Live origin object changed");
      }
      if (response.status === 200 || response.status === 206) {
        const expected = expectedContentType(key);
        const rawType = response.headers.get("content-type") ?? "";
        const actual = (rawType.split(";")[0] ?? "").trim().toLowerCase();
        if (expected && actual !== expected) {
          await response.body?.cancel();
          throw new Error(`Unexpected content-type from live origin: ${actual || "missing"}`);
        }
      }
      if (!range && response.status === 200 && !response.headers.has("content-length")) {
        // A compressed relay drops the length; the whole object is small enough to hold.
        const bytes = await readUnsized(response);
        if (!bytes.byteLength) throw new Error("Invalid response from live origin");
        return bufferedObject(bytes, response.headers.get("etag"));
      }
      return cleanObjectFromResponse(response, range, "live origin");
    },
  };
}

export function r2LiveSource(ctx: Pick<ProxyContext, "env" | "fetch">): LiveSource | null {
  const store = cleanStorage(ctx);
  return store ? { name: "r2", get: (key, options) => store.get(key, options) } : null;
}

export function epochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The publication time the publisher appends as the snapshot's last field. */
export function snapshotPublishedAt(text: string): number | null {
  const match = SNAPSHOT_PUBLISHED_AT.exec(text.slice(-256));
  return match ? epochMs(match[1]) : null;
}

export function isFresh(
  publishedAtMs: number | null,
  nowMs = Date.now(),
  staleSeconds = LIVE_ORIGIN_STALE_SECONDS,
): boolean {
  return publishedAtMs !== null && nowMs - publishedAtMs <= staleSeconds * 1000;
}

/**
 * Read the tunnel first. When it fails, has no copy or has gone stale, also read R2 and keep
 * whichever copy was published later; a tie keeps the tunnel copy.
 */
export async function readFreshest<T>(
  tunnel: LiveSource | null,
  r2: LiveSource | null,
  read: (source: LiveSource) => Promise<LiveRead<T> | null>,
  { nowMs = Date.now(), staleSeconds = LIVE_ORIGIN_STALE_SECONDS }: {
    nowMs?: number;
    staleSeconds?: number;
  } = {},
): Promise<LiveChoice<T>> {
  if (!tunnel) {
    if (!r2) throw new Error("No live source configured");
    return { read: await read(r2), source: "r2" };
  }
  let primary: LiveRead<T> | null = null;
  let failure: unknown = null;
  try {
    primary = await read(tunnel);
  } catch (error) {
    failure = error;
  }
  if (!r2) {
    if (failure !== null) throw failure;
    return { read: primary, source: "tunnel" };
  }
  if (failure === null && primary && isFresh(primary.publishedAtMs, nowMs, staleSeconds)) {
    return { read: primary, source: "tunnel" };
  }
  let fallback: LiveRead<T> | null;
  try {
    fallback = await read(r2);
  } catch (error) {
    if (primary) return { read: primary, source: "tunnel" };
    throw error;
  }
  if (!primary) {
    if (!fallback && failure !== null) throw failure;
    return { read: fallback, source: "r2" };
  }
  if (fallback && (fallback.publishedAtMs ?? -Infinity) > (primary.publishedAtMs ?? -Infinity)) {
    return { read: fallback, source: "r2" };
  }
  return { read: primary, source: "tunnel" };
}
