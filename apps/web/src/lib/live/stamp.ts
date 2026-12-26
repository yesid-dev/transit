import type { Locale } from '#lib/i18n/copy.ts';
import { livePause } from '#lib/live/livePause.ts';
import { formatRelativeSeconds } from '#lib/utils/time.ts';
import { recordStamp } from '#lib/site/presenter.ts';
import { stampCopy, type LiveState } from './stamp.copy';
export type { LiveState } from './stamp.copy';
export { stampDate } from '#lib/site/presenter.ts';

export interface LiveStamp {
	readonly form: 'live';
	readonly subject: 'data' | 'alerts';
	readonly state: LiveState;
	readonly ageSeconds: number | null;
	readonly generatedUtc: string | null;
	/** While the data is late, a few words for whose gap it is, said in place of the age. */
	readonly lateLabel?: string | null;
}

export function liveStamp(input: {
	readonly subject?: 'data' | 'alerts';
	readonly ageSeconds: number | null;
	readonly generatedUtc?: string | null;
	readonly isStale?: boolean;
	readonly notResponding?: boolean;
	readonly lateLabel?: string | null;
	readonly pausedLabel?: string | null;
}): LiveStamp {
	return {
		form: 'live',
		subject: input.subject ?? 'data',
		state: input.pausedLabel
			? 'paused'
			: input.notResponding
				? 'not-responding'
				: input.ageSeconds == null
					? 'unknown'
					: input.isStale
						? 'behind'
						: 'current',
		ageSeconds: input.ageSeconds,
		generatedUtc: input.generatedUtc ?? null,
		lateLabel: input.pausedLabel ?? (input.notResponding ? (input.lateLabel ?? null) : null),
	};
}

export interface RecordStamp {
	readonly form: 'record';
	readonly scope: 'window' | 'day';
	readonly dataThrough: string | null;
	readonly publishedOn: string | null;
	readonly nextUpdateUtc: string | null;
	readonly warning: boolean;
}

export function stampText(
	stamp: LiveStamp | RecordStamp,
	locale: Locale,
	timeZone: string | undefined,
): string {
	if (stamp.form === 'live')
		return stampCopy[locale].live(
			stamp.subject,
			stamp.state,
			stamp.ageSeconds == null ? null : formatRelativeSeconds(stamp.ageSeconds, locale),
			livePause.paused,
			stamp.lateLabel,
		);
	return recordStamp(stamp, locale, timeZone);
}
