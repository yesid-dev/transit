import {
	feedAge,
	feedGap,
	feedIsStale,
	feedRetained,
	feedWarning,
	type FeedAge,
	type FeedGap,
	type FeedHealth,
	type FeedHealthState,
} from '../feedHealth.ts';
import type { CaptureFeedPause } from '../captureSnapshot.ts';

/** The flat reading of a Feed health that tests assert against, read through its accessors. */
export function healthView(health: FeedHealth) {
	const age = feedAge(health);
	return {
		state: health.state,
		ageSeconds: age?.seconds ?? null,
		ageSource: age?.source ?? null,
		ageTimestamp: age?.timestamp ?? null,
		isStale: feedIsStale(health),
		retained: feedRetained(health),
		notice: feedWarning(health),
		gap: feedGap(health),
	};
}

export interface HealthShape {
	readonly state: FeedHealthState;
	readonly ageSeconds?: number | null;
	readonly ageSource?: FeedAge['source'];
	readonly ageTimestamp?: string | null;
	/** For refresh-unavailable and a retained retry: whether the data held is also late. */
	readonly isStale?: boolean;
	/** For retrying: whether data from before is held. */
	readonly retained?: boolean;
	readonly gap?: FeedGap;
	readonly pause?: CaptureFeedPause;
}

/** A Feed health for a test, built from the few facts that test cares about. */
export function healthFrom(shape: HealthShape): FeedHealth {
	const age: FeedAge | null =
		shape.ageSeconds == null
			? null
			: {
					seconds: shape.ageSeconds,
					timestamp: shape.ageTimestamp ?? null,
					source: shape.ageSource ?? 'publication',
				};
	const gap = shape.gap ?? 'unknown';
	switch (shape.state) {
		case 'live':
			return { state: 'live', age: age ?? { seconds: 0, timestamp: null, source: 'publication' } };
		case 'paused':
			return {
				state: 'paused',
				pause: shape.pause ?? {
					from: '2026-12-26T02:00:00-07:00',
					until: '2026-12-26T04:00:00-07:00',
				},
				age,
			};
		case 'stale':
			return { state: 'stale', age, gap };
		case 'refresh-unavailable':
			return { state: 'refresh-unavailable', age, behind: shape.isStale ?? false, gap };
		case 'retrying':
			return {
				state: 'retrying',
				retained: shape.retained ? { age, behind: shape.isStale ?? false, gap: 'transit' } : null,
			};
		case 'not-tracked':
		case 'never-loaded':
		case 'failed-no-data':
			return { state: shape.state };
	}
}
