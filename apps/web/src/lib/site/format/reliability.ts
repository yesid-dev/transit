import { intl, type Locale } from '#lib/i18n/copy.ts';
import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
import type { HourGridCell } from '@yesid/ui/chart';
import { presenterCopy } from '../presenter.copy.ts';
import { frenchAgency, type AgencyName } from './agency.ts';
import { countedUnit, minuteReading, recordPercent, recordRatio, rowSentence } from './units.ts';

export function delayReading(
	seconds: number | null | undefined,
	locale: Locale,
	fallback = transitTerms[locale].delayUnknown,
): string {
	if (seconds == null || !Number.isFinite(seconds)) return fallback;
	const copy = presenterCopy[locale];
	const minutes = Math.abs(seconds) / 60;
	if (minutes < 0.25) return copy.onSchedule;
	const magnitude = minuteReading(Math.round(minutes * 2) / 2, locale)!;
	return seconds < 0 ? copy.early(magnitude) : copy.late(magnitude);
}

export function mapRecordReading(value: number, stops: boolean, locale: Locale): string | null {
	if (stops) return recordPercent(value / 1000, locale);
	return `${intl.number(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(value / 60)} min`;
}

export function mapRecordDuration(seconds: number, locale: Locale): string | null {
	if (Math.abs(seconds) >= 60) return mapRecordReading(seconds, false, locale);
	return `${intl.number(locale, { maximumFractionDigits: 1 }).format(seconds)}\u00a0s`;
}

/** Inclusive delay bounds, shown exactly to the second as signed minutes:seconds. */
export function delayRange(min: number | null, max: number | null, locale: Locale): string {
	const copy = presenterCopy[locale];
	if (min === null && max !== null)
		return copy.earlierThan(minuteReading(-(max + 1) / 60, locale)!);
	if (max === null && min !== null) return copy.atLeastLate(minuteReading(min / 60, locale)!);
	const minuteClock = (seconds: number) => {
		const sign = seconds < 0 ? '−' : seconds > 0 ? '+' : '';
		const magnitude = Math.abs(seconds);
		return `${sign}${Math.floor(magnitude / 60)}:${String(magnitude % 60).padStart(2, '0')}`;
	};
	return min === null || max === null ? '' : copy.delayRange(minuteClock(min), minuteClock(max));
}

export function stopTrendGap(minimum: number, allDays: boolean, locale: Locale) {
	const count = intl.number(locale).format(minimum);
	if (locale === 'fr')
		return allDays
			? `Trop peu de passages aux arrêts chaque jour pour tracer la courbe de cet arrêt (minimum de ${count} par jour).`
			: `Trop peu de passages aux arrêts certains jours pour tracer la courbe de cet arrêt (minimum de ${count} par jour).`;
	return allDays
		? `Too few stop arrivals per day to draw this stop’s line (minimum ${count} per day).`
		: `Too few stop arrivals per day to draw this stop’s line on some days (minimum ${count} per day).`;
}

/** A stop's daily chart with no reading on any day says why its own line is absent. */
export function stopTrendNone(network: boolean, locale: Locale) {
	if (locale === 'fr')
		return network
			? 'Aucun passage n’a été observé ici à ces dates\u00a0; seule la courbe du réseau est affichée.'
			: 'Aucun passage n’a été observé ici à ces dates.';
	return network
		? 'No stop arrival was observed here on these dates, so only the network line is shown.'
		: 'No stop arrival was observed here on these dates.';
}

export function presentHourCell(value: number, locale: Locale) {
	const floors = [0.1, 0.15, 0.2, 0.25];
	const level = floors.filter((floor) => value >= floor).length as NonNullable<
		HourGridCell['level']
	>;
	const upper = floors[level];
	const percent = value * 100;
	const whole =
		upper !== undefined && Math.round(percent) >= upper * 100
			? Math.floor(percent)
			: Math.round(percent);
	const formatWhole = (n: number) => intl.number(locale, { maximumFractionDigits: 0 }).format(n);
	const text =
		value > 0 && whole === 0
			? `<${formatWhole(1)}`
			: value < 1 && whole >= 100
				? `>${formatWhole(99)}`
				: formatWhole(whole);
	const rounded = Math.round(percent * 10) / 10;
	const share =
		upper !== undefined && rounded >= upper * 100
			? `<${intl.number(locale, { style: 'percent' }).format(upper)}`
			: recordPercent(value, locale);
	return {
		level,
		share,
		text,
	};
}

export function rankingComparison(
	range: { lower: number | null; upper: number | null },
	reference: { value: number; methodVersion: string } | null,
	methodVersion: string,
	worseIsHigher: boolean,
	locale: Locale,
	neutral = false,
): string | null {
	if (
		!reference ||
		reference.methodVersion !== methodVersion ||
		range.lower == null ||
		range.upper == null
	)
		return null;
	const higher = range.lower > reference.value;
	const lower = range.upper < reference.value;
	if (!higher && !lower)
		return locale === 'fr' ? 'Comme le réseau' : 'About the same as the network';
	if (neutral) {
		if (higher) return locale === 'fr' ? 'Plus élevé que le réseau' : 'Higher than the network';
		return locale === 'fr' ? 'Plus bas que le réseau' : 'Lower than the network';
	}
	if (higher === worseIsHigher)
		return locale === 'fr' ? 'Moins bien que le réseau' : 'Worse than the network';
	return locale === 'fr' ? 'Mieux que le réseau' : 'Better than the network';
}

export function tripsRunShareLabel(locale: Locale) {
	return locale === 'fr'
		? 'Trajets effectués, parmi ceux à l’état connu'
		: 'Trips that ran, of those with a known status';
}

/** Labels for the five columns that add up to the scheduled trips. */
export function tripOutcomeLabels(locale: Locale, agency?: AgencyName | null) {
	const labels = tripOutcomeWords(locale);
	// A cancellation is the agency's own notice: name it when the screen knows the city.
	if (!agency) return labels;
	return {
		...labels,
		cancelled:
			locale === 'fr'
				? `Annulés, avec avis ${frenchAgency(agency).of}`
				: `Cancelled, announced by ${agency.name}`,
	};
}

function tripOutcomeWords(locale: Locale) {
	return locale === 'fr'
		? {
				scheduled: 'Trajets prévus',
				noLiveData: 'Sans données en direct',
				statusUnknown: 'État inconnu',
				known: 'État connu',
				ran: 'Effectués',
				cancelled: 'Annulés, avec avis de la société de transport',
				missing: 'Manquants, sans véhicule ni avis',
			}
		: {
				scheduled: 'Scheduled trips',
				noLiveData: 'No live data',
				statusUnknown: 'Status unknown',
				known: 'Known status',
				ran: 'Ran',
				cancelled: 'Cancelled, announced by the agency',
				missing: 'Missing, no vehicle and no notice',
			};
}

/** Short column headers for the day-by-day table. */
export function tripOutcomeHeaders(locale: Locale) {
	return locale === 'fr'
		? {
				scheduled: 'Prévus',
				noLiveData: 'Sans données en direct',
				statusUnknown: 'État inconnu',
				ran: 'Effectués',
				cancelled: 'Annulés',
				missing: 'Manquants',
			}
		: {
				scheduled: 'Scheduled',
				noLiveData: 'No live data',
				statusUnknown: 'Status unknown',
				ran: 'Ran',
				cancelled: 'Cancelled',
				missing: 'Missing',
			};
}

/** What the two columns outside the rate mean, in plain words. */
export function tripOutcomeNote(locale: Locale) {
	return locale === 'fr'
		? 'Sans données en direct\u00a0: lignes pour lesquelles la société de transport ne publie aucune donnée en direct. État inconnu\u00a0: aucun arrêt du trajet n’a été confirmé, il ne compte donc ni comme effectué ni comme manquant. Le taux porte sur les trajets à l’état connu.'
		: 'No live data: lines the agency publishes no live data for. Status unknown: no stop of the trip was confirmed, so it counts as neither run nor missing. The rate counts the trips with a known status.';
}

/** "105,961 of the 106,816 trips with a known status" */
export function tripsRunBase(ran: number, known: number, locale: Locale) {
	const count = intl.number(locale).format(ran);
	const base = intl.number(locale).format(known);
	return locale === 'fr'
		? `${count} des ${base} trajets à l’état connu`
		: `${count} of the ${base} trips with a known status`;
}

/** "99.2% of the 106,816 trips with a known status ran." without the figure. */
export function tripsRunSentence(known: number | null | undefined, locale: Locale) {
	if (known == null)
		return locale === 'fr'
			? 'des trajets prévus dont l’état est connu ont été effectués'
			: 'of scheduled trips with a known status ran';
	const base = intl.number(locale).format(known);
	return locale === 'fr'
		? `des ${base} trajets à l’état connu ont été effectués`
		: `of the ${base} trips with a known status ran`;
}

/**
 * Why an entity under its low-coverage limit is left out of a ranking:
 * "Low coverage: 33.1% of scheduled stop events observed".
 */
export function lowCoverageReason(
	evidence: {
		share_observed?: number | null;
		share_eligible?: number | null;
		counts?: Record<string, number | null> | null;
	},
	locale: Locale,
) {
	const label = locale === 'fr' ? 'Faible couverture' : 'Low coverage';
	const fr = locale === 'fr';
	let detail = '';
	if (evidence.share_eligible != null) {
		const rate = recordPercent(evidence.share_eligible, locale);
		detail = fr
			? `état connu pour ${rate} des trajets prévus`
			: `status known for ${rate} of scheduled trips`;
	} else if (evidence.share_observed != null) {
		const rate = recordPercent(evidence.share_observed, locale);
		detail =
			evidence.counts?.frequent_headways != null
				? fr
					? `${rate} des intervalles prévus observés`
					: `${rate} of scheduled intervals observed`
				: fr
					? `${rate} des passages prévus observés`
					: `${rate} of scheduled stop arrivals observed`;
	}
	return detail ? `${label}${fr ? '\u00a0: ' : ': '}${detail}` : label;
}

export function lateShare(value: number, locale: Locale) {
	return `${locale === 'fr' ? 'en retard' : 'late'} ${recordPercent(value, locale)}`;
}

export function tripsRan(ran: number, scheduled: number, locale: Locale) {
	const total = intl.number(locale).format(scheduled);
	return locale === 'fr'
		? `${recordRatio(ran, total, locale)} trajets effectués`
		: `${recordRatio(ran, total, locale)} trips ran`;
}

/** Cancelled and missing trips of one service day, as a phone-row sentence. */
export function deliveryFacts(cancelled: number | null, missing: number | null, locale: Locale) {
	const count = (value: number) => intl.number(locale).format(value);
	const fr = locale === 'fr';
	return rowSentence(
		[
			cancelled != null &&
				(fr
					? `${count(cancelled)} ${cancelled < 2 ? 'annulé' : 'annulés'}`
					: `${count(cancelled)} cancelled`),
			missing != null &&
				(fr
					? `${count(missing)} ${missing < 2 ? 'manquant' : 'manquants'}`
					: `${count(missing)} missing`),
		],
		locale,
	);
}

/** One sentence for a departure table whose every row is too few to judge. */
export function tooFewDepartures(most: number, minimum: number | null, locale: Locale) {
	const count = (value: number) => intl.number(locale).format(value);
	if (locale === 'fr')
		return `Chaque départ compte au plus ${count(most)} ${most < 2 ? 'trajet prévu' : 'trajets prévus'}${minimum == null ? '' : `, sur un minimum de ${count(minimum)}`}.`;
	return `Each departure has at most ${count(most)} scheduled ${most === 1 ? 'trip' : 'trips'}${minimum == null ? '' : `; the minimum is ${count(minimum)}`}.`;
}

/** Trips whose outcome the feed never settled: "9 trips could not be confirmed, run or not." */
export function unconfirmedTrips(count: number, locale: Locale) {
	const n = intl.number(locale).format(count);
	if (locale === 'fr')
		return count < 2
			? `${n} trajet n’a pas pu être confirmé, effectué ou non.`
			: `${n} trajets n’ont pas pu être confirmés, effectués ou non.`;
	return `${n} ${count === 1 ? 'trip' : 'trips'} could not be confirmed, run or not.`;
}

/**
 * Beside a share of trips that ran: the trips whose outcome was never settled, and the two ends
 * the share could reach if none or all of them ran. "5,343 more trips could not be confirmed,
 * run or not: between 94.5% and 99.2% ran."
 */
export function unconfirmedTripsRange(
	ran: number,
	known: number,
	unconfirmed: number,
	locale: Locale,
) {
	if (!(unconfirmed > 0) || !(known >= ran) || ran < 0) return null;
	const all = known + unconfirmed;
	const low = recordPercent(ran / all, locale);
	const high = recordPercent((ran + unconfirmed) / all, locale);
	const n = intl.number(locale).format(unconfirmed);
	if (locale === 'fr')
		return unconfirmed < 2
			? `${n} autre trajet n’a pas pu être confirmé, effectué ou non\u00a0: entre ${low} et ${high} des trajets ont été effectués.`
			: `${n} autres trajets n’ont pas pu être confirmés, effectués ou non\u00a0: entre ${low} et ${high} des trajets ont été effectués.`;
	return `${n} more ${unconfirmed === 1 ? 'trip' : 'trips'} could not be confirmed, run or not: between ${low} and ${high} ran.`;
}

/**
 * Which way the stop events missed, beside an on-time share: "early 72.0%, late 6.2%". A low
 * on-time share is often early arrival, not lateness; the reader needs both to say which.
 */
export function missDirection(
	counts: Record<string, number | null | undefined> | null | undefined,
	locale: Locale,
) {
	const early = counts?.early;
	const late = counts?.late;
	const classified = counts?.classified;
	if (early == null || late == null || classified == null || !(classified > 0)) return null;
	const share = (count: number) => recordPercent(count / classified, locale);
	return locale === 'fr'
		? `en avance ${share(early)}, en retard ${share(late)}`
		: `early ${share(early)}, late ${share(late)}`;
}

/**
 * One sentence for an hour grid with no hour to judge, after its "Too few to judge" mark:
 * "358 stop arrivals in 7 days, and an hour needs 30."
 */
export function noHourObserved(locale: Locale) {
	return locale === 'fr'
		? 'Aucun passage n’a été observé, à aucune heure, à ces dates.'
		: 'No stop arrival was observed in any hour on these dates.';
}

export function tooFewHours(total: number, days: number, minimum: number | null, locale: Locale) {
	const count = (value: number) => intl.number(locale).format(value);
	const span = countedUnit(days, 'day', locale);
	if (locale === 'fr')
		return `${countedUnit(total, 'event', locale)} en ${span}${minimum == null ? '' : `, et il en faut ${count(minimum)} par heure`}.`;
	return `${countedUnit(total, 'event', locale)} in ${span}${minimum == null ? '' : `, and an hour needs ${count(minimum)}`}.`;
}
