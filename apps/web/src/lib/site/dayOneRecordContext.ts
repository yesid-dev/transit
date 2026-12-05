import { getContext, setContext } from 'svelte';
import type { DayOneRecordNotice } from './dayOneRecord.ts';

const KEY = Symbol('day-one-record-notice');

/** The first-day explanation a Record screen shows under its title, or null. */
export function provideDayOneRecordNotice(read: () => DayOneRecordNotice | null): void {
	setContext(KEY, read);
}

/** Read during component setup; the returned getter follows the current page. */
export function dayOneRecordNoticeReader(): () => DayOneRecordNotice | null {
	return getContext<(() => DayOneRecordNotice | null) | undefined>(KEY) ?? (() => null);
}
