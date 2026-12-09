import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { busyRetryDelay } from '#lib/features/record/recordRetrySteps.ts';
import {
	RETRY_JITTER_MS,
	clearMapRecordCache,
	peekMapRecordCache,
	readMapRecordPatiently,
} from './mapRecordFetch';

const schema = z.object({ measure: z.literal('late') });
const busy = (retryAfter?: string) =>
	Response.json(
		{ state: 'busy' },
		{ status: 503, headers: retryAfter ? { 'retry-after': retryAfter } : {} },
	);
const noJitter = () => 0;
const read = (signal = new AbortController().signal, onwaiting = vi.fn(), random = noJitter) =>
	readMapRecordPatiently('city=demo', schema, signal, onwaiting, random);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	clearMapRecordCache();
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
	const reading = read(undefined, onwaiting);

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

it('spreads each wait by up to a second so open tabs do not ask in step, never sooner', async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(busy())
		.mockResolvedValueOnce(Response.json({ measure: 'late' }));
	vi.stubGlobal('fetch', fetch);
	const reading = read(undefined, vi.fn(), () => 0.5);
	await vi.advanceTimersByTimeAsync(5_000 + RETRY_JITTER_MS / 2 - 1);
	expect(fetch).toHaveBeenCalledOnce();
	await vi.advanceTimersByTimeAsync(1);
	await expect(reading).resolves.toMatchObject({ kind: 'answer' });
});

it('does not ask again while the tab is hidden, and asks once it is shown', async () => {
	const page = Object.assign(new EventTarget(), { hidden: true });
	vi.stubGlobal('document', page);
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(busy())
		.mockResolvedValueOnce(Response.json({ measure: 'late' }));
	vi.stubGlobal('fetch', fetch);
	const reading = read();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(fetch).toHaveBeenCalledOnce();
	page.hidden = false;
	page.dispatchEvent(new Event('visibilitychange'));
	await expect(reading).resolves.toMatchObject({ kind: 'answer' });
	expect(fetch).toHaveBeenCalledTimes(2);
});

it('ends as unavailable once every step was busy, keeping the last window', async () => {
	const fetch = vi.fn(async () => busy('40'));
	vi.stubGlobal('fetch', fetch);
	const started = performance.now();
	const reading = read();
	// Asks at 0, 40 and 80 s: each Retry-After is longer than its step.
	await vi.advanceTimersByTimeAsync(80_000);
	await expect(reading).resolves.toEqual({ kind: 'unavailable', retryAt: started + 120_000 });
	expect(fetch).toHaveBeenCalledTimes(3);
});

it('ends as unavailable with no window when the Record named none', async () => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => busy()),
	);
	const reading = read();
	await vi.advanceTimersByTimeAsync(20_000);
	await expect(reading).resolves.toEqual({ kind: 'unavailable' });
});

it('keeps a plain outage and a choose-line answer apart from busy', async () => {
	vi.stubGlobal(
		'fetch',
		vi
			.fn()
			.mockResolvedValueOnce(Response.json({ state: 'unavailable' }, { status: 503 }))
			.mockResolvedValueOnce(Response.json({ state: 'choose_line' }, { status: 409 })),
	);
	const onwaiting = vi.fn();
	await expect(read(undefined, onwaiting)).resolves.toEqual({ kind: 'unavailable' });
	await expect(read(undefined, onwaiting)).resolves.toEqual({ kind: 'choose_line' });
	expect(onwaiting).not.toHaveBeenCalled();
});

it('stops waiting when the map leaves the reading', async () => {
	const fetch = vi.fn(async () => busy('30'));
	vi.stubGlobal('fetch', fetch);
	const controller = new AbortController();
	const reading = read(controller.signal);
	await vi.advanceTimersByTimeAsync(0);
	controller.abort();
	await expect(reading).rejects.toBeDefined();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(fetch).toHaveBeenCalledOnce();
});

it('caches successful answers with identical object identity and supports skipCache bypass', async () => {
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ measure: 'late' }))
		.mockResolvedValueOnce(Response.json({ measure: 'late' }));
	vi.stubGlobal('fetch', fetch);

	const first = await read();
	expect(first.kind).toBe('answer');
	const peeked = peekMapRecordCache('city=demo', schema);
	expect(peeked).toBe(first.kind === 'answer' ? first.answer : null);

	const second = await read();
	expect(second.kind === 'answer' ? second.answer : null).toBe(peeked);
	expect(fetch).toHaveBeenCalledTimes(1);

	const refreshed = await readMapRecordPatiently(
		'city=demo',
		schema,
		new AbortController().signal,
		vi.fn(),
		noJitter,
		{ skipCache: true },
	);
	expect(refreshed.kind).toBe('answer');
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(refreshed.kind === 'answer' ? refreshed.answer : null).not.toBe(peeked);
});

it('never caches stale fallback answers so Engine recovery surfaces immediately', async () => {
	const staleSchema = z.object({ measure: z.literal('late'), stale: z.boolean().optional() });
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ measure: 'late', stale: true }))
		.mockResolvedValueOnce(Response.json({ measure: 'late', stale: false }));
	vi.stubGlobal('fetch', fetch);

	const first = await readMapRecordPatiently(
		'city=demo',
		staleSchema,
		new AbortController().signal,
		vi.fn(),
		noJitter,
	);
	expect(first).toEqual({ kind: 'answer', answer: { measure: 'late', stale: true } });
	expect(peekMapRecordCache('city=demo', staleSchema)).toBeNull();

	const second = await readMapRecordPatiently(
		'city=demo',
		staleSchema,
		new AbortController().signal,
		vi.fn(),
		noJitter,
	);
	expect(second).toEqual({ kind: 'answer', answer: { measure: 'late', stale: false } });
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(peekMapRecordCache('city=demo', staleSchema)).toEqual({ measure: 'late', stale: false });
});
