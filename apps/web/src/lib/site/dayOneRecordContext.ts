import { getContext, setContext } from 'svelte';
import type { RecordAvailability } from '#lib/features/record/recordOutcome.ts';
import type { DayOneRecordNotice } from './dayOneRecord.ts';

const KEY = Symbol('day-one-record-notice');

type NoticeReader = () => DayOneRecordNotice | null;

/** The context entry that carries the first-day notice; tests render a screen with it. */
export function dayOneRecordContext(read: NoticeReader): Map<symbol, NoticeReader> {
	return new Map([[KEY, read]]);
}

/** The first-day explanation a Record screen shows under its title, or null. */
export function provideDayOneRecordNotice(read: NoticeReader): void {
	setContext(KEY, read);
}

/** Read during component setup; the returned getter follows the current page. */
export function dayOneRecordNoticeReader(): NoticeReader {
	return getContext<NoticeReader | undefined>(KEY) ?? (() => null);
}

/**
 * Read during component setup. A screen whose title explains Day 1 has no Record yet: its Record
 * readings show nothing more, so the explanation appears once.
 */
export function recordAvailabilityReader(): () => RecordAvailability {
	const notice = dayOneRecordNoticeReader();
	return () => (notice() ? 'no_record_yet' : 'recorded');
}
