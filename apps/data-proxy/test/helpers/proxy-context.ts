import { createProxyContext, type ProxyContext, type ProxyContextOptions } from "../../src/context.ts";
import type { EdgeCache } from "../../src/types.ts";

export interface MemoryCacheEntry {
  ttl: number;
  expiresAt: number;
  bytes: ArrayBuffer;
  status: number;
  headers: Headers;
  response: Response;
}

export interface MemoryEdgeCache extends EdgeCache {
  readonly entries: Map<string, MemoryCacheEntry>;
  delete(request: Request | string): Promise<boolean>;
}

function keyUrl(request: Request | string): string {
  return typeof request === "string" ? request : request.url;
}

export function createMemoryCache(now: () => number = () => Date.now()): MemoryEdgeCache {
  const entries = new Map<string, MemoryCacheEntry>();
  return {
    entries,
    async match(request) {
      const entry = entries.get(keyUrl(request));
      if (!entry || entry.expiresAt <= now()) return undefined;
      return new Response(entry.bytes, { status: entry.status, headers: entry.headers });
    },
    async put(request, response) {
      const cacheControl = response.headers.get("cache-control") ?? "";
      const maxAge = /max-age=(\d+)/.exec(cacheControl)?.[1];
      const ttl = maxAge !== undefined ? Number(maxAge) : Number.POSITIVE_INFINITY;
      const bytes = await response.arrayBuffer();
      const headers = new Headers(response.headers);
      const status = response.status;
      entries.set(keyUrl(request), {
        ttl,
        expiresAt: Number.isFinite(ttl) ? now() + ttl * 1000 : Number.POSITIVE_INFINITY,
        bytes,
        status,
        headers,
        response: new Response(bytes, { status, headers }),
      });
    },
    async delete(request) {
      return entries.delete(keyUrl(request));
    },
  };
}

export interface TestProxyContext {
  readonly ctx: ProxyContext;
  readonly cache: MemoryEdgeCache | null;
  readonly tasks: Promise<unknown>[];
  flush(): Promise<void>;
}

export function createTestContext(
  options: Omit<ProxyContextOptions, "waitUntil" | "cache"> & {
    cache?: MemoryEdgeCache | null;
    now?: () => number;
  } = {},
): TestProxyContext {
  const tasks: Promise<unknown>[] = [];
  const cache = options.cache === undefined ? createMemoryCache(options.now) : options.cache;
  const ctx = createProxyContext({
    ...options,
    cache,
    waitUntil: (promise) => {
      tasks.push(promise);
    },
  });
  return {
    ctx,
    cache,
    tasks,
    async flush() {
      while (tasks.length > 0) {
        const batch = tasks.splice(0);
        await Promise.all(batch);
      }
    },
  };
}
