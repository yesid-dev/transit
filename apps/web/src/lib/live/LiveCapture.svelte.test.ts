import { render } from '@testing-library/svelte';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { CaptureSnapshot } from './captureSnapshot.ts';
import LiveCaptureHarness from './LiveCaptureHarness.svelte';
import { livePause } from './livePause.ts';
import { configureV1Runtime } from './runtime.ts';
import { liveSourceDate } from './sourceDate.ts';

const CITY = parseCityId('fixture-city');

function snapshotAt(publishedAt: string): CaptureSnapshot {
	return {
		version: 2,
		city: CITY,
		published_at: publishedAt,
		stable_vehicle_ids: true,
		feeds: {
			vehicles: {
				family: 'vehicle_positions',
				captured_at: publishedAt,
				source_at: publishedAt,
				fresh_for_seconds: 60,
				source_lag_seconds: 0,
				read_failed: false,
			},
		},
		vehicle_positions: [],
		alerts: [],
	};
}

let restoreRuntime: (() => void) | undefined;

afterEach(() => {
	restoreRuntime?.();
	restoreRuntime = undefined;
	livePause.reset();
	Object.defineProperty(document, 'visibilityState', {
		configurable: true,
		value: 'visible',
	});
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it('stops the 20 s refresh while live updates are paused and refreshes at once on resume', async () => {
	vi.useFakeTimers();
	const fetcher = vi.fn(async () => new Response(null, { status: 503 }));
	vi.stubGlobal('fetch', fetcher);
	render(LiveCaptureHarness, { city: CITY, capture: Promise.resolve(null) });
	await vi.advanceTimersByTimeAsync(20_000);
	expect(fetcher).toHaveBeenCalledTimes(1);

	livePause.set(true);
	await vi.advanceTimersByTimeAsync(120_000);
	expect(fetcher).toHaveBeenCalledTimes(1);

	livePause.set(false);
	await vi.advanceTimersByTimeAsync(0);
	expect(fetcher).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(20_000);
	expect(fetcher).toHaveBeenCalledTimes(3);
});

it('retains the last snapshot on transient failure and backs off on 503 Retry-After', async () => {
	vi.useFakeTimers();
	const initial = snapshotAt('2026-06-21T12:00:00Z');
	const updated = snapshotAt('2026-06-21T12:00:25Z');
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'retry-after': '5' } }))
		.mockResolvedValueOnce(Response.json(updated));
	vi.stubGlobal('fetch', fetcher);

	const { getByTestId } = render(LiveCaptureHarness, {
		city: CITY,
		capture: Promise.resolve(initial),
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(getByTestId('state')).toHaveTextContent('seed:2026-06-21T12:00:00Z');

	await vi.advanceTimersByTimeAsync(20_000);
	expect(fetcher).toHaveBeenCalledTimes(1);
	// Retained snapshot is preserved instead of wiped to null.
	expect(getByTestId('state')).toHaveTextContent('seed:2026-06-21T12:00:00Z');

	await vi.advanceTimersByTimeAsync(4_999);
	expect(fetcher).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(1);
	expect(fetcher).toHaveBeenCalledTimes(2);
	expect(getByTestId('state')).toHaveTextContent('refreshed:2026-06-21T12:00:25Z');
});

it('pauses while hidden and refreshes immediately when visible again', async () => {
	vi.useFakeTimers();
	const fetcher = vi.fn(async () => Response.json(snapshotAt('2026-06-21T12:01:00Z')));
	vi.stubGlobal('fetch', fetcher);
	render(LiveCaptureHarness, { city: CITY, capture: Promise.resolve(null) });
	await vi.advanceTimersByTimeAsync(0);

	Object.defineProperty(document, 'visibilityState', {
		configurable: true,
		value: 'hidden',
	});
	document.dispatchEvent(new Event('visibilitychange'));
	await vi.advanceTimersByTimeAsync(60_000);
	expect(fetcher).toHaveBeenCalledTimes(0);

	Object.defineProperty(document, 'visibilityState', {
		configurable: true,
		value: 'visible',
	});
	document.dispatchEvent(new Event('visibilitychange'));
	await vi.advanceTimersByTimeAsync(0);
	expect(fetcher).toHaveBeenCalledTimes(1);
});

it('reacts to runtime.refresh.epoch even while paused', async () => {
	vi.useFakeTimers();
	let epoch = $state(0);
	restoreRuntime = configureV1Runtime({
		refresh: {
			get epoch() {
				return epoch;
			},
		},
	});
	const fetcher = vi.fn(async () => Response.json(snapshotAt('2026-06-21T12:02:00Z')));
	vi.stubGlobal('fetch', fetcher);
	livePause.set(true);
	render(LiveCaptureHarness, { city: CITY, capture: Promise.resolve(null) });
	await vi.advanceTimersByTimeAsync(0);
	expect(fetcher).toHaveBeenCalledTimes(0);

	epoch = 1;
	await vi.advanceTimersByTimeAsync(0);
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(fetcher).toHaveBeenCalledWith(
		'/api/live?city=fixture-city',
		expect.objectContaining({ cache: 'no-cache' }),
	);
});

it('clears to unavailable when a poll returns 503 without Retry-After', async () => {
	vi.useFakeTimers();
	const initial = snapshotAt('2026-06-21T12:00:00Z');
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ state: 'unavailable' }, { status: 503 }));
	vi.stubGlobal('fetch', fetcher);

	const { getByTestId } = render(LiveCaptureHarness, {
		city: CITY,
		capture: Promise.resolve(initial),
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(getByTestId('state')).toHaveTextContent('seed:2026-06-21T12:00:00Z');

	await vi.advanceTimersByTimeAsync(20_000);
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(getByTestId('state')).toHaveTextContent('refreshed:none');
});

it('answers the layout with no date when the next route has no capture and nothing was refreshed', async () => {
	vi.useFakeTimers();
	// A first reading that has not arrived: neither it nor a refresh is held yet.
	const { rerender } = render(LiveCaptureHarness, {
		city: CITY,
		capture: new Promise<null>(() => {}),
	});
	await rerender({ capture: undefined });
	expect(liveSourceDate(CITY)).toBeNull();
});

it('answers the layout from the capture it holds, not from the page it is leaving', async () => {
	vi.useFakeTimers();
	let page = $state.raw<{ capture: Promise<null> } | undefined>({ capture: Promise.resolve(null) });
	const live = mount(LiveCaptureHarness, {
		target: document.body,
		props: {
			city: CITY,
			get capture() {
				return page!.capture;
			},
		},
	});
	flushSync();
	await vi.advanceTimersByTimeAsync(0);

	// The next page is being drawn: this one still answers, and its own data is already gone.
	page = undefined;
	expect(liveSourceDate(CITY)).toBeNull();
	await unmount(live);
});
