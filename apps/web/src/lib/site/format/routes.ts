import { intl, type Locale } from '#lib/i18n/copy.ts';
import { serviceClockParts } from '#lib/utils/serviceDate.ts';
import type { NameSeparators } from '#lib/schemas/providers.ts';
import { compassSign, signKey, type LinePattern } from '../linePatterns';
import { presenterCopy } from '../presenter.copy.ts';
import { formatTransitName, stopDisplayName } from '../transitDisplay.ts';
import { frenchOf } from './french.ts';
import { readerClock } from './time.ts';
import { countedUnit, minuteReading, singularCount } from './units.ts';

/**
 * A part of the day with at most one trip an hour is said as its trips, not as an interval
 * spread over hours with no service: "10 trips, the last at 00:38".
 * `lastTrips` are the day's last departures as service times ("24:38:00").
 */
export function sparseService(
	tripsPerDay: number,
	part: { start: number; end: number },
	lastTrips: readonly unknown[],
	locale: Locale,
) {
	const rounded = Math.round(tripsPerDay);
	const count = intl.number(locale).format(rounded);
	const trips =
		locale === 'fr'
			? `${count} ${rounded < 2 ? 'trajet' : 'trajets'}`
			: `${count} ${rounded === 1 ? 'trip' : 'trips'}`;
	const lead =
		rounded === tripsPerDay ? trips : locale === 'fr' ? `Environ ${trips}` : `About ${trips}`;
	const last = [
		...new Set(
			lastTrips.flatMap((value) => {
				const parts = serviceClockParts(value);
				if (!parts) return [];
				const hour = parts.hours % 24;
				return hour >= part.start && hour < part.end
					? [readerClock(hour, parts.minutes, locale)]
					: [];
			}),
		),
	];
	if (last.length !== 1) return lead;
	return locale === 'fr' ? `${lead}, le dernier à ${last[0]}` : `${lead}, the last at ${last[0]}`;
}

/** A planned rate in a rider's words: "About 4 trips an hour", "Fewer than 1 trip an hour". */
export function tripsAnHour(tripsPerHour: number, locale: Locale) {
	const rounded = Math.round(tripsPerHour);
	if (rounded < 1)
		return locale === 'fr' ? 'Moins d’un trajet par heure' : 'Fewer than 1 trip an hour';
	const count = intl.number(locale).format(rounded);
	const trips =
		locale === 'fr'
			? `${count} ${rounded < 2 ? 'trajet' : 'trajets'} par heure`
			: `${count} ${rounded === 1 ? 'trip' : 'trips'} an hour`;
	if (rounded === tripsPerHour) return trips;
	return locale === 'fr' ? `Environ ${trips}` : `About ${trips}`;
}

/** The trips behind one clock hour's rate: "27 trips over 7 days". */
export function tripsOverDays(trips: number, days: number, locale: Locale) {
	const count = countedUnit(trips, 'trip', locale);
	const span = countedUnit(days, 'day', locale);
	return locale === 'fr' ? `${count} sur ${span}` : `${count} over ${span}`;
}

export function tripsInHours(trips: number, hours: number, locale: Locale): string {
	const format = intl.number(locale);
	return presenterCopy[locale].tripsInHours(
		format.format(trips),
		format.format(hours),
		singularCount(trips, locale),
		singularCount(hours, locale),
	);
}

export function plannedInterval(tripsPerHour: number, locale: Locale) {
	const minutes = Math.max(1, Math.round(60 / tripsPerHour));
	const interval = minuteReading(minutes, locale);
	if (!interval) return locale === 'fr' ? 'Inconnue' : 'Unknown';
	if (minutes === 1) return locale === 'fr' ? 'chaque minute' : 'every minute';
	return locale === 'fr' ? `toutes les ${interval}` : `every ${interval}`;
}

export function dailyScheduledTrips(trips: number, locale: Locale) {
	return intl.number(locale, { maximumFractionDigits: 1 }).format(trips);
}

/**
 * A terminus as riders name it: the agency's cross street in brackets is dropped ("Station
 * Laurier (Saint-Joseph / Berri)" reads "Station Laurier"). A compass word in brackets stays.
 */
export function terminusName(name: string): string {
	const [, place, bracket] = /^(.*\S)\s*\(([^()]*)\)$/u.exec(name.trim()) ?? [];
	return place !== undefined && !compassSign.test(bracket?.trim() ?? '') ? place : name.trim();
}

/**
 * A terminus written as a place a rider goes. A name that starts with a lowercase particle ("du
 * Parc / Saint-Antoine") is a cross street: French reads it as "l’arrêt du …", never
 * "Vers du …"; English keeps the agency's name as it is.
 */
function terminusPlace(name: string, locale: Locale, rule?: NameSeparators) {
	const published = formatTransitName(terminusName(name), locale, rule);
	// A name written in capitals reads in title case; its leading particle is still a particle.
	const shouted = published === published.toLocaleUpperCase();
	const shown = stopDisplayName(published);
	// In capitals only a whole word is a particle: "DE LA GAUCHETIÈRE", never "DUFFERIN".
	const particle = (
		shouted ? /^(?:du|de|des)(?=\s)|^d['’](?=\p{L})/iu : /^(?:du|de|des|d['’])(?=[\s\p{L}])/u
	).exec(shown)?.[0];
	if (!particle) return shown;
	const place = particle.toLowerCase() + shown.slice(particle.length);
	return locale === 'fr' ? `l’arrêt ${place}` : place;
}

export function riderHeadsign(headsign: string | null | undefined, pattern?: LinePattern) {
	const sign = headsign?.trim().replace(/\s+/gu, ' ');
	const terminus = sign && compassSign.test(sign) && pattern?.termini[signKey(sign)];
	return terminus ? `${terminusName(terminus)} (${sign})` : sign;
}

/** "Est destination Station Crémazie", "Ouest - Vers YUL Aéroport": a compass word and a terminus. */
const compassDestination =
	/^(est|ouest|nord|sud|east|west|north|south)\s*-?\s*(?:destination|vers|to|toward)\s+(\S.*)$/iu;

const compassWords: Record<string, { sentence: [string, string]; cell: [string, string] }> = {
	est: { sentence: ['the east', 'l’est'], cell: ['East', 'Est'] },
	ouest: { sentence: ['the west', 'l’ouest'], cell: ['West', 'Ouest'] },
	nord: { sentence: ['the north', 'le nord'], cell: ['North', 'Nord'] },
	sud: { sentence: ['the south', 'le sud'], cell: ['South', 'Sud'] },
};

/** The agency's compass word beside a terminus: "(Est)" in English, "(est)" in French. */
function compassBracket(sign: string, locale: Locale) {
	return locale === 'fr' ? sign.charAt(0).toLocaleLowerCase('fr') + sign.slice(1) : sign;
}

/**
 * Where a trip goes, the one way every screen writes it. A known terminus reads as the terminus
 * with the agency's compass word in brackets ("Station Laurier (Est)", "(est)" in French). A
 * compass word with no terminus reads in the reader's language: "the east" / "l’est" in a
 * sentence, "East" / "Est" in a table cell under a "Toward" heading. Any other headsign reads as
 * published. Pass a headsign already resolved by the line directory (`riderHeadsign`).
 */
export function directionName(
	headsign: string | null | undefined,
	locale: Locale,
	rule?: NameSeparators,
	place: 'sentence' | 'cell' = 'sentence',
): string {
	const name = headsign?.trim().replace(/\s+/gu, ' ');
	if (!name) return presenterCopy[locale].unknownDirection;
	const [destination, compassWord = '', destinationPlace = ''] =
		compassDestination.exec(name) ?? [];
	if (destination)
		return `${terminusPlace(destinationPlace, locale, rule)} (${compassBracket(compassWord, locale)})`;
	const [terminus, terminusText = '', terminusCompass = ''] =
		/^(.*) \(([^()]*)\)$/u.exec(name) ?? [];
	if (terminus && compassSign.test(terminusCompass))
		return `${terminusPlace(terminusText, locale, rule)} (${compassBracket(terminusCompass, locale)})`;
	const [compass, sign = '', after] = compassSign.exec(name) ?? [];
	if (compass) {
		const key =
			{ east: 'est', west: 'ouest', north: 'nord', south: 'sud' }[sign.toLowerCase()] ??
			sign.toLowerCase();
		const word = compassWords[key]?.[place][locale === 'fr' ? 1 : 0] ?? sign;
		return after ? `${word} ${after.trim()}` : word;
	}
	return terminusPlace(name, locale, rule);
}

/** "Toward Station Laurier (Est)", "Vers l’est"; `capital = false` for the middle of a sentence. */
export function towardReading(name: string, locale: Locale, rule?: NameSeparators, capital = true) {
	const label = presenterCopy[locale].toward(directionName(name, locale, rule));
	return capital ? label : label.charAt(0).toLowerCase() + label.slice(1);
}

export function lineSubtitle(
	type: number | null,
	ends: readonly string[] | undefined,
	locale: Locale,
	rule?: NameSeparators,
	company?: string | null,
) {
	const modes: Record<number, [string, string]> = {
		0: ['Light rail', 'Train léger'],
		1: ['Metro', 'Métro'],
		2: ['Train', 'Train'],
		4: ['Ferry', 'Traversier'],
	};
	const mode = type == null ? undefined : modes[type]?.[locale === 'fr' ? 1 : 0];
	const stops = [...new Set((ends ?? []).map((name) => terminusPlace(name, locale, rule)))];
	const lead = company?.trim() || undefined;
	return (
		[lead, mode, routeBetween(stops, locale, Boolean(lead || mode))].filter(Boolean).join(' · ') ||
		undefined
	);
}

/**
 * "Gare Montréal-Ouest to Station Laurier"; in French "De Gare Montréal-Ouest à Station Laurier".
 * When French elision cannot be told from the name ("De Lorimier", "Honoré-Beaugrand", an English
 * "Yonge"), the line reads with an arrow, which needs no preposition.
 */
function routeBetween(stops: string[], locale: Locale, afterMode: boolean) {
	if (locale !== 'fr') {
		const route = stops.join(' to ');
		return afterMode ? route : route.charAt(0).toLocaleUpperCase('en') + route.slice(1);
	}
	if (stops.length !== 2) return stops.join(' à ');
	const [from = '', to = ''] = stops;
	const start = frenchOf(from, !afterMode);
	return start ? `${start} à ${to}` : `${from} → ${to}`;
}

export function lineRecordHeading(
	line: { number: string | null; name: string | null; label: string },
	locale: Locale,
) {
	const { number, name, label } = line;
	if (!name || !number || !/^\d+$/u.test(number) || name === number) return name ?? label;
	const prefix = locale === 'fr' ? 'Ligne' : 'Line';
	const leading = /^(?:line|ligne)[\s\p{P}\p{S}]+(\d+)(?=$|[\s\p{P}\p{S}])/iu.exec(name);
	let remainder =
		leading?.[1] === number ? name.slice(leading[0].length).replace(/^[\s\p{P}\p{S}]+/u, '') : name;
	// "Route 216" only says the number again.
	const restated = /^(?:route|line|ligne|bus|circuit)[\s\p{P}\p{S}]+(\d+)[\s\p{P}\p{S}]*$/iu.exec(
		remainder,
	);
	if (restated?.[1] === number) remainder = '';
	return [prefix, number, remainder].filter(Boolean).join(' ');
}

export function directionLabel(
	direction: string | number | null | undefined,
	headsigns: Readonly<Record<number, string>>,
	locale: Locale,
	rule?: NameSeparators,
): string {
	const name = direction == null || direction === '' ? null : headsigns[Number(direction)];
	const copy = presenterCopy[locale];
	return name?.trim() ? towardReading(name, locale, rule) : copy.unknownDirection;
}

export function lineName(
	number: string | null | undefined,
	name: string | null | undefined,
	fallback: () => string,
	spoken: (label: string) => string,
) {
	number = number?.trim() || null;
	name = name?.trim() || null;
	const label = number && name && number !== name ? `${number} · ${name}` : (number ?? name);
	if (label) return { number, name, label, spoken: spoken(label) };
	const missing = fallback();
	return { number, name, label: missing, spoken: missing };
}
