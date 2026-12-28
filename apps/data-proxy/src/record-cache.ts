import { cacheMatch, cachePut, scheduleCachePut } from "./answer-cache.ts";
import type { ProxyContext } from "./context.ts";
import { jsonMessage, noStoreJson, type HeaderRecord } from "./cors.ts";
import { hasEngineBearer } from "./engine-auth.ts";
import { tagFailureReason } from "./failure-reason.ts";
import { serviceDate } from "./question-params.ts";
import type { EdgeCache, R2Store, StretchReceipts, WaitUntil } from "./types.ts";

const DAY = 86_400_000;
// Record purges are rare manual operations and write through to the edge immediately.
// Caching purge state for 5 minutes avoids hammering R2 GetObject every 30s per colo per city.
const PURGE_CACHE_TTL = 300;
const purgeKey = (city: string): string => `purges/v1/${city}.json`;
const purgeCacheKey = (origin: string, city: string): Request =>
  new Request(`${origin}/__transit_purge_cache/v1/${city}`);
const revisionPattern = /^[0-9a-f-]{36}$/i;

export type PurgeDays = Record<string, string>;

// Bumped by a purge, so a read that started before it never writes the older state back to the edge.
let purgeGeneration = 0;

function own(record: Record<string, string> | undefined, key: string): string | null {
  return record && Object.hasOwn(record, key) ? (record[key] ?? null) : null;
}

function recordDays(from: string, to: string): string[] {
  const start = serviceDate(from);
  const length = (serviceDate(to) - start) / DAY + 1;
  if (!(length >= 1 && length <= 400)) return [];
  return Array.from({ length }, (_, index) => new Date(start + index * DAY).toISOString().slice(0, 10));
}

function isValidPurgeDays(days: unknown): days is PurgeDays {
  return Boolean(
    days &&
    typeof days === "object" &&
    !Array.isArray(days) &&
    Object.entries(days).every(([day, revision]) =>
      Number.isFinite(serviceDate(day)) &&
      typeof revision === "string" &&
      revisionPattern.test(revision)),
  );
}

export async function readPurgeState(
  bucket: R2Store,
  city: string,
): Promise<{ days: PurgeDays; etag: string | null }> {
  const object = await bucket.get(purgeKey(city));
  if (!object) return { days: {}, etag: null };
  const days = await object.json();
  if (!isValidPurgeDays(days)) throw new Error("Invalid cache purge state");
  return { days, etag: object.etag ?? null };
}

export async function loadPurgeState(
  bucket: R2Store,
  city: string,
  { edgeCache = null, origin = null, waitUntil = null }: {
    edgeCache?: EdgeCache | null;
    origin?: string | null;
    waitUntil?: WaitUntil | null;
  } = {},
): Promise<PurgeDays | null> {
  const cacheKey = edgeCache && origin ? purgeCacheKey(origin, city) : null;
  const cached = cacheKey ? await cacheMatch(edgeCache, cacheKey) : undefined;
  if (cached) {
    try {
      const days = await cached.json();
      if (isValidPurgeDays(days)) return days;
    } catch {}
  }

  // Each request reads for itself: a read another request started is tied to that request's I/O.
  const generation = purgeGeneration;
  try {
    const { days } = await readPurgeState(bucket, city);
    if (generation === purgeGeneration && cacheKey) {
      scheduleCachePut(edgeCache, cacheKey, JSON.stringify(days), {
        ttl: PURGE_CACHE_TTL,
        contentType: "application/json",
        waitUntil,
        label: "Transit purge cache write failed",
      });
    }
    return days;
  } catch {
    return null;
  }
}

export function receiptScope(
  from: string,
  to: string,
  receipts: Record<string, string> | undefined,
  purges: PurgeDays,
): string | null {
  const days = recordDays(from, to);
  if (!receipts && !days.some((day) => Object.hasOwn(purges, day))) return null;
  return JSON.stringify(days.map((day) => [own(receipts, day), own(purges, day)]));
}

export function pairReceiptScope(
  before: string,
  after: string,
  receipts: Record<string, string> | undefined,
  purges: PurgeDays,
): string | null {
  const days = [before, after];
  if (!receipts && !days.some((day) => Object.hasOwn(purges, day))) return null;
  return JSON.stringify(["pair", ...days.map((day) => [own(receipts, day), own(purges, day)])]);
}

export function stretchReceiptScope(
  from: string,
  to: string,
  stretchReceipts: StretchReceipts | undefined,
  purges: PurgeDays,
): string | null {
  // parsePublicCityCatalog keeps only well-formed stretch receipts.
  if (!stretchReceipts) return null;
  const days = recordDays(from, to);
  if (!days.length) return null;
  const months = [...new Set(days.map((day) => day.slice(0, 7)))];
  return JSON.stringify([
    "stretch",
    days.map((day) => [own(stretchReceipts.days, day), own(purges, day)]),
    months.map((month) => own(stretchReceipts.months, month)),
  ]);
}

export async function purgeRecord(
  request: Request,
  ctx: ProxyContext,
): Promise<Response> {
  const errorReply = (status: number, text: string, headers: HeaderRecord = {}): Response =>
    jsonMessage(status, text, { headers, cors: false });
  if (request.method !== "POST") return errorReply(405, "use POST", { allow: "POST" });
  if (!await hasEngineBearer(request, ctx.env.TRANSIT1_ENGINE_ACCESS_TOKEN)) {
    return errorReply(401, "unauthorized");
  }
  const { origin, searchParams: params } = new URL(request.url);
  const city = params.get("city");
  const from = params.get("from");
  const to = params.get("to");
  const days = from && to ? recordDays(from, to) : [];
  if (params.size !== 3 || !city || !ctx.publicCities.has(city) || !days.length) {
    return errorReply(400, "provide a public city and an ordered date range of at most 400 days");
  }
  const bucket = ctx.env.QUESTION_ANSWERS;
  if (!bucket) return tagFailureReason(errorReply(503, "shared answer cache unavailable"), "storage");
  const revision = crypto.randomUUID();
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await readPurgeState(bucket, city);
      const updated: PurgeDays = { ...saved.days, ...Object.fromEntries(days.map((day) => [day, revision])) };
      const result = await bucket.put(purgeKey(city), JSON.stringify(updated), {
        onlyIf: saved.etag ? { etagMatches: saved.etag } : { etagDoesNotMatch: "*" },
        httpMetadata: { contentType: "application/json" },
      });
      if (result) {
        purgeGeneration += 1;
        if (ctx.cache) {
          await cachePut(ctx.cache, purgeCacheKey(origin, city), JSON.stringify(updated), {
            ttl: PURGE_CACHE_TTL,
            contentType: "application/json",
          }).catch(() => console.warn("Transit purge cache write failed"));
        }
        return noStoreJson({ city, from, to, days: days.length, revision }, { status: 200, cors: false });
      }
    }
    return errorReply(409, "concurrent purge, try again");
  } catch {
    return tagFailureReason(errorReply(503, "shared answer cache unavailable"), "storage");
  }
}
