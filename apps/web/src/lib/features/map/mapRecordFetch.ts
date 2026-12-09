import type { z } from 'zod';
import { busyRetryDelay, retryWindowMs } from '#lib/features/record/recordRetrySteps.ts';
import { retryAfterMs, waitWithSignal } from '#lib/live/livePoll.ts';
import { MAP_RECORD_BUSY } from './recordMapAnswer';

/** What `/api/map-record` brought: an answer, a request to choose a line, busy, or nothing. */
export type MapRecordReading<T> =
	| { kind: 'answer'; answer: T }
	| { kind: 'choose_line' }
	| { kind: 'busy'; retryAfterMs: number | null }
	| { kind: 'unavailable' };

/** The end of a patient read: never busy; unavailable says when asking again is welcome. */
export type MapRecordOutcome<T> =
	| Exclude<MapRecordReading<T>, { kind: 'busy' | 'unavailable' }>
	/** `retryAt` is on the page's monotonic clock (`performance.now()`), never the wall clock. */
	| { kind: 'unavailable'; retryAt?: number };

/** Up to this much is added to each wait, so open tabs do not ask again in step. */
export const RETRY_JITTER_MS = 1_000;

const MAX_CACHE_ENTRIES = 16;
const CACHE_TTL_MS = 5 * 60_000;

interface CachedRecordEntry {
	readonly answer: unknown;
	readonly schema: unknown;
	readonly expiresAt: number;
}

// Scope in-memory answers to the active `fetch` transport so production tabs share one cache
// across layer switches while test suites that stub `globalThis.fetch` stay isolated automatically.
const cachesByFetch = new WeakMap<typeof fetch, Map<string, CachedRecordEntry>>();

function activeCache(): Map<string, CachedRecordEntry> {
	let cache = cachesByFetch.get(globalThis.fetch);
	if (!cache) {
		cache = new Map();
		cachesByFetch.set(globalThis.fetch, cache);
	}
	return cache;
}

function readCachedAnswer<T>(query: string, schema: z.ZodType<T>): T | null {
	const cache = cachesByFetch.get(globalThis.fetch);
	const entry = cache?.get(query);
	if (!cache || !entry) return null;
	if (performance.now() >= entry.expiresAt) {
		cache.delete(query);
		return null;
	}
	if (entry.schema !== schema && !schema.safeParse(entry.answer).success) {
		cache.delete(query);
		return null;
	}
	// Refresh insertion order for LRU eviction.
	cache.delete(query);
	cache.set(query, entry);
	// Preserve the original validated object identity so downstream WeakMap mark/mesh caches hit.
	return entry.answer as T;
}

function writeCachedAnswer(query: string, schema: unknown, answer: unknown): void {
	const cache = activeCache();
	cache.delete(query);
	while (cache.size >= MAX_CACHE_ENTRIES) {
		const oldest = cache.keys().next().value;
		if (oldest === undefined) break;
		cache.delete(oldest);
	}
	cache.set(query, { answer, schema, expiresAt: performance.now() + CACHE_TTL_MS });
}

/** Return a fresh in-memory Record answer synchronously when previously loaded, preserving reference identity. */
export function peekMapRecordCache<T>(query: string, schema: z.ZodType<T>): T | null {
	return readCachedAnswer(query, schema);
}

/** Drop cached `/api/map-record` answers for the active `fetch` implementation. */
export function clearMapRecordCache(): void {
	cachesByFetch.get(globalThis.fetch)?.clear();
}

async function bodyState(response: Response): Promise<unknown> {
	const body: unknown = await response.json().catch(() => null);
	return typeof body === 'object' && body !== null ? Reflect.get(body, 'state') : undefined;
}

export async function readMapRecord<T>(
	query: string,
	schema: z.ZodType<T>,
	signal: AbortSignal,
): Promise<MapRecordReading<T>> {
	const response = await fetch(`/api/map-record?${query}`, { signal });
	if (response.status === 409) return { kind: 'choose_line' };
	if (response.status === 503 && (await bodyState(response)) === MAP_RECORD_BUSY) {
		return { kind: 'busy', retryAfterMs: retryAfterMs(response.headers.get('retry-after')) };
	}
	if (!response.ok) return { kind: 'unavailable' };
	const parsed = schema.safeParse(await response.json());
	return parsed.success ? { kind: 'answer', answer: parsed.data } : { kind: 'unavailable' };
}

/** Resolves once the page is visible: a hidden tab does not ask again. */
function whenVisible(signal: AbortSignal): Promise<void> {
	signal.throwIfAborted();
	if (typeof document === 'undefined' || !document.hidden) return Promise.resolve();
	return new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			document.removeEventListener('visibilitychange', shown);
			signal.removeEventListener('abort', abort);
		};
		const shown = () => {
			if (document.hidden) return;
			cleanup();
			resolve();
		};
		const abort = () => {
			cleanup();
			reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
		};
		document.addEventListener('visibilitychange', shown);
		signal.addEventListener('abort', abort, { once: true });
	});
}

function isStaleAnswer(answer: unknown): boolean {
	return typeof answer === 'object' && answer !== null && Reflect.get(answer, 'stale') === true;
}

/**
 * Reads the map's Record answer and, while the Record is busy, waits for a turn and asks again
 * on the same steps as Record pages, never before the `Retry-After` window, with a little jitter,
 * and only while the page is visible. `onwaiting` runs each time it starts waiting. After the
 * last step a busy answer ends as unavailable, with the time its last window closes.
 * Fresh successful answers are cached in memory briefly so switching layers round-trips instantly;
 * stale fallback answers (`stale: true`) are never cached so Engine recovery surfaces immediately.
 */
export async function readMapRecordPatiently<T>(
	query: string,
	schema: z.ZodType<T>,
	signal: AbortSignal,
	onwaiting: () => void,
	random: () => number = Math.random,
	options?: { readonly skipCache?: boolean },
): Promise<MapRecordOutcome<T>> {
	if (!options?.skipCache) {
		const cached = readCachedAnswer(query, schema);
		if (cached !== null) return { kind: 'answer', answer: cached };
	}
	for (let attempt = 0; ; attempt += 1) {
		const reading = await readMapRecord(query, schema, signal);
		if (reading.kind === 'answer') {
			if (isStaleAnswer(reading.answer)) cachesByFetch.get(globalThis.fetch)?.delete(query);
			else writeCachedAnswer(query, schema, reading.answer);
			return reading;
		}
		if (reading.kind !== 'busy') return reading;
		const delay = busyRetryDelay(attempt, reading.retryAfterMs);
		if (delay === null) {
			const window = retryWindowMs(reading.retryAfterMs);
			return window > 0
				? { kind: 'unavailable', retryAt: performance.now() + window }
				: { kind: 'unavailable' };
		}
		onwaiting();
		await waitWithSignal(delay + Math.round(random() * RETRY_JITTER_MS), signal);
		await whenVisible(signal);
	}
}
