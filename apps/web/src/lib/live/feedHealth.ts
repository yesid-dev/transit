import {
	activeFeedPause,
	captureDisplayState,
	captureSourceStale,
	feedState,
	type CaptureFeed,
	type CaptureFeedPause,
} from './captureSnapshot.ts';
import type { LiveDataGap } from '#lib/site/format/gaps.ts';
import { freshnessAgeSeconds } from './freshness.ts';

/**
 * Feed health: what a rider can trust about one feed family right now, derived once from either
 * source a page reads (the live store's family state, or a capture answer's feed entry). Each
 * state carries only the facts that belong to it, so a live feed with a stale notice, or a feed
 * that has never loaded with an age, cannot be built.
 */

/** How old the data a page holds is, and which timestamp that age was measured from. */
export interface FeedAge {
	readonly seconds: number;
	readonly timestamp: string | null;
	readonly source: 'publication' | 'serving-capture';
}

/**
 * Whose gap a late or failed feed is. Transit's when Transit could not read its own capture or the
 * page could not refresh. Otherwise the operator's, only when the answer says its source failed and
 * is still being asked (`source-unreadable`: it answered with a file that is not a readable feed;
 * `source-unreachable`: it did not deliver a complete file). Otherwise unknown: no one is blamed.
 */
export type FeedGap = LiveDataGap;

export type FeedHealth =
	/** The answer carries no such feed: the city does not publish it, or Transit does not capture it. */
	| { readonly state: 'not-tracked' }
	/** Nothing has been asked for yet. Never stale. */
	| { readonly state: 'never-loaded' }
	/** No data to show: the first read failed, or the feed has never been captured. */
	| { readonly state: 'failed-no-data' }
	/** Another attempt after a failure, with or without data held from before. */
	| { readonly state: 'retrying'; readonly retained: RetainedFeed | null }
	/** Data held and current. */
	| { readonly state: 'live'; readonly age: FeedAge }
	/** Inside a planned quiet-hours pause declared by the live publisher. */
	| {
			readonly state: 'paused';
			readonly pause: CaptureFeedPause;
			readonly age: FeedAge | null;
	  }
	/** Data held but behind, or of unknown age; the last refresh itself worked. */
	| { readonly state: 'stale'; readonly age: FeedAge | null; readonly gap: FeedGap }
	/** Data held, but the last refresh failed; `behind` says whether the data is also late. */
	| {
			readonly state: 'refresh-unavailable';
			readonly age: FeedAge | null;
			readonly behind: boolean;
			readonly gap: FeedGap;
	  };

export type FeedHealthState = FeedHealth['state'];

/** Data still held while a retry runs. A retry only follows a failed refresh on Transit's side. */
export interface RetainedFeed {
	readonly age: FeedAge | null;
	readonly behind: boolean;
	readonly gap: 'transit';
}

function exhaustive(value: never): never {
	throw new Error(`Unhandled FeedHealth state: ${String(value)}`);
}

/** Whether the page holds data for this family. */
export function feedRetained(health: FeedHealth): boolean {
	switch (health.state) {
		case 'live':
		case 'stale':
		case 'refresh-unavailable':
			return true;
		case 'retrying':
			return health.retained != null;
		case 'not-tracked':
		case 'never-loaded':
		case 'failed-no-data':
		case 'paused':
			return false;
		default:
			return exhaustive(health);
	}
}

/**
 * Whether the family reads as stale. Held data is stale when it is behind or of unknown age; a
 * family with no data is stale only once its read has failed. Never loaded is not stale.
 */
export function feedIsStale(health: FeedHealth): boolean {
	switch (health.state) {
		case 'stale':
		case 'failed-no-data':
			return true;
		case 'refresh-unavailable':
			return health.behind;
		case 'retrying':
			return health.retained?.behind ?? false;
		case 'not-tracked':
		case 'never-loaded':
		case 'live':
		case 'paused':
			return false;
		default:
			return exhaustive(health);
	}
}

/** The age of the data held, or null when no data is held or its age is unknown. */
export function feedAge(health: FeedHealth): FeedAge | null {
	switch (health.state) {
		case 'live':
		case 'stale':
		case 'refresh-unavailable':
		case 'paused':
			return health.age;
		case 'retrying':
			return health.retained?.age ?? null;
		case 'not-tracked':
		case 'never-loaded':
		case 'failed-no-data':
			return null;
		default:
			return exhaustive(health);
	}
}

/** What the family on its own would warn about: late data, or a refresh that did not work. */
export function feedWarning(health: FeedHealth): 'stale' | 'refresh-unavailable' | null {
	switch (health.state) {
		case 'stale':
			return 'stale';
		case 'refresh-unavailable':
		case 'retrying':
		case 'failed-no-data':
			return 'refresh-unavailable';
		case 'not-tracked':
		case 'never-loaded':
		case 'live':
		case 'paused':
			return null;
		default:
			return exhaustive(health);
	}
}

/** Whose gap it is, for the states that hold data past its time or retry after a failed refresh. */
export function feedGap(health: FeedHealth): FeedGap {
	switch (health.state) {
		case 'stale':
		case 'refresh-unavailable':
			return health.gap;
		case 'retrying':
			return health.retained?.gap ?? 'unknown';
		case 'not-tracked':
		case 'never-loaded':
		case 'failed-no-data':
		case 'live':
		case 'paused':
			return 'unknown';
		default:
			return exhaustive(health);
	}
}

/** The active planned pause window, or null when the feed is not in a planned pause. */
export function feedPause(health: FeedHealth): CaptureFeedPause | null {
	return health.state === 'paused' ? health.pause : null;
}

/**
 * Keep aligned with LIVE_BACKOFF_SECONDS (150 s) in apps/db/src/transit_ops/raw_capture.py
 * and SOURCE_RETRY_MS (330_000 ms) in apps/data-proxy/scripts/probe-v2.mjs.
 * Arithmetic: 150 s backoff ceiling + up to 120 s of serial timeouts across a city's realtime
 * feeds (20 s download deadline, 5 s socket timeout) + 20 s publisher re-check + 5 s edge
 * cache = 295 to 300 s, leaving >= 30 s margin under 330 s.
 */
const SOURCE_RETRY_S = 330;

/**
 * The source's own failure, while the source is still being asked. An attempt older than the retry
 * ceiling, more than 5 s ahead of the clock, or judged against a non-finite clock is not attributed
 * to the source.
 */
function sourceGap(feed: CaptureFeed | undefined, now: number): FeedGap | null {
	const failure = feed?.attempt_failure;
	if (!feed || !failure) return null;
	const attempted = Date.parse(feed.attempted_at ?? '');
	const elapsed = now - attempted;
	const limitMs = Math.max(feed.fresh_for_seconds, SOURCE_RETRY_S) * 1000;
	if (!Number.isFinite(elapsed) || elapsed < -5_000 || elapsed >= limitMs) return null;
	return failure === 'source_unreadable' ? 'source-unreadable' : 'source-unreachable';
}

/** Transit's own failure comes first: the source is named only when nothing on this side failed. */
function gapOf(
	feed: CaptureFeed | undefined,
	transitFailed: boolean,
	now: number,
	captureState: ReturnType<typeof feedState> | null,
): FeedGap {
	if (transitFailed || feed?.read_failed) return 'transit';
	if (captureState === 'unknown') return 'unknown';
	return sourceGap(feed, now) ?? 'unknown';
}

/** The timestamp a capture feed's age is read from: the frozen source time when it froze. */
function captureTimestamp(feed: CaptureFeed): string | null {
	if (feed.family === 'vehicle_positions')
		return captureSourceStale(feed) ? feed.source_at : feed.captured_at;
	return feed.source_at ?? feed.captured_at;
}

/**
 * Feed health of one capture feed entry, as a page that reads the capture answer directly sees it.
 * Vehicle positions are judged by their declared capture cadence (with `publishedAt`, each leg
 * apart); other families by their freshness limit plus `deliveryGraceSeconds`.
 */
export function captureFeedHealth(
	feed: CaptureFeed | undefined,
	now: number,
	options: { readonly publishedAt?: string | null; readonly deliveryGraceSeconds?: number } = {},
): FeedHealth {
	if (!feed) return { state: 'not-tracked' };
	const pause = activeFeedPause(feed, now);
	if (pause) {
		const timestamp = captureTimestamp(feed);
		const seconds = timestamp ? freshnessAgeSeconds(timestamp, now, 5) : null;
		const age: FeedAge | null =
			seconds == null ? null : { seconds, timestamp, source: 'serving-capture' };
		return { state: 'paused', pause, age };
	}
	const state =
		feed.family === 'vehicle_positions'
			? captureDisplayState(feed, now, options.publishedAt)
			: feedState(feed, now, options.deliveryGraceSeconds ?? 0);
	if (state === 'not_tracked') return { state: 'not-tracked' };
	if (state === 'no_live_data') return { state: 'failed-no-data' };
	const timestamp = captureTimestamp(feed);
	const seconds = state === 'unknown' ? null : freshnessAgeSeconds(timestamp, now, 5);
	const age: FeedAge | null =
		seconds == null ? null : { seconds, timestamp, source: 'serving-capture' };
	if (state === 'live' && age) return { state: 'live', age };
	const behind = state !== 'refresh_unavailable';
	if (feed.read_failed)
		return { state: 'refresh-unavailable', age, behind, gap: gapOf(feed, true, now, state) };
	return { state: 'stale', age, gap: gapOf(feed, false, now, state) };
}

/** What the live store knows about one family when it derives its health. */
export interface StoreFamilyEvidence {
	/** The payload held for the family, or null before any successful read. */
	readonly payload: {
		readonly generated_utc?: string | null;
		readonly feed_captured_utc?: string | null;
		readonly captureFeed?: CaptureFeed;
		readonly capturePublishedAt?: string | null;
	} | null;
	/**
	 * The capture age limit for a family whose older publication carries its own capture time
	 * (`feed_captured_utc`), or null for a family that never does.
	 */
	readonly legacyCaptureLimitS: number | null;
	readonly phase: 'idle' | 'loading' | 'ready' | 'failed';
	readonly consecutiveFailures: number;
	readonly now: number;
	readonly ttlS: number;
	/** Seconds a capture answer may sit in the proxy's live cache before it counts as late. */
	readonly proxyCacheS: number;
	/** Publication age, in multiples of the ttl, past which a publication is stale. */
	readonly staleTtlMultiplier: number;
}

/**
 * Feed health of one live store family. The publication age and, when present, the capture the
 * publication serves are both judged; the older one is the family's age. A held payload of unknown
 * age is stale. A failed read, or a capture Transit could not read, makes the refresh unavailable.
 */
export function storeFeedHealth(evidence: StoreFamilyEvidence): FeedHealth {
	const { payload, now, ttlS } = evidence;
	const feed = payload?.captureFeed;
	const vehicleCapture = feed?.family === 'vehicle_positions';
	const captureState = feed
		? vehicleCapture
			? captureDisplayState(feed, now, payload?.capturePublishedAt)
			: feedState(feed, now, evidence.proxyCacheS + ttlS)
		: null;
	const publicationAge = freshnessAgeSeconds(payload?.generated_utc, now, ttlS);
	const legacyCapture =
		payload != null && 'feed_captured_utc' in payload && evidence.legacyCaptureLimitS != null;
	const timestamp = feed
		? captureTimestamp(feed)
		: legacyCapture
			? (payload?.feed_captured_utc ?? null)
			: null;
	const captureEnabled = !!feed || legacyCapture;
	const captureAge =
		captureState === 'unknown' ? null : freshnessAgeSeconds(timestamp, now, feed ? 5 : ttlS);
	let seconds = publicationAge;
	if (vehicleCapture) seconds = captureAge;
	else if (captureEnabled)
		seconds =
			publicationAge == null || captureAge == null ? null : Math.max(publicationAge, captureAge);
	const behind =
		seconds == null ||
		(feed
			? captureState === 'stale' || captureState === 'unknown' || captureState === 'no_live_data'
			: publicationAge == null ||
				publicationAge >= ttlS * evidence.staleTtlMultiplier ||
				(captureEnabled &&
					(captureAge == null || captureAge >= (evidence.legacyCaptureLimitS ?? Infinity))));
	const useCaptureAge =
		vehicleCapture ||
		(captureEnabled && captureAge != null && publicationAge != null && captureAge > publicationAge);
	const age: FeedAge | null =
		seconds == null
			? null
			: useCaptureAge
				? { seconds, timestamp, source: 'serving-capture' }
				: { seconds, timestamp: payload?.generated_utc ?? null, source: 'publication' };

	const retrying = evidence.phase === 'loading' && evidence.consecutiveFailures > 0;
	const refreshFailed = evidence.phase === 'failed' || evidence.consecutiveFailures > 0;
	if (!payload) {
		if (retrying) return { state: 'retrying', retained: null };
		return refreshFailed ? { state: 'failed-no-data' } : { state: 'never-loaded' };
	}
	const pause = activeFeedPause(feed, now);
	if (pause) return { state: 'paused', pause, age };
	if (retrying) return { state: 'retrying', retained: { age, behind, gap: 'transit' } };
	if (refreshFailed || feed?.read_failed)
		return { state: 'refresh-unavailable', age, behind, gap: gapOf(feed, true, now, captureState) };
	if (behind || !age) return { state: 'stale', age, gap: gapOf(feed, false, now, captureState) };
	return { state: 'live', age };
}
