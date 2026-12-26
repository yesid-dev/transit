import { cacheMatch, scheduleCachePut } from "./answer-cache.ts";
import type { EdgeCache, WaitUntil } from "./types.ts";

/**
 * How long one Cloudflare location stops sending the Engine the new questions of crawlers after
 * the Engine says its line is full (`x-transit-busy-reason: full`): the waiting line was full or a
 * wait ran out. That is overload, and a crawler can come back later. People keep asking: with
 * everyone held back, one full answer turned away dozens of people whom the Engine had room for.
 */
export const SHED_SECONDS = 5;

// Each isolate stops at once; the edge cache spreads the pause to the location's others.
const shedUntil = new Map<string, number>();

const shedKey = (origin: string): Request => new Request(`${origin}/__transit_engine_shed/v1`);

/** Whole seconds this location still holds back from the Engine; 0 when it may ask. */
export async function shedSeconds(
  edgeCache: EdgeCache | null,
  origin: string,
  now: number = Date.now(),
): Promise<number> {
  let until = shedUntil.get(origin) ?? 0;
  if (until <= now) {
    let shared = 0;
    try {
      const cached = await cacheMatch(edgeCache, shedKey(origin));
      shared = cached ? Number(await cached.text()) : 0;
    } catch {
      // An unreadable flag never holds a question back.
    }
    if (!(shared > now)) return 0;
    until = shared;
    shedUntil.set(origin, until);
  }
  return Math.max(1, Math.ceil((until - now) / 1000));
}

/** Hold this location back from the Engine for SHED_SECONDS after it refused a question. */
export function startShedding(
  edgeCache: EdgeCache | null,
  origin: string,
  waitUntil: WaitUntil | null,
  now: number = Date.now(),
): void {
  const until = now + SHED_SECONDS * 1000;
  if ((shedUntil.get(origin) ?? 0) >= until) return;
  shedUntil.set(origin, until);
  scheduleCachePut(edgeCache, shedKey(origin), String(until), {
    ttl: SHED_SECONDS,
    waitUntil,
    label: "Transit engine shed write failed",
  });
}

/** Forget every pause, for tests. */
export function resetShedding(): void {
  shedUntil.clear();
}
