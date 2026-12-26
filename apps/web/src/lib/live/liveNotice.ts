import type { Locale } from '#lib/i18n/index.ts';
import type { AgencyName } from '#lib/site/format/agency.ts';
import {
	liveDataLate,
	liveDataLateShort,
	liveDataPaused,
	liveDataPausedShort,
} from '#lib/site/format/gaps.ts';
import { formatRelativeSeconds } from '#lib/utils/time.ts';
import {
	captureFeedHealth,
	feedAge,
	feedGap,
	feedIsStale,
	feedPause,
	feedRetained,
	type FeedGap,
	type FeedHealth,
} from './feedHealth.ts';
import {
	captureFamily,
	type CaptureFamily,
	type CaptureFeedPause,
	type CaptureSnapshot,
} from './captureSnapshot.ts';

/**
 * The Live notice a page speaks when its data is late: one message, chosen from the feed health
 * of the feed families the page shows, that says whose gap it is and when the data shown was last
 * updated.
 */
export interface LateNotice {
	readonly gap: FeedGap;
	/** Age of the oldest late family, or null when unknown or when only part of the page is late. */
	readonly ageSeconds: number | null;
	/** Only part of what the page shows is late. */
	readonly some: boolean;
	readonly message: string;
	/** A few words for a stamp that replaces its age; names the agency when the gap is its own. */
	readonly short: string;
}

/** The Live notice a page speaks during a declared quiet-hours pause. */
export interface PauseNotice {
	readonly pause: CaptureFeedPause;
	readonly message: string;
	readonly short: string;
}

/**
 * The planned pause notice when the families a page shows are in a declared pause (and none is
 * actively live), or null otherwise.
 */
export function pauseNotice(families: readonly FeedHealth[], locale: Locale): PauseNotice | null {
	if (families.some((health) => health.state === 'live')) return null;
	for (const health of families) {
		const pause = feedPause(health);
		if (pause) {
			return {
				pause,
				message: liveDataPaused(pause, locale),
				short: liveDataPausedShort(pause, locale),
			};
		}
	}
	return null;
}

export interface LateNoticeContext {
	readonly agency: AgencyName | null;
	readonly locale: Locale;
	/** Whether the page still displays the late data (default: true, as on the map). */
	readonly shown?: boolean;
	/**
	 * Whether a family with no data at all counts (default: true). On the map that is a family
	 * whose first read failed, and the banner says so. On a page that reads the capture answer it
	 * is a feed that was never captured, which holds nothing that could be late.
	 */
	readonly countNoData?: boolean;
}

/**
 * The one Live notice for the families a page shows, or null when none is late. Transit's
 * own failure wins over any source failure; otherwise the oldest late family decides whose gap it
 * is (one of unknown age counts as the oldest). The age is given only when every family shown is
 * late and every age is known.
 */
export function lateNotice(
	families: readonly FeedHealth[],
	{ agency, locale, shown = true, countNoData = true }: LateNoticeContext,
): LateNotice | null {
	const late = families.filter(
		(health) => feedIsStale(health) && (countNoData || feedRetained(health)),
	);
	if (late.length === 0) return null;
	const some = late.length < families.length;
	const oldest = late.reduce((prior, next) =>
		(feedAge(next)?.seconds ?? Infinity) > (feedAge(prior)?.seconds ?? Infinity) ? next : prior,
	);
	const known = late.every((health) => feedAge(health) != null);
	const ageSeconds = some || !known ? null : (feedAge(oldest)?.seconds ?? null);
	const gap: FeedGap = late.some((health) => feedGap(health) === 'transit')
		? 'transit'
		: feedGap(oldest);
	return {
		gap,
		ageSeconds,
		some,
		message: liveDataLate(gap, agency, locale, {
			age: ageSeconds == null ? null : formatRelativeSeconds(ageSeconds, locale),
			some,
			shown,
		}),
		short: liveDataLateShort(gap, agency, locale),
	};
}

/** The pages that read the capture answer directly, and the feed families each one shows. */
export const CAPTURE_PAGE_FAMILIES = {
	line: ['vehicle_positions'],
	network: ['vehicle_positions'],
	stop: ['trip_updates'],
} as const satisfies Record<string, readonly CaptureFamily[]>;

export type CapturePage = keyof typeof CAPTURE_PAGE_FAMILIES;

/**
 * Feed health of each family a capture page shows, from the capture answer (vehicle positions)
 * or the page's trip report (trip updates).
 */
export function capturePageHealth(
	page: CapturePage,
	sources: {
		readonly snapshot?: CaptureSnapshot | null;
		readonly tripFeed?: CaptureSnapshot['feeds'][string] | null;
	},
	now: number,
): [FeedHealth, ...FeedHealth[]] {
	const health = (family: CaptureFamily) =>
		family === 'trip_updates' && sources.tripFeed !== undefined
			? captureFeedHealth(
					sources.tripFeed ?? captureFamily(sources.snapshot ?? null, 'trip_updates'),
					now,
				)
			: captureFeedHealth(captureFamily(sources.snapshot ?? null, family), now, {
					publishedAt: sources.snapshot?.published_at,
				});
	const [first, ...rest] = CAPTURE_PAGE_FAMILIES[page];
	return [health(first), ...rest.map(health)];
}
