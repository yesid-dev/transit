import { intl, type Locale } from '#lib/i18n/copy.ts';
import { formatRelativeSeconds } from '#lib/utils/time.ts';
import { relativeReportAge } from './time.ts';
import { minuteReading, rowSentence } from './units.ts';

export function vehiclePositionsCapture(seconds: number | null | undefined, locale: Locale) {
	const age =
		seconds == null
			? locale === 'fr'
				? 'indisponibles'
				: 'unavailable'
			: seconds < 1
				? locale === 'fr'
					? 'à l’instant'
					: 'now'
				: relativeReportAge(seconds, locale);
	return locale === 'fr' ? `Positions des véhicules\u00a0: ${age}.` : `Vehicle positions: ${age}.`;
}

/** A capture's age: short in table cells, the stamp's own words in a sentence beside a stamp. */
export function captureAge(
	capturedAt: string | null,
	now: number,
	locale: Locale,
	{ short = true }: { short?: boolean } = {},
) {
	const seconds = capturedAt === null ? NaN : (now - Date.parse(capturedAt)) / 1000;
	if (!short)
		return Number.isFinite(seconds) && seconds >= -5
			? formatRelativeSeconds(Math.max(0, seconds), locale)
			: null;
	return Number.isFinite(seconds) && seconds >= -5
		? formatRelativeSeconds(Math.max(0, seconds), locale).replace(/\bminutes?\b/u, 'min')
		: null;
}

export function captureCadence(seconds: number | null | undefined, locale: Locale) {
	if (seconds == null || !Number.isFinite(seconds)) return null;
	if (seconds === 86_400) return locale === 'fr' ? 'une fois par jour' : 'once a day';
	if (seconds === 1 && locale === 'fr') return 'chaque seconde';
	const interval =
		seconds < 90 ? `${intl.number(locale).format(seconds)} s` : minuteReading(seconds / 60, locale);
	return locale === 'fr' ? `toutes les ${interval}` : `every ${interval}`;
}

export function captureSize(bytes: number | null | undefined, locale: Locale) {
	if (bytes == null) return null;
	const [scale, unit] =
		bytes >= 1_000_000 ? [1_000_000, 'megabyte'] : bytes >= 1000 ? [1000, 'kilobyte'] : [1, 'byte'];
	return intl
		.number(locale, { style: 'unit', unit, unitDisplay: 'short', maximumFractionDigits: 1 })
		.format(bytes / scale);
}

/** A feed's capture facts as one phone-row sentence. */
export function captureFacts(
	age: string | null | undefined,
	cadence: string | null | undefined,
	size: string | null | undefined,
	locale: Locale,
) {
	const fr = locale === 'fr';
	return rowSentence(
		[
			age && (fr ? `relevé ${age}` : `captured ${age}`),
			cadence && (fr ? `prévu ${cadence}` : `expected ${cadence}`),
			size,
		],
		locale,
	);
}

export function healthFeedName(
	family: 'vehicle_positions' | 'trip_updates' | 'alerts',
	locale: Locale,
) {
	const names = {
		vehicle_positions: { en: 'Vehicle positions', fr: 'Positions des véhicules' },
		trip_updates: { en: 'Trip updates', fr: 'Mises à jour des trajets' },
		alerts: { en: 'Service alerts', fr: 'Avis de service' },
	};
	return names[family][locale];
}

export function healthTableDays(days: readonly { tables: Record<string, { status: string }> }[]) {
	const totals = { present: 0, missing: 0, notMeasured: 0, tracked: 0 };
	for (const { tables } of days) {
		for (const { status } of Object.values(tables)) {
			if (status === 'not_tracked') continue;
			totals.tracked++;
			if (status === 'present') totals.present++;
			else if (status === 'missing' || status === 'incomplete') totals.missing++;
			else totals.notMeasured++;
		}
	}
	return totals;
}
