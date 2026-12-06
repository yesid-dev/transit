import { intl, type Locale } from '#lib/i18n/copy.ts';
import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
import { presenterCopy } from '../presenter.copy.ts';
import { frenchAgency, type AgencyName } from './agency.ts';
import { closeSentence } from './sentence.ts';
import { hoursReading, minuteReading, recordRatio, searchCount, singularCount } from './units.ts';

/**
 * The words of a live status mark. A late or early vehicle reads as its delay alone ("14 min
 * late"); an on-time vehicle keeps "On time" and gives a small gap in brackets ("On time (4 min
 * behind)"), and nothing when it is on schedule.
 */
export function liveStatusWords(
	status: 'early' | 'on_time' | 'late' | 'unknown',
	label: string,
	delaySeconds: number | null | undefined,
	locale: Locale,
): { label: string; detail?: string } {
	if (status === 'unknown' || delaySeconds == null || !Number.isFinite(delaySeconds))
		return { label };
	const minutes = Math.abs(delaySeconds) / 60;
	// The display rounds to a tenth of a minute.
	if (minutes < 0.05) return { label };
	const copy = presenterCopy[locale];
	const magnitude = minuteReading(minutes, locale)!;
	if (status === 'on_time')
		return { label, detail: delaySeconds < 0 ? copy.ahead(magnitude) : copy.behind(magnitude) };
	return { label: status === 'early' ? copy.early(magnitude) : copy.late(magnitude) };
}

export function liveDelayLabels(locale: Locale) {
	const { band, delayUnknown } = transitTerms[locale];
	return { early: band.early, on_time: band.onTime, late: band.late, unknown: delayUnknown };
}

export function lineVehicleSentence(
	counts: Record<keyof ReturnType<typeof liveDelayLabels>, number>,
	locale: Locale,
) {
	const count = (value: number) => searchCount(value, locale);
	const total = counts.early + counts.on_time + counts.late + counts.unknown;
	if (total === 0)
		return locale === 'fr'
			? 'véhicule en service sur cette ligne en ce moment.'
			: 'vehicles are running on this line now.';
	const one = singularCount(total, locale);
	if (locale === 'fr') {
		return `${one ? 'véhicule circule' : 'véhicules circulent'} sur cette ligne en ce moment\u00a0: ${count(counts.early)} en avance, ${count(counts.on_time)} à l’heure, ${count(counts.late)} en retard${counts.unknown ? `, ${count(counts.unknown)} dont le retard est inconnu` : ''}.`;
	}
	return `${one ? 'vehicle is' : 'vehicles are'} running on this line now: ${count(counts.early)} early, ${count(counts.on_time)} on time, ${count(counts.late)} late${counts.unknown ? `, ${count(counts.unknown)} with delay unknown` : ''}.`;
}

/**
 * A stop with no vehicle in the next 15 minutes answers with the next one instead of a zero:
 * "35 min until the next vehicle: line 361 toward Nord, scheduled 04:34."
 */
export function stopNextVehicleSentence(
	next: { line: string | null; toward: string | null; scheduled: string | null },
	locale: Locale,
) {
	const fr = locale === 'fr';
	const parts = [
		next.line ? (fr ? `ligne ${next.line}` : `line ${next.line}`) : null,
		next.toward ? (fr ? `vers ${next.toward}` : `toward ${next.toward}`) : null,
	].filter(Boolean);
	const where = parts.join(' ');
	const when = next.scheduled
		? fr
			? `prévu à ${next.scheduled}`
			: `scheduled ${next.scheduled}`
		: null;
	const detail = [where || null, when].filter(Boolean).join(', ');
	const lead = fr ? 'avant le prochain véhicule' : 'until the next vehicle';
	return closeSentence(detail ? `${lead}${fr ? '\u00a0:' : ':'} ${detail}` : lead);
}

/**
 * A line with no vehicle reporting says so in words. Before the day's first scheduled trip it
 * names that trip; otherwise it says only what the feed shows.
 */
export function lineNoVehicleSentence(firstTrip: string | null, locale: Locale) {
	if (firstTrip)
		return locale === 'fr'
			? `Aucun trajet en cours. Premier trajet à ${firstTrip}.`
			: `No trip is running now. First trip at ${firstTrip}.`;
	return locale === 'fr'
		? 'Aucun véhicule ne transmet sa position sur cette ligne en ce moment.'
		: 'No vehicle is reporting on this line now.';
}

/**
 * Said once under a live table when the city's feed gives no direction for its vehicles (and,
 * with `nextStop`, no next stop either), instead of "Unknown" on every row.
 */
export function noHeadingNote(agency: AgencyName, locale: Locale, nextStop = false) {
	if (locale === 'fr') {
		const of = frenchAgency(agency).of;
		return nextStop
			? `Le flux ${of} n’indique ni la direction ni le prochain arrêt de ses véhicules.`
			: `Le flux ${of} n’indique pas la direction de ses véhicules.`;
	}
	return nextStop
		? `${agency.name}’s feed does not say where a vehicle is heading or its next stop.`
		: `${agency.name}’s feed does not say where a vehicle is heading.`;
}

/**
 * Said where a vehicle's next stop would be when the city's live feed gives no next stop for any
 * vehicle: the gap is the agency's, not Transit's.
 */
export function noNextStopNote(agency: AgencyName, locale: Locale) {
	if (locale === 'fr') return `Le flux ${frenchAgency(agency).of} n’indique pas le prochain arrêt.`;
	return `${agency.name}’s feed does not give the next stop.`;
}

/**
 * What a vehicle's reporting interruptions mean, after their count: "times it stopped reporting,
 * about 2.4 an hour". The rate per 100 hours stays on How we measure. Without a count the rate
 * leads: "About 2.4 times an hour it stopped reporting".
 */
export function reportingGapsReading(
	per100Hours: number | null | undefined,
	gaps: number | null | undefined,
	locale: Locale,
	silentHours?: number | null,
) {
	const reading = reportingGapsRate(per100Hours, gaps, locale);
	const length = reportingGapLength(gaps, silentHours, locale);
	return reading && length ? `${reading}, ${length}` : reading;
}

/**
 * How long an interruption lasts on average, from the silent time and the count the engine
 * returns: "about 74 s each on average". A feed that pauses about a minute between reports reads
 * very differently from a vehicle silent for minutes.
 */
export function reportingGapLength(
	gaps: number | null | undefined,
	silentHours: number | null | undefined,
	locale: Locale,
) {
	if (gaps == null || gaps <= 0 || silentHours == null || !Number.isFinite(silentHours))
		return null;
	const seconds = (silentHours * 3600) / gaps;
	const length =
		seconds < 120
			? `${intl.number(locale, { maximumFractionDigits: 0 }).format(seconds)}\u00a0s`
			: minuteReading(seconds / 60, locale)!;
	if (locale === 'fr')
		return gaps === 1 ? `d’une durée de ${length}` : `d’une durée moyenne de ${length}`;
	return gaps === 1 ? `lasting ${length}` : `lasting ${length} on average`;
}

function reportingGapsRate(
	per100Hours: number | null | undefined,
	gaps: number | null | undefined,
	locale: Locale,
) {
	const fr = locale === 'fr';
	const rate =
		per100Hours == null || !Number.isFinite(per100Hours) || ((gaps ?? 0) > 0 && per100Hours < 10)
			? null
			: intl.number(locale, { maximumFractionDigits: 1 }).format(per100Hours / 100);
	if (gaps == null)
		return rate == null
			? null
			: fr
				? `Environ ${rate} interruptions des signalements par heure`
				: `About ${rate} times an hour it stopped reporting`;
	const what = fr
		? singularCount(gaps, locale)
			? 'interruption des signalements'
			: 'interruptions des signalements'
		: gaps === 1
			? 'time it stopped reporting'
			: 'times it stopped reporting';
	if (rate == null) return what;
	return fr ? `${what}, environ ${rate} par heure` : `${what}, about ${rate} an hour`;
}

export function daysInService(days: number, periodDays: number | null, locale: Locale) {
	const count = periodDays
		? recordRatio(days, intl.number(locale).format(periodDays), locale)
		: intl.number(locale).format(days);
	const one = !periodDays && singularCount(days, locale);
	return `${count} ${locale === 'fr' ? (one ? 'jour' : 'jours') : one ? 'day' : 'days'}`;
}

export function hoursInService(hours: number, locale: Locale) {
	return `${hoursReading(hours, locale)} ${locale === 'fr' ? 'en service' : 'in service'}`;
}

export function didNotReport(locale: Locale) {
	return locale === 'fr' ? 'Aucun signalement pour ces dates.' : 'Did not report on these dates.';
}

export function lastReport(age: string, locale: Locale) {
	return locale === 'fr' ? `dernier signalement ${age}` : `last report ${age}`;
}

export function roomOnBoardUnavailable(agency: AgencyName, locale: Locale, published?: boolean) {
	if (published === false)
		return locale === 'fr'
			? `${frenchAgency(agency).start} ne publie pas la place à bord.`
			: `${agency.name} does not publish room on board.`;
	if (published === true)
		return locale === 'fr'
			? `Transit n’a pas relevé la place à bord des véhicules ${frenchAgency(agency).of} à ces dates.`
			: `Transit did not record room on board for ${agency.name} on these dates.`;
	return locale === 'fr'
		? 'Les données sur la place à bord sont indisponibles à ces dates.'
		: 'Room-on-board data is unavailable for these dates.';
}
