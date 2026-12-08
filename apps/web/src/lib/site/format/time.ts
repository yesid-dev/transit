import { intl, type Locale } from '#lib/i18n/copy.ts';
import { livePause } from '#lib/live/livePause.ts';
import { serviceClockParts } from '#lib/utils/serviceDate.ts';
import {
	clockFace,
	dayOfMonth,
	formatClock,
	formatDateKey,
	formatRelativeSeconds,
	formatUtc,
	frenchFirstDayParts,
	providerLocalDateKey,
	readerDateParts,
} from '#lib/utils/time.ts';
import { stampCopy, type LiveState } from '#lib/live/stamp.copy.ts';
import type { StampProps } from '@yesid/ui/brand';
import { presenterCopy } from '../presenter.copy.ts';
import { minuteReading } from './units.ts';

/**
 * A clock time as the reader writes it: "04:48" in English, "4 h 48" and "7 h" in Québec French.
 * Every clock a page shows comes through here.
 */
export function readerClock(hour: number, minute: number, locale: Locale): string {
	if (locale !== 'fr') return clockFace(hour, minute);
	const hours = `${hour}\u00a0h`;
	return minute === 0 ? hours : `${hours}\u00a0${String(minute).padStart(2, '0')}`;
}

export function clockTime(date: Date, locale: Locale, timeZone = 'UTC'): string {
	const face = formatClock(date, locale, timeZone);
	const parts = /^(\d{2}):(\d{2})$/u.exec(face);
	return parts ? readerClock(Number(parts[1]), Number(parts[2]), locale) : face;
}

export function dateAndClock(iso: string, locale: Locale, timeZone = 'UTC', zoneName = false) {
	const date = new Date(iso);
	if (!Number.isFinite(+date)) return presenterCopy[locale].unknownTime;
	const day = formatUtc(iso, locale, { dateStyle: 'medium', timeZone });
	const clock = clockTime(date, locale, timeZone);
	const zone = zoneName
		? intl
				.dateTime(locale, { timeZone, timeZoneName: 'short' })
				.formatToParts(date)
				.find((part) => part.type === 'timeZoneName')?.value
		: null;
	return [`${day}, ${clock}`, zone].filter(Boolean).join(' ');
}

export function clockRange(start: string, end: string, locale: Locale, timeZone = 'UTC') {
	const from = dateAndClock(start, locale, timeZone);
	const day = providerLocalDateKey(start, timeZone);
	const to =
		day && day === providerLocalDateKey(end, timeZone)
			? clockTime(new Date(end), locale, timeZone)
			: dateAndClock(end, locale, timeZone);
	return [from, to].join(locale === 'fr' ? ' à ' : ' to ');
}

export function serviceTime(value: unknown, locale: Locale): string | null {
	const parts = serviceClockParts(value);
	if (!parts) return null;
	const { hours, minutes } = parts;
	const day = Math.floor(hours / 24);
	const clock = readerClock(hours % 24, minutes, locale);
	const copy = presenterCopy[locale];
	return day === 0 ? clock : day === 1 ? copy.nextDay(clock) : copy.laterDay(clock, day);
}

export function scheduledClock(value: unknown, locale: Locale): string {
	return serviceTime(value, locale) ?? presenterCopy[locale].unknownTime;
}

export function scheduleHours(start: number, end: number, locale: Locale) {
	const from = readerClock(start, 0, locale);
	const to = readerClock(end, 0, locale);
	return locale === 'fr' ? `${from} à ${to}` : `${from} to ${to}`;
}

export function longDate(date: string, locale: Locale): string {
	return formatDateKey(date, locale, true, 'day-first', 'long');
}

export function recordNoticeDates(
	{ from, to }: { from: string; to: string },
	locale: Locale,
	year: boolean,
) {
	const format = (day: string) => formatDateKey(day, locale, year, 'day-first', 'long');
	if (from === to) return format(to);
	const start =
		from.slice(0, 7) === to.slice(0, 7) ? dayOfMonth(from.slice(8), locale) : format(from);
	return presenterCopy[locale].dateRange(start, format(to));
}

export function recordDate(date: string, locale: Locale): string {
	return formatDateKey(date, locale, true, 'day-first');
}

/** A service date with its kind of day: "6 Dec 2026 (Sunday)", "6 déc. 2026 (dimanche)". */
export function datedDayType(date: string, dayType: string, locale: Locale): string {
	const kind = locale === 'fr' ? dayType.toLocaleLowerCase('fr') : dayType;
	return `${recordDate(date, locale)} (${kind})`;
}

export function compactServiceDay(date: string, locale: Locale): string {
	return formatDateKey(date, locale, false, 'day-first');
}

export function shortServiceDay(date: string, locale: Locale) {
	const parts = readerDateParts(
		intl.dateTime(locale, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }),
		new Date(date),
		locale,
	);
	return ['weekday', 'day', 'month']
		.map((key) => parts.find((part) => part.type === key)?.value)
		.join(' ');
}

export function dateRange({ from, to }: { from: string; to: string }, locale: Locale): string {
	const end = recordDate(to, locale);
	if (from === to) return end;
	const sameYear = from.slice(0, 4) === to.slice(0, 4);
	const sameMonth = from.slice(0, 7) === to.slice(0, 7);
	const start = sameMonth
		? dayOfMonth(from.slice(8, 10), locale)
		: formatDateKey(from, locale, !sameYear, 'day-first');
	return presenterCopy[locale].dateRange(start, end);
}

export function dailyReportTitle({ from, to }: { from: string; to: string }, locale: Locale) {
	const fr = locale === 'fr';
	const end = longDate(to, locale);
	if (from === to) {
		const weekday = intl
			.dateTime(locale, { weekday: 'long', timeZone: 'UTC' })
			.format(new Date(to));
		return `${fr ? 'Rapport du' : 'Report for'} ${weekday} ${end}`;
	}
	const start =
		from.slice(0, 7) === to.slice(0, 7)
			? dayOfMonth(from.slice(8), locale)
			: formatDateKey(from, locale, from.slice(0, 4) !== to.slice(0, 4), 'day-first', 'long');
	return fr ? `Rapport du ${start} au ${end}` : `Report for ${start} to ${end}`;
}

export function reportHours(start: number, end: number, locale: Locale) {
	return [readerClock(start, 0, locale), readerClock(end, 0, locale)].join(
		locale === 'fr' ? ' à ' : ' to ',
	);
}

export function recordStamp(
	period:
		| { from: string; to: string }
		| {
				scope: 'window' | 'day';
				dataThrough: string | null;
				publishedOn: string | null;
		  },
	locale: Locale,
	timeZone?: string,
) {
	if ('from' in period)
		return `${locale === 'fr' ? 'Bilan' : 'Record'} · ${dateRange(period, locale)}`;
	if (!period.dataThrough && !period.publishedOn) return '';
	const date = (key: string | null) => (key ? stampDate(key, locale, timeZone) : null);
	return stampCopy[locale].record(date(period.dataThrough), date(period.publishedOn), period.scope);
}

export function stampDate(key: string, locale: Locale, timeZone: string | undefined): string {
	const year = timeZone
		? new Intl.DateTimeFormat('en', { year: 'numeric', timeZone }).format(new Date())
		: null;
	return formatDateKey(key, locale, key.slice(0, 4) !== year);
}

export function liveStampAge(seconds: number | null, locale: Locale, state: LiveState = 'current') {
	if (seconds == null && state === 'behind') {
		const unknown = stampCopy[locale].live('data', 'unknown', null, livePause.paused);
		return `${unknown} · ${locale === 'fr' ? 'pas à jour' : 'not current'}`;
	}
	return stampCopy[locale].live(
		'data',
		state,
		seconds == null ? null : formatRelativeSeconds(seconds, locale),
		livePause.paused,
	);
}

/**
 * Props for a live stamp that counts its age up each second. While live updates are paused it
 * keeps the age it had when it was drawn and says so: "Paused · updated 2 minutes ago".
 */
export function tickingLiveStamp(
	updatedAt: Date,
	locale: Locale,
	options: { label?: string; late?: boolean; now?: number } = {},
): StampProps {
	const late = options.late ?? false;
	const age = Number.isFinite(+updatedAt)
		? Math.max(0, ((options.now ?? Date.now()) - +updatedAt) / 1000)
		: null;
	if (livePause.paused && age !== null && !late)
		return { kind: 'live', label: liveStampAge(age, locale), late };
	return {
		kind: 'live',
		label:
			options.label ??
			(age === null
				? stampCopy[locale].live('data', 'unknown', null, livePause.paused)
				: liveStampAge(age, locale)),
		updatedAt,
		agoLabel: (seconds: number) => liveStampAge(seconds, locale),
		late,
	};
}

export function relativeReportAge(seconds: number, locale: Locale) {
	return formatRelativeSeconds(Math.max(0, Math.floor(seconds)), locale).replace(
		/\bminutes?\b/u,
		'min',
	);
}

/** "Tue 1", "mar. 1er": French writes the first of the month "1er" even without the month. */
export function serviceWeekday(day: string, locale: Locale) {
	const parts = intl
		.dateTime(locale, { weekday: 'short', day: 'numeric', timeZone: 'UTC' })
		.formatToParts(new Date(day));
	return (locale === 'fr' ? frenchFirstDayParts(parts) : parts).map((part) => part.value).join('');
}

export function predictedIn(predictedAt: number, now: number, locale: Locale) {
	const left = Math.max(0, Math.ceil((predictedAt - now) / 60_000));
	// "in 0 min" reads as a machine; a vehicle due within the minute is due now.
	if (left === 0) return locale === 'fr' ? 'maintenant' : 'now';
	const minutes = minuteReading(left, locale);
	return locale === 'fr' ? `dans ${minutes}` : `in ${minutes}`;
}

/**
 * When a predicted vehicle is expected: "in 9 min" within the hour, the clock time alone past it
 * ("19:45", "19 h 45").
 */
export function expectedReading(
	predictedAt: number,
	now: number,
	locale: Locale,
	timeZone: string,
) {
	return predictedAt - now > 60 * 60_000
		? clockTime(new Date(predictedAt), locale, timeZone)
		: predictedIn(predictedAt, now, locale);
}

export function departureAt(clock: string, locale: Locale) {
	return `${locale === 'fr' ? 'départ' : 'departure'} ${clock}`;
}
