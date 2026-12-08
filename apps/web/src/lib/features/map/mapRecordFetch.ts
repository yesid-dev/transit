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

/**
 * Reads the map's Record answer and, while the Record is busy, waits for a turn and asks again
 * on the same steps as Record pages, never before the `Retry-After` window, with a little jitter,
 * and only while the page is visible. `onwaiting` runs each time it starts waiting. After the
 * last step a busy answer ends as unavailable, with the time its last window closes.
 */
export async function readMapRecordPatiently<T>(
	query: string,
	schema: z.ZodType<T>,
	signal: AbortSignal,
	onwaiting: () => void,
	random: () => number = Math.random,
): Promise<MapRecordOutcome<T>> {
	for (let attempt = 0; ; attempt += 1) {
		const reading = await readMapRecord(query, schema, signal);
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
