export const CLOSED_TTL = 7 * 24 * 60 * 60;
export const OPEN_TTL = 30;
export const LAST_GOOD_TTL = 30 * 24 * 60 * 60;
// Scope shared R2 objects to a cache-only prefix with a matching bucket lifecycle rule.
export const SHARED_ANSWER_PREFIX = "settled/v1/";
export const FRESH_UNTIL_HEADER = "x-transit-cache-fresh-until";

const INDEX_REVISION_HEADER = "x-transit-cache-index-revision";
const MAX_FAILED_REFRESHES = 256;

export function createRefreshState() {
  return {
    refreshing: new Set(),
    failedRefreshes: new Map(),
  };
}

export function defaultEdgeCache() {
  return globalThis.caches?.default ?? null;
}

export async function cacheMatch(cache, key) {
  try {
    return await cache?.match(key);
  } catch {
    return undefined;
  }
}

export async function cachePut(cache, key, body, { ttl, contentType, headers = {} }) {
  if (!cache || !key) return;
  const responseHeaders = {
    "cache-control": `public, max-age=${ttl}`,
    ...(contentType !== undefined && { "content-type": contentType }),
    ...headers,
  };
  await cache.put(key, new Response(body, { headers: responseHeaders }));
}

export function scheduleCachePut(cache, key, body, {
  ttl,
  contentType,
  headers = {},
  waitUntil = null,
  label = "Transit cache write failed",
}) {
  if (!cache || !key) return;
  const write = cachePut(cache, key, body, { ttl, contentType, headers })
    .catch(() => console.warn(label));
  if (waitUntil) waitUntil(write);
}

export async function cacheDelete(cache, key) {
  try {
    await cache?.delete?.(key);
  } catch {}
}

/**
 * Mark a JSON object body with `stale: true` using structured parsing while preserving
 * exact numeric tokens via JSON.rawJSON when supported by the runtime.
 */
function markJsonStale(raw) {
  const reviver = typeof JSON.rawJSON === "function"
    ? (_key, value, context) =>
      typeof value === "number" && context?.source ? JSON.rawJSON(context.source) : value
    : undefined;
  const parsed = JSON.parse(raw, reviver);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
  const { stale: _ignored, ...rest } = parsed;
  return JSON.stringify({ stale: true, ...rest });
}

export function createAnswerCache({
  edgeCache = null,
  kvStore = null,
  r2Store = null,
  admit = null,
  waitUntil = null,
  now = () => Date.now(),
  refreshState = createRefreshState(),
} = {}) {
  const schedule = (promise) => {
    const handled = Promise.resolve(promise).catch(() => {});
    if (waitUntil) waitUntil(handled);
    return handled;
  };

  async function safeKvGet(key) {
    if (!kvStore || !key) return null;
    try {
      return await kvStore.getWithMetadata(key);
    } catch {
      console.warn("Last-good transit answer read failed");
      return null;
    }
  }

  function writeEdge(key, ttl, body, contentType, headers, label) {
    scheduleCachePut(edgeCache, key, body, {
      ttl,
      contentType,
      headers,
      waitUntil: schedule,
      label,
    });
  }

  function writeKv(key, value, options, label) {
    if (!kvStore || !key) return;
    schedule(kvStore.put(key, value, options).catch(() => console.warn(label)));
  }

  function refreshInBackground(key, generation, refresh) {
    const { refreshing, failedRefreshes } = refreshState;
    const failure = failedRefreshes.get(key);
    const lastGood = failure?.generation === generation && failure.until > now();
    if (refreshing.has(key)) return lastGood;
    refreshing.add(key);
    schedule(
      refresh()
        .then((failed) => {
          if (failed === undefined) return; // Admission can stop a refresh before it reaches the engine.
          if (!failed) {
            failedRefreshes.delete(key);
            return;
          }
          // Remember failures for this saved copy without rewriting the cached body.
          failedRefreshes.delete(key);
          if (failedRefreshes.size >= MAX_FAILED_REFRESHES) {
            failedRefreshes.delete(failedRefreshes.keys().next().value);
          }
          failedRefreshes.set(key, { generation, until: now() + OPEN_TTL * 1000 });
        })
        .catch(() => console.warn("Transit cache refresh failed"))
        .finally(() => refreshing.delete(key)),
    );
    return lastGood;
  }

  async function readShared(r2Key, edgeKey, edgeClosedTtl, kvTtl) {
    if (!r2Store || !r2Key) return { state: "disabled" };
    try {
      const object = await r2Store.get(r2Key);
      if (!object) return { state: "miss" };
      const contentType = object.httpMetadata?.contentType;
      const remaining = Math.ceil((object.uploaded.getTime() + kvTtl * 1000 - now()) / 1000);
      if (!contentType || remaining <= 0) {
        await object.body?.cancel?.();
        return { state: "miss" };
      }
      let clientBody = object.body;
      if (edgeCache && edgeKey) {
        const [forClient, forEdge] = object.body.tee();
        clientBody = forClient;
        writeEdge(
          edgeKey,
          Math.min(edgeClosedTtl, remaining),
          forEdge,
          contentType,
          {},
          "Transit question cache write failed",
        );
      }
      return {
        state: "hit",
        result: {
          ok: true,
          body: clientBody,
          contentType,
          cached: true,
          stale: false,
          lastGood: false,
          source: "r2",
        },
      };
    } catch {
      console.warn("Shared transit answer read failed");
      return { state: "error" };
    }
  }

  async function readLastGood(kvKey, fallbackResponse) {
    try {
      const saved = await safeKvGet(kvKey);
      if (saved?.value != null && saved.metadata?.contentType) {
        const { value, metadata: { contentType } } = saved;
        const body = contentType.toLowerCase().startsWith("application/json")
          ? markJsonStale(value)
          : value;
        return {
          ok: true,
          body,
          contentType,
          cached: false,
          stale: false,
          lastGood: true,
          source: "kv",
        };
      }
    } catch {
      console.warn("Last-good transit answer read failed");
    }
    return { ok: false, response: fallbackResponse() };
  }

  async function readCachedSwr({ edgeKey = null, kvKey = null }) {
    const cached = edgeKey && await cacheMatch(edgeCache, edgeKey);
    if (cached) {
      const freshUntil = Number(cached.headers.get(FRESH_UNTIL_HEADER));
      return { raw: await cached.text(), stale: !(freshUntil > now()), source: "edge" };
    }
    const saved = await safeKvGet(kvKey);
    if (saved?.value != null) {
      const freshUntil = saved.metadata?.freshUntil;
      return { raw: saved.value, stale: !(freshUntil > now()), source: "kv" };
    }
    return null;
  }

  async function readSwr({
    edgeKey = null,
    kvKey = null,
    contentType = "application/json",
    freshMs,
    tag = null,
    forceRefresh = false,
    backfillEdgeOnStale = false,
    textBody = false,
    edgeTtl = LAST_GOOD_TTL,
    kvTtl = LAST_GOOD_TTL,
    edgeWriteLabel = "Transit cache write failed",
    kvWriteLabel = "Last-good transit write failed",
    fetch: fetchFresh,
  }) {
    const edgeHeaders = (freshUntil, storedTag) => ({
      [FRESH_UNTIL_HEADER]: String(freshUntil),
      ...(storedTag != null && { [INDEX_REVISION_HEADER]: storedTag }),
    });

    const refill = async () => {
      const denied = admit ? await admit() : null;
      if (denied) return { ok: false, response: denied, failed: undefined };
      const result = await fetchFresh();
      if (!result.ok) {
        return { ok: false, response: result.response, failed: result.failed ?? true };
      }
      const resolvedType = result.contentType ?? contentType;
      if (result.cacheable !== false) {
        const freshUntil = now() + freshMs;
        writeEdge(edgeKey, edgeTtl, result.body, resolvedType, edgeHeaders(freshUntil, tag), edgeWriteLabel);
        const metadata = tag != null ? { freshUntil, tag } : { freshUntil };
        writeKv(kvKey, result.body, { expirationTtl: kvTtl, metadata }, kvWriteLabel);
      }
      return {
        ok: true,
        body: result.body,
        contentType: resolvedType,
        cached: false,
        stale: Boolean(result.stale),
        lastGood: false,
        source: result.source ?? "engine",
        timing: result.timing,
        failed: false,
      };
    };

    if (forceRefresh) return refill();

    const triggerBackground = (storedTag, freshUntil) => {
      const refreshKey = edgeKey?.url ?? kvKey ?? "swr";
      const generation = tag != null ? `${tag}/${storedTag}/${freshUntil}` : freshUntil;
      return refreshInBackground(refreshKey, generation, async () => {
        const result = await refill();
        if (!result.ok) await result.response?.body?.cancel?.();
        return result.failed;
      });
    };

    const cached = edgeKey && await cacheMatch(edgeCache, edgeKey);
    if (cached) {
      const freshUntil = Number(cached.headers.get(FRESH_UNTIL_HEADER));
      const storedTag = tag != null ? cached.headers.get(INDEX_REVISION_HEADER) : null;
      const stale = (tag != null && storedTag !== tag) || !(freshUntil > now());
      const lastGood = stale && triggerBackground(storedTag, freshUntil);
      const body = textBody ? await cached.text() : cached.body;
      return {
        ok: true,
        body,
        contentType: cached.headers.get("content-type") ?? contentType,
        cached: true,
        stale,
        lastGood,
        source: "edge",
      };
    }

    const saved = await safeKvGet(kvKey);
    if (saved?.value != null && (tag == null || Boolean(saved.metadata?.tag))) {
      const freshUntil = saved.metadata?.freshUntil ?? 0;
      const storedTag = tag != null ? saved.metadata.tag : null;
      const stale = (tag != null && storedTag !== tag) || !(freshUntil > now());
      if (!stale || backfillEdgeOnStale) {
        writeEdge(edgeKey, edgeTtl, saved.value, contentType, edgeHeaders(freshUntil, storedTag), edgeWriteLabel);
      }
      const lastGood = stale && triggerBackground(storedTag, freshUntil);
      return {
        ok: true,
        body: saved.value,
        contentType,
        cached: true,
        stale,
        lastGood,
        source: "kv",
      };
    }

    return refill();
  }

  async function readVersioned({
    edgeKey = null,
    kvKey = null,
    r2Key = null,
    reusable = false,
    edgeClosedTtl = CLOSED_TTL,
    edgeOpenTtl = OPEN_TTL,
    kvTtl = LAST_GOOD_TTL,
    awaitSharedWrite = false,
    fallbackResponse,
    fetch: fetchFresh,
  }) {
    const cached = edgeKey && await cacheMatch(edgeCache, edgeKey);
    if (cached) {
      return {
        ok: true,
        body: cached.body,
        contentType: cached.headers.get("content-type"),
        cached: true,
        stale: false,
        lastGood: false,
        source: "edge",
      };
    }

    if (reusable) {
      const shared = await readShared(r2Key, edgeKey, edgeClosedTtl, kvTtl);
      if (shared.state === "hit") return shared.result;
      if (shared.state !== "miss") {
        const saved = await safeKvGet(kvKey);
        if (saved?.value != null && saved.metadata?.settled === true && saved.metadata.contentType) {
          const { value, metadata: { contentType } } = saved;
          writeEdge(edgeKey, edgeClosedTtl, value, contentType, {}, "Transit question cache write failed");
          return {
            ok: true,
            body: value,
            contentType,
            cached: true,
            stale: false,
            lastGood: false,
            source: "kv",
          };
        }
      }
    }

    const denied = admit ? await admit() : null;
    if (denied) return { ok: false, response: denied };

    const result = await fetchFresh();
    if (!result.ok) {
      if (result.fallback) return readLastGood(kvKey, fallbackResponse);
      return { ok: false, response: result.response };
    }

    let timing = result.timing;
    if (result.cacheable && edgeKey) {
      const settled = Boolean(result.settled);
      const ttl = reusable && settled ? edgeClosedTtl : edgeOpenTtl;
      writeEdge(edgeKey, ttl, result.body, result.contentType, {}, "Transit question cache write failed");

      const putKv = () => kvStore && kvKey
        ? kvStore.put(kvKey, result.body, {
          expirationTtl: kvTtl,
          metadata: { contentType: result.contentType, settled: reusable && settled },
        }).catch(() => console.warn("Last-good transit answer write failed"))
        : Promise.resolve();

      if (reusable && r2Store && r2Key && settled) {
        if (awaitSharedWrite) {
          let sharedStored = false;
          try {
            const started = performance.now();
            await r2Store.put(r2Key, result.body, { httpMetadata: { contentType: result.contentType } });
            sharedStored = true;
            const metric = `store;desc=r2;dur=${(performance.now() - started).toFixed(2)}`;
            timing = timing ? `${timing}, ${metric}` : metric;
          } catch {
            console.warn("Shared transit answer write failed");
          }
          if (!sharedStored) schedule(putKv());
        } else {
          timing = timing ? `${timing}, store;desc=r2` : "store;desc=r2";
          schedule(
            r2Store.put(r2Key, result.body, { httpMetadata: { contentType: result.contentType } })
              .catch(() => {
                console.warn("Shared transit answer write failed");
                return putKv();
              }),
          );
        }
      } else if (kvStore && kvKey) {
        schedule(putKv());
      }
    }

    return {
      ok: true,
      body: result.body,
      contentType: result.contentType,
      cached: false,
      stale: false,
      lastGood: false,
      source: result.source ?? "engine",
      timing,
    };
  }

  return {
    readSwr,
    readVersioned,
    readCachedSwr,
  };
}
