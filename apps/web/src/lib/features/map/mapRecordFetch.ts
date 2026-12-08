import type { z } from 'zod';
import { busyRetryDelay } from '#lib/features/record/recordRetrySteps.ts';
import { retryAfterMs, waitWithSignal } from '#lib/live/livePoll.ts';
import { MAP_RECORD_BUSY } from './recordMapAnswer';

/** What `/api/map-record` brought: an answer, a request to choose a line, busy, or nothing. */
export type MapRecordReading<T> =
	| { kind: 'answer'; answer: T }
	| { kind: 'choose_line' }
	| { kind: 'busy'; retryAfterMs: number | null }
	| { kind: 'unavailable' };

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
		return { kind: 'busy', retryAfterMs: retryAfterMs(response.headers) };
	}
	if (!response.ok) return { kind: 'unavailable' };
	const parsed = schema.safeParse(await response.json());
	return parsed.success ? { kind: 'answer', answer: parsed.data } : { kind: 'unavailable' };
}

/**
 * Reads the map's Record answer and, while the Record is busy, waits for a turn and asks again
 * on the same steps as Record pages, never before the `Retry-After` window. `onwaiting` runs
 * each time it starts waiting. After the last step a busy answer ends as unavailable.
 */
export async function readMapRecordPatiently<T>(
	query: string,
	schema: z.ZodType<T>,
	signal: AbortSignal,
	onwaiting: () => void,
): Promise<Exclude<MapRecordReading<T>, { kind: 'busy' }>> {
	for (let attempt = 0; ; attempt += 1) {
		const reading = await readMapRecord(query, schema, signal);
		if (reading.kind !== 'busy') return reading;
		const delay = busyRetryDelay(attempt, reading.retryAfterMs);
		if (delay === null) return { kind: 'unavailable' };
		onwaiting();
		await waitWithSignal(delay, signal);
	}
}
