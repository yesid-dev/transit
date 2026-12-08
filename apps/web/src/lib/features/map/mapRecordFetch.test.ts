import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { busyRetryDelay } from '#lib/features/record/recordRetrySteps.ts';
import { readMapRecordPatiently } from './mapRecordFetch';

const schema = z.object({ measure: z.literal('late') });
const busy = (retryAfter?: string) =>
	Response.json(
		{ state: 'busy' },
		{ status: 503, headers: retryAfter ? { 'retry-after': retryAfter } : {} },
	);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it('waits on the Record pages’ steps and never before the Retry-After window', () => {
	expect(busyRetryDelay(0)).toBe(5_000);
	expect(busyRetryDelay(0, 12_000)).toBe(12_000);
	expect(busyRetryDelay(1, 2_000)).toBe(15_000);
	expect(busyRetryDelay(0, 600_000)).toBe(60_000);
	expect(busyRetryDelay(2)).toBeNull();
});

it('waits for a turn after a busy answer, honours Retry-After, then loads', async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(busy('12'))
		.mockResolvedValueOnce(Response.json({ measure: 'late' }));
	vi.stubGlobal('fetch', fetch);
	const onwaiting = vi.fn();
	const reading = readMapRecordPatiently(
		'city=demo',
		schema,
		new AbortController().signal,
		onwaiting,
	);

	await vi.advanceTimersByTimeAsync(0);
	expect(onwaiting).toHaveBeenCalledOnce();
	expect(fetch).toHaveBeenCalledOnce();
	// Five seconds is the first step, but the Record asked for twelve.
	await vi.advanceTimersByTimeAsync(11_000);
	expect(fetch).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(1_000);
	await expect(reading).resolves.toEqual({ kind: 'answer', answer: { measure: 'late' } });
	expect(fetch).toHaveBeenCalledTimes(2);
});

it('ends as unavailable once every step was busy', async () => {
	const fetch = vi.fn(async () => busy());
	vi.stubGlobal('fetch', fetch);
	const reading = readMapRecordPatiently(
		'city=demo',
		schema,
		new AbortController().signal,
		vi.fn(),
	);
	await vi.advanceTimersByTimeAsync(20_000);
	await expect(reading).resolves.toEqual({ kind: 'unavailable' });
	expect(fetch).toHaveBeenCalledTimes(3);
});

it('keeps a plain outage and a choose-line answer apart from busy', async () => {
	vi.stubGlobal(
		'fetch',
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({ state: 'unavailable' }, { status: 503 }))
			.mockResolvedValueOnce(Response.json({ state: 'choose_line' }, { status: 409 })),
	);
	const signal = new AbortController().signal;
	const onwaiting = vi.fn();
	await expect(readMapRecordPatiently('a', schema, signal, onwaiting)).resolves.toEqual({
		kind: 'unavailable',
	});
	await expect(readMapRecordPatiently('a', schema, signal, onwaiting)).resolves.toEqual({
		kind: 'choose_line',
	});
	expect(onwaiting).not.toHaveBeenCalled();
});

it('stops waiting when the map leaves the reading', async () => {
	const fetch = vi.fn(async () => busy('30'));
	vi.stubGlobal('fetch', fetch);
	const controller = new AbortController();
	const reading = readMapRecordPatiently('a', schema, controller.signal, vi.fn());
	await vi.advanceTimersByTimeAsync(0);
	controller.abort();
	await expect(reading).rejects.toBeDefined();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(fetch).toHaveBeenCalledOnce();
});
