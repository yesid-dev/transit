import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureDisplayState, type CaptureFeed } from '#lib/live/captureSnapshot.ts';
import { load } from './+page.server';

const query = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/engine.ts', () => ({ query }));

const now = '2026-11-27T15:00:00Z';
const trip = { trip_id: '123', route_id: '24', start_time: '10:00:00', direction_id: 0 };

function loadTrip({
	lang = 'en',
	discoveryError = false,
}: { lang?: 'en' | 'fr'; discoveryError?: boolean } = {}) {
	const url = new URL(`https://transit.yesid.dev${lang === 'fr' ? '/fr' : ''}/trip/123`);
	return load({
		params: { id: '123', ...(lang === 'fr' ? { lang } : {}) },
		parent: async () => ({
			providerId: 'stm',
			lang,
			discoveryError,
			provider: discoveryError
				? null
				: { inputs: { trip_updates: true, vehicle_positions: false } },
		}),
		url,
		request: new Request(url),
		setHeaders: vi.fn(),
	} as unknown as Parameters<typeof load>[0]);
}

beforeEach(() => {
	query.mockReset();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(new Date(now));
});
afterEach(() => vi.useRealTimers());

function tripFeed(overrides: Partial<CaptureFeed> = {}): CaptureFeed {
	return {
		family: 'trip_updates',
		captured_at: now,
		source_at: null,
		fresh_for_seconds: 60,
		source_lag_seconds: 0,
		read_failed: false,
		...overrides,
	};
}

it.each([
	['never captured', { captured_at: null }, [], 'no_live_data', 503],
	['future capture', { captured_at: '2026-11-27T15:10:00Z' }, [trip], 'unknown', 503],
	['stale empty', { captured_at: '2026-11-27T14:55:00Z' }, [], 'stale', 503],
	['stale match', { captured_at: '2026-11-27T14:55:00Z' }, [trip], 'stale', 503],
	['current unread', { captured_at: now, read_failed: true }, [trip], 'refresh_unavailable', 503],
	['current empty', { captured_at: now }, [], 'live', 404],
	['current cancellation', { captured_at: now }, [{ ...trip, relationship: 3 }], 'live', 404],
	['current match', { captured_at: now }, [trip], 'live', 307],
] as const)(
	'serves the correct status for %s observations',
	async (_, overrides, trip_updates, old, status) => {
		const feed = tripFeed(overrides);
		expect(captureDisplayState(feed, Date.parse(now))).toBe(old);
		query.mockResolvedValueOnce({
			kind: 'answer',
			answer: {
				city: 'stm',
				trip_updates,
				feed,
			},
		});
		await expect(loadTrip()).rejects.toMatchObject(
			status === 503
				? {
						status,
						body: {
							code: 'TEMPORARILY_UNAVAILABLE',
							message: 'transitstats.ca could not load this trip right now.',
						},
					}
				: { status },
		);
	},
);

it.each([
	['en', 'transitstats.ca could not load this trip right now.'],
	['fr', 'transitstats.ca n’a pas pu charger ce trajet pour le moment.'],
] as const)('marks a discovery failure as temporarily unavailable (%s)', async (lang, message) => {
	await expect(loadTrip({ lang, discoveryError: true })).rejects.toMatchObject({
		status: 503,
		body: { code: 'TEMPORARILY_UNAVAILABLE', message },
	});
});

it.each([
	['an ID the live feed never held', [], 'TRIP_UNAVAILABLE'],
	['a trip the agency cancelled', [{ ...trip, relationship: 3 }], 'TRIP_ENDED'],
] as const)('says the trip ended only with evidence: %s', async (_, trip_updates, code) => {
	query.mockResolvedValueOnce({
		kind: 'answer',
		answer: {
			city: 'stm',
			trip_updates,
			feed: {
				family: 'trip_updates',
				captured_at: now,
				fresh_for_seconds: 60,
				source_lag_seconds: 0,
			},
		},
	});
	await expect(loadTrip()).rejects.toMatchObject({ status: 404, body: { code } });
});
