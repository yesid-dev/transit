import {
	captureDisplayState,
	captureSourceStale,
	feedState,
	type CaptureFeed,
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
 * Whose gap a late or failed feed is. The operator's only when the answer says its source failed
 * (`source-unreadable`: it answered with a file that is not a readable feed; `source-unreachable`:
 * it did not deliver a complete file). Transit's when Transit could not read its own capture or
 * the page could not refresh. Otherwise unknown: no one is blamed.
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

/** Data still held while a retry runs. */
export interface RetainedFeed {
	readonly age: FeedAge | null;
	readonly behind: boolean;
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
		default:
			return false;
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
		default:
			return false;
	}
}

/** The age of the data held, or null when no data is held or its age is unknown. */
export function feedAge(health: FeedHealth): FeedAge | null {
	switch (health.state) {
		case 'live':
		case 'stale':
		case 'refresh-unavailable':
			return health.age;
		case 'retrying':
			return health.retained?.age ?? null;
		default:
			return null;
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
		default:
			return null;
	}
}

/** Whose gap it is, for the states that hold data past its time. */
export function feedGap(health: FeedHealth): FeedGap {
	return health.state === 'stale' || health.state === 'refresh-unavailable'
		? health.gap
		: 'unknown';
}

/** The source's own failure, when the answer names one; it explains late data before anything else. */
function sourceGap(feed: CaptureFeed | undefined): FeedGap | null {
	const failure = feed?.attempt_failure;
	if (failure === 'source_unreadable') return 'source-unreadable';
	if (failure === 'source_unreachable') return 'source-unreachable';
	return null;
}

function gapOf(feed: CaptureFeed | undefined, transitFailed: boolean): FeedGap {
	return sourceGap(feed) ?? (transitFailed || feed?.read_failed ? 'transit' : 'unknown');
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
	const state =
		feed?.family === 'vehicle_positions'
			? captureDisplayState(feed, now, options.publishedAt)
			: feedState(feed, now, options.deliveryGraceSeconds ?? 0);
	if (!feed || state === 'not_tracked') return { state: 'not-tracked' };
	if (state === 'no_live_data') return { state: 'failed-no-data' };
	const timestamp = captureTimestamp(feed);
	const seconds = state === 'unknown' ? null : freshnessAgeSeconds(timestamp, now, 5);
	const age: FeedAge | null =
		seconds == null ? null : { seconds, timestamp, source: 'serving-capture' };
	if (state === 'live' && age) return { state: 'live', age };
	const behind = state !== 'refresh_unavailable';
	if (feed.read_failed)
		return { state: 'refresh-unavailable', age, behind, gap: gapOf(feed, true) };
	return { state: 'stale', age, gap: gapOf(feed, false) };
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
	const captureAge = freshnessAgeSeconds(timestamp, now, feed ? 5 : ttlS);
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
	if (retrying) return { state: 'retrying', retained: { age, behind } };
	if (refreshFailed || feed?.read_failed)
		return { state: 'refresh-unavailable', age, behind, gap: gapOf(feed, true) };
	if (behind || !age) return { state: 'stale', age, gap: gapOf(feed, false) };
	return { state: 'live', age };
}
