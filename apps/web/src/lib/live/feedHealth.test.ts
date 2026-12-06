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
		['asked five minutes ago, during a long outage', ago(300), 'source-unreadable'],
		['not asked for ten minutes', ago(600), 'unknown'],
		['with no time of the last attempt', undefined, 'unknown'],
	] as const)('names a source only while it is still being asked (%s)', (_, attempted_at, gap) => {
		const health = captureFeedHealth(
			feed('vehicle_positions', {
				captured_at: ago(900),
				source_at: ago(900),
				attempted_at,
				attempt_failure: 'source_unreadable',
			}),
			NOW,
		);
		expect(health).toMatchObject({ state: 'stale', gap });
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
			view: { state: 'retrying', isStale: false, retained: false, notice: 'refresh-unavailable' },
		},
		{
			name: 'retry with data held',
			input: { phase: 'loading', consecutiveFailures: 1 },
			old: 'retrying',
			view: { state: 'retrying', isStale: false, retained: true, notice: 'refresh-unavailable' },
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

	it('cannot build a state with facts that belong to another', () => {
		const age = { seconds: 5, timestamp: null, source: 'publication' } as const;
		// @ts-expect-error A live feed carries no gap: nothing is late.
		const liveWithGap: FeedHealth = { state: 'live', age, gap: 'transit' };
		// @ts-expect-error A family that has never loaded has no age.
		const neverLoadedWithAge: FeedHealth = { state: 'never-loaded', age };
		// @ts-expect-error A live feed always has a known age.
		const liveWithoutAge: FeedHealth = { state: 'live' };
		expect([liveWithGap, neverLoadedWithAge, liveWithoutAge]).toHaveLength(3);
	});
});
