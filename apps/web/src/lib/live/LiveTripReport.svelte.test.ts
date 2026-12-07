import { render } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import { stopIdSchema } from '#lib/schemas/types.ts';
import type { CaptureTripReport } from './captureSnapshot.ts';
import LiveTripReportHarness from './LiveTripReportHarness.svelte';

const CITY = parseCityId('fixture-city');
const STOP = stopIdSchema().parse('S1');

function reportAt(capturedAt: string): CaptureTripReport {
	return {
		version: 2,
		city: CITY,
		feed: {
			family: 'trip_updates',
			captured_at: capturedAt,
			source_at: capturedAt,
			fresh_for_seconds: 60,
			source_lag_seconds: 0,
			read_failed: false,
		},
		trip_updates: [],
	};
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it('retains the seed report on transient error and retries 503 refreshing responses', async () => {
	vi.useFakeTimers();
	const initial = reportAt('2026-06-21T12:00:00Z');
	const refreshedReport = reportAt('2026-06-21T12:00:25Z');
	const fetcher = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(
			Response.json({ state: 'refreshing' }, { status: 503, headers: { 'retry-after': '3' } }),
		)
		.mockResolvedValueOnce(Response.json(refreshedReport))
		.mockResolvedValueOnce(new Response(null, { status: 500 }));
	vi.stubGlobal('fetch', fetcher);

	const seed = Promise.resolve(initial);
	const { getByTestId, rerender } = render(LiveTripReportHarness, {
		city: CITY,
		id: STOP,
		seed,
		now: 1,
		refreshed: true,
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(fetcher).toHaveBeenCalledTimes(1);
	expect(getByTestId('report')).toHaveTextContent('2026-06-21T12:00:00Z');

	await vi.advanceTimersByTimeAsync(3_000);
	expect(fetcher).toHaveBeenCalledTimes(2);
	expect(getByTestId('report')).toHaveTextContent('2026-06-21T12:00:25Z');

	// Next poll fails with 500: the retained refreshed report stays visible instead of wiping to null.
	await rerender({ city: CITY, id: STOP, seed, now: 2, refreshed: true });
	await vi.advanceTimersByTimeAsync(0);
	expect(fetcher).toHaveBeenCalledTimes(3);
	expect(getByTestId('report')).toHaveTextContent('2026-06-21T12:00:25Z');
});
