import { describe, expect, it } from 'vitest';
import { healthView } from './__fixtures__/feedHealth.ts';
import { captureDisplayState, feedState, type CaptureFeed } from './captureSnapshot.ts';
import {
	captureFeedHealth,
	storeFeedHealth,
	type FeedHealth,
	type StoreFamilyEvidence,
} from './feedHealth.ts';

const NOW = Date.parse('2026-06-21T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

function feed(family: CaptureFeed['family'], overrides: Partial<CaptureFeed> = {}): CaptureFeed {
	return {
		family,
		captured_at: ago(10),
		source_at: ago(10),
		fresh_for_seconds: 60,
		source_lag_seconds: 0,
		read_failed: false,
		expected_every_seconds: 30,
		...overrides,
	};
}

describe('Feed health from a capture answer', () => {
	// Every state of the capture vocabulary maps to exactly one Feed health state. A late capture
	// that Transit also could not read is a refresh that did not work, as the live store reads it.
	const rows = [
		{ name: 'no feed', input: undefined, old: 'not_tracked', health: 'not-tracked' },
		{
			name: 'never captured',
			input: { captured_at: null, source_at: null },
			old: 'no_live_data',
			health: 'failed-no-data',
		},
		{
			name: 'captured in the future',
			input: { captured_at: ago(-600), source_at: ago(-600) },
			old: 'unknown',
			health: 'stale',
		},
		{
			name: 'late',
			input: { captured_at: ago(900), source_at: ago(900) },
			old: 'stale',
			health: 'stale',
		},
		{
			name: 'late and unread',
			input: { captured_at: ago(900), source_at: ago(900), read_failed: true },
			old: 'stale',
			health: 'refresh-unavailable',
		},
		{
			name: 'current but unread',
			input: { read_failed: true },
			old: 'refresh_unavailable',
			health: 'refresh-unavailable',
		},
		{ name: 'current', input: {}, old: 'live', health: 'live' },
	] as const;

	for (const family of ['vehicle_positions', 'trip_updates'] as const) {
		it.each(rows)(`maps a $name ${family} capture to $health`, ({ input, old, health }) => {
			const entry = input === undefined ? undefined : feed(family, input);
			const previous =
				family === 'vehicle_positions' ? captureDisplayState(entry, NOW) : feedState(entry, NOW);
			expect(previous).toBe(old);
			expect(captureFeedHealth(entry, NOW).state).toBe(health);
		});
	}

	it('keeps the reading of each case for the screens that ask whether data is late', () => {
		const late = captureFeedHealth(feed('trip_updates', { captured_at: ago(900) }), NOW);
		expect(healthView(late)).toMatchObject({ isStale: true, retained: true, notice: 'stale' });
		const unread = captureFeedHealth(feed('trip_updates', { read_failed: true }), NOW);
		expect(healthView(unread)).toMatchObject({
			isStale: false,
			notice: 'refresh-unavailable',
			gap: 'transit',
		});
		const unknown = captureFeedHealth(feed('trip_updates', { captured_at: ago(-600) }), NOW);
		expect(healthView(unknown)).toMatchObject({ isStale: true, ageSeconds: null });
	});

	it.each([
		['source_unreadable', 'source-unreadable'],
		['source_unreachable', 'source-unreachable'],
		[undefined, 'unknown'],
	] as const)('says whose gap a late capture is (%s)', (failure, gap) => {
		const health = captureFeedHealth(
			feed('vehicle_positions', {
				captured_at: ago(900),
				source_at: ago(900),
				attempted_at: ago(5),
				attempt_failure: failure,
			}),
			NOW,
		);
		expect(health).toMatchObject({ state: 'stale', gap });
	});

	it('says it is Transit when Transit also failed, whatever the source did', () => {
		const health = captureFeedHealth(
			feed('trip_updates', {
				captured_at: ago(900),
				read_failed: true,
				attempted_at: ago(5),
				attempt_failure: 'source_unreachable',
			}),
			NOW,
		);
		expect(health).toMatchObject({ state: 'refresh-unavailable', gap: 'transit' });
	});

	it.each([
		['asked 329 s ago, just under the retry ceiling', ago(329), 60, 'source-unreadable'],
		['asked 330 s ago, at the retry ceiling', ago(330), 60, 'unknown'],
		['asked five minutes ago, during a long outage', ago(300), 60, 'source-unreadable'],
		['asked 599 s ago on a feed fresh for 600 s', ago(599), 600, 'source-unreadable'],
		['asked 600 s ago on a feed fresh for 600 s', ago(600), 600, 'unknown'],
		['not asked for ten minutes', ago(600), 60, 'unknown'],
		['with an attempt 5 s ahead of the clock', ago(-5), 60, 'source-unreadable'],
		['with an attempt 6 s ahead of the clock', ago(-6), 60, 'unknown'],
		['with no time of the last attempt', undefined, 60, 'unknown'],
	] as const)(
		'names a source only while it is still being asked (%s)',
		(_, attempted_at, fresh_for_seconds, gap) => {
			const health = captureFeedHealth(
				feed('vehicle_positions', {
					captured_at: ago(900),
					source_at: ago(900),
					fresh_for_seconds,
					attempted_at,
					attempt_failure: 'source_unreadable',
				}),
				NOW,
			);
			expect(health).toMatchObject({ state: 'stale', gap });
		},
	);

	it('blames no one when the clock is NaN or the capture state is unknown', () => {
		const staleAnswer = feed('vehicle_positions', {
			captured_at: ago(900),
			source_at: ago(900),
			attempted_at: ago(10 * 86_400),
			attempt_failure: 'source_unreadable',
		});
		expect(captureFeedHealth(staleAnswer, Number.NaN)).toMatchObject({
			state: 'stale',
			age: null,
			gap: 'unknown',
		});

		const futureCapture = feed('vehicle_positions', {
			captured_at: ago(-600),
			source_at: ago(-600),
			attempted_at: ago(5),
			attempt_failure: 'source_unreadable',
		});
		expect(captureFeedHealth(futureCapture, NOW)).toMatchObject({
			state: 'stale',
			age: null,
			gap: 'unknown',
		});

		const unparseableCapture = feed('trip_updates', {
			captured_at: 'not-a-timestamp',
			source_at: null,
			attempted_at: ago(5),
			attempt_failure: 'source_unreachable',
		});
		expect(captureFeedHealth(unparseableCapture, NOW)).toMatchObject({
			state: 'stale',
			age: null,
			gap: 'unknown',
		});
	});

	it('reads the age from the frozen source time of a vehicle capture', () => {
		const health = captureFeedHealth(
			feed('vehicle_positions', { captured_at: ago(10), source_at: ago(600) }),
			NOW,
		);
		expect(healthView(health)).toMatchObject({ state: 'stale', ageSeconds: 600 });
	});
});

function evidence(overrides: Partial<StoreFamilyEvidence> = {}): StoreFamilyEvidence {
	return {
		payload: { generated_utc: ago(10) },
		legacyCaptureLimitS: null,
		phase: 'ready',
		consecutiveFailures: 0,
		now: NOW,
		ttlS: 30,
		proxyCacheS: 5,
		staleTtlMultiplier: 3,
		...overrides,
	};
}

/** The live store's earlier name for each state: retained-stale split into two. */
function storeName(health: FeedHealth) {
	return health.state === 'stale' || health.state === 'refresh-unavailable'
		? 'retained-stale'
		: health.state;
}

describe('Feed health from the live store', () => {
	const rows = [
		{
			name: 'nothing asked yet',
			input: { payload: null, phase: 'idle' },
			old: 'never-loaded',
			view: { state: 'never-loaded', isStale: false, retained: false, notice: null },
		},
		{
			name: 'first read failed',
			input: { payload: null, phase: 'failed', consecutiveFailures: 1 },
			old: 'failed-no-data',
			view: {
				state: 'failed-no-data',
				isStale: true,
				retained: false,
				notice: 'refresh-unavailable',
			},
		},
		{
			name: 'retry with nothing held',
			input: { payload: null, phase: 'loading', consecutiveFailures: 1 },
			old: 'retrying',
			view: {
				state: 'retrying',
				isStale: false,
				retained: false,
				notice: 'refresh-unavailable',
				gap: 'unknown',
			},
		},
		{
			name: 'retry with current data held',
			input: { phase: 'loading', consecutiveFailures: 1 },
			old: 'retrying',
			view: {
				state: 'retrying',
				isStale: false,
				retained: true,
				notice: 'refresh-unavailable',
				gap: 'transit',
			},
		},
		{
			name: 'retry with stale data held',
			input: { phase: 'loading', consecutiveFailures: 1, payload: { generated_utc: ago(300) } },
			old: 'retrying',
			view: {
				state: 'retrying',
				isStale: true,
				retained: true,
				notice: 'refresh-unavailable',
				gap: 'transit',
			},
		},
		{
			name: 'current',
			input: {},
			old: 'live',
			view: { state: 'live', isStale: false, retained: true, notice: null, ageSeconds: 10 },
		},
		{
			name: 'behind',
			input: { payload: { generated_utc: ago(300) } },
			old: 'retained-stale',
			view: { state: 'stale', isStale: true, retained: true, notice: 'stale', ageSeconds: 300 },
		},
		{
			name: 'of unknown age',
			input: { payload: { generated_utc: null } },
			old: 'retained-stale',
			view: { state: 'stale', isStale: true, retained: true, notice: 'stale', ageSeconds: null },
		},
		{
			name: 'current after a failed refresh',
			input: { phase: 'failed', consecutiveFailures: 1 },
			old: 'retained-stale',
			view: {
				state: 'refresh-unavailable',
				isStale: false,
				retained: true,
				notice: 'refresh-unavailable',
				gap: 'transit',
			},
		},
		{
			name: 'behind after a failed refresh',
			input: { phase: 'failed', consecutiveFailures: 2, payload: { generated_utc: ago(300) } },
			old: 'retained-stale',
			view: {
				state: 'refresh-unavailable',
				isStale: true,
				retained: true,
				notice: 'refresh-unavailable',
			},
		},
	] as const;

	it.each(rows)('reads $name as $view.state', ({ input, old, view }) => {
		const health = storeFeedHealth(evidence(input as Partial<StoreFamilyEvidence>));
		expect(storeName(health)).toBe(old);
		expect(healthView(health)).toMatchObject(view);
	});

	it('takes the older of the publication and the capture it serves', () => {
		const health = storeFeedHealth(
			evidence({
				payload: {
					generated_utc: ago(10),
					captureFeed: feed('trip_updates', { captured_at: ago(60), source_at: ago(60) }),
				},
			}),
		);
		expect(healthView(health)).toMatchObject({
			state: 'live',
			ageSeconds: 60,
			ageSource: 'serving-capture',
		});
	});

	it('names the source for a late capture the store holds', () => {
		const health = storeFeedHealth(
			evidence({
				payload: {
					generated_utc: ago(10),
					captureFeed: feed('vehicle_positions', {
						captured_at: ago(900),
						source_at: ago(900),
						attempted_at: ago(5),
						attempt_failure: 'source_unreadable',
					}),
				},
			}),
		);
		expect(health).toMatchObject({ state: 'stale', gap: 'source-unreadable' });
	});

	it('names Transit when a store refresh fails while holding an answer that blamed the source', () => {
		const health = storeFeedHealth(
			evidence({
				phase: 'failed',
				consecutiveFailures: 1,
				payload: {
					generated_utc: ago(10),
					captureFeed: feed('vehicle_positions', {
						captured_at: ago(900),
						source_at: ago(900),
						attempted_at: ago(5),
						attempt_failure: 'source_unreadable',
					}),
				},
			}),
		);
		expect(health).toMatchObject({ state: 'refresh-unavailable', behind: true, gap: 'transit' });
	});

	it('gives a null age and unknown gap when a vehicle capture source or publication time is ahead', () => {
		const futureSource = feed('vehicle_positions', {
			captured_at: ago(10),
			source_at: ago(-600),
			attempted_at: ago(5),
			attempt_failure: 'source_unreadable',
		});
		const fromCapture = captureFeedHealth(futureSource, NOW);
		const fromStore = storeFeedHealth(
			evidence({
				payload: { generated_utc: ago(10), captureFeed: futureSource },
			}),
		);
		expect(fromCapture).toMatchObject({ state: 'stale', age: null, gap: 'unknown' });
		expect(fromStore).toMatchObject({ state: 'stale', age: null, gap: 'unknown' });

		const normalFeed = feed('vehicle_positions', {
			captured_at: ago(10),
			source_at: ago(10),
			attempted_at: ago(5),
			attempt_failure: 'source_unreachable',
		});
		const futurePubCapture = captureFeedHealth(normalFeed, NOW, { publishedAt: ago(-600) });
		const futurePubStore = storeFeedHealth(
			evidence({
				payload: {
					generated_utc: ago(10),
					captureFeed: normalFeed,
					capturePublishedAt: ago(-600),
				},
			}),
		);
		expect(futurePubCapture).toMatchObject({ state: 'stale', age: null, gap: 'unknown' });
		expect(futurePubStore).toMatchObject({ state: 'stale', age: null, gap: 'unknown' });

		expect(
			storeFeedHealth(
				evidence({
					now: Number.NaN,
					payload: {
						generated_utc: ago(10),
						captureFeed: feed('vehicle_positions', {
							captured_at: ago(900),
							source_at: ago(900),
							attempted_at: ago(10 * 86_400),
							attempt_failure: 'source_unreadable',
						}),
					},
				}),
			),
		).toMatchObject({ state: 'stale', age: null, gap: 'unknown' });
	});

	it('cannot build a state with facts that belong to another', () => {
		const age = { seconds: 5, timestamp: null, source: 'publication' } as const;
		// @ts-expect-error A live feed carries no gap: nothing is late.
		const liveWithGap: FeedHealth = { state: 'live', age, gap: 'transit' };
		// @ts-expect-error A family that has never loaded has no age.
		const neverLoadedWithAge: FeedHealth = { state: 'never-loaded', age };
		// @ts-expect-error A live feed always has a known age.
		const liveWithoutAge: FeedHealth = { state: 'live' };
		const retryingWithSourceGap: FeedHealth = {
			state: 'retrying',
			// @ts-expect-error A retry with retained data always carries Transit's gap, never the source's.
			retained: { age, behind: true, gap: 'source-unreachable' },
		};
		// @ts-expect-error A retry with nothing held carries no gap.
		const retryingEmptyWithGap: FeedHealth = { state: 'retrying', retained: null, gap: 'transit' };
		expect([
			liveWithGap,
			neverLoadedWithAge,
			liveWithoutAge,
			retryingWithSourceGap,
			retryingEmptyWithGap,
		]).toHaveLength(5);
	});

	it('keeps a declared pause active through [from, until) and one poll interval plus 60 s until the first post-pause capture', () => {
		const pause = {
			from: '2026-12-26T02:00:00-07:00',
			until: '2026-12-26T04:00:00-07:00',
		};
		const during = Date.parse('2026-12-26T09:14:00Z'); // 02:14 -07:00
		const grace = Date.parse('2026-12-26T11:00:30Z'); // 04:00:30 -07:00 (inside 150 + 60 s grace)
		const pastGrace = Date.parse('2026-12-26T11:03:30Z'); // 04:03:30 -07:00 (past 150 + 60 s grace)
		const entry = feed('vehicle_positions', {
			captured_at: '2026-12-26T08:58:00Z',
			source_at: '2026-12-26T08:58:00Z',
			expected_every_seconds: 150,
			fresh_for_seconds: 450,
			paused: pause,
		});
		for (const at of [during, grace]) {
			expect(healthView(captureFeedHealth(entry, at))).toMatchObject({
				state: 'paused',
				isStale: false,
				retained: false,
				notice: null,
			});
			expect(
				healthView(
					storeFeedHealth(
						evidence({
							now: at,
							payload: { generated_utc: entry.captured_at, captureFeed: entry },
						}),
					),
				),
			).toMatchObject({ state: 'paused', isStale: false, retained: false, notice: null });
		}

		// As soon as a capture arrives at or after until (04:00:47), the feed reads as live.
		const firstAfter = feed('vehicle_positions', {
			captured_at: '2026-12-26T11:00:47Z',
			source_at: '2026-12-26T11:00:42Z',
			expected_every_seconds: 150,
			fresh_for_seconds: 450,
			paused: pause,
		});
		expect(
			healthView(captureFeedHealth(firstAfter, Date.parse('2026-12-26T11:00:50Z'))),
		).toMatchObject({ state: 'live', isStale: false });

		// Once poll interval + 60 s elapses without a post-pause capture, the feed reads as stale.
		expect(healthView(captureFeedHealth(entry, pastGrace))).toMatchObject({
			state: 'stale',
			isStale: true,
		});
		expect(
			healthView(
				storeFeedHealth(
					evidence({
						now: pastGrace,
						payload: { generated_utc: entry.captured_at, captureFeed: entry },
					}),
				),
			),
		).toMatchObject({ state: 'stale', isStale: true });

		// Feeds without a paused field behave identically to before.
		const withoutPause = feed('vehicle_positions', {
			captured_at: '2026-12-26T08:58:00Z',
			source_at: '2026-12-26T08:58:00Z',
		});
		expect(captureFeedHealth(withoutPause, during).state).toBe('stale');
	});
});
