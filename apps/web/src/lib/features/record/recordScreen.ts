import { frameHref } from '#lib/site/frameState.ts';

type FramePeriod = NonNullable<Parameters<typeof frameHref>[1]['period']>;
type RecordPeriodInput = {
	readonly from: string;
	readonly to: string;
	readonly preset?: FramePeriod['preset'];
};

export type PinnedRecordUrlOptions = {
	city?: string | null;
	period?: RecordPeriodInput | null;
	mode?: 'record' | 'live';
	/** Keep `period.preset` instead of pinning exact `recordFrom`/`recordTo` dates. */
	keepPreset?: boolean;
	/** Start from `pathname` without inheriting current query parameters. */
	pathnameOnly?: boolean;
	clearHash?: boolean;
	setParams?: Record<string, string | null | undefined>;
	deleteParams?: readonly string[];
};

/**
 * Builds a share/download URL pinned to the active city, mode, and exact date window.
 */
export function pinnedRecordUrl(
	base: string | { readonly href: string },
	options: PinnedRecordUrlOptions,
): URL {
	const originUrl = typeof base === 'string' ? new URL(base) : new URL(base.href);
	const target = options.pathnameOnly
		? new URL(originUrl.pathname, originUrl)
		: new URL(originUrl.href);
	if (options.clearHash) target.hash = '';
	if (options.deleteParams) {
		for (const key of options.deleteParams) target.searchParams.delete(key);
	}
	if (options.city) target.searchParams.set('provider', options.city);
	if (options.setParams) {
		for (const [key, value] of Object.entries(options.setParams)) {
			if (value == null) target.searchParams.delete(key);
			else target.searchParams.set(key, value);
		}
	}
	const period: FramePeriod | null = options.period
		? {
				from: options.period.from,
				to: options.period.to,
				preset: options.keepPreset ? (options.period.preset ?? null) : null,
			}
		: null;
	return new URL(frameHref(target, { mode: options.mode ?? 'record', period }), originUrl);
}
