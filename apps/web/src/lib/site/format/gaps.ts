import type { Locale } from '#lib/i18n/copy.ts';
import { frenchAgency, possessive, type AgencyName } from './agency.ts';

/**
 * Whose gap it is. A value the agency does not publish names that agency ("… does not publish
 * …"); a value Transit did not collect says "Transit". Screens ask here for the sentence instead
 * of writing their own, so every gap reads the same and French agency grammar is applied once.
 * A sentence that takes `agency: null` is for a page whose city is not known yet; it then names
 * "the agency" without guessing which one.
 */

function either(locale: Locale, en: string, fr: string) {
	return locale === 'fr' ? fr : en;
}

/** The agency has no open service-alert feed in the provider declaration. */
export function alertsNotPublished(agency: AgencyName, locale: Locale, website = false) {
	if (locale === 'fr') {
		const sentence = `${frenchAgency(agency).start} ne publie pas ses avis de service en données ouvertes.`;
		return website ? `${sentence} Ils sont affichés sur son site Web.` : sentence;
	}
	const sentence = `${agency.name} does not publish its service alerts as open data.`;
	return website ? `${sentence} It posts them on its website.` : sentence;
}

/** Transit has no archived notices for these dates despite a declared source. */
export function alertsNotCollected(agency: AgencyName, locale: Locale) {
	return locale === 'fr'
		? `Transit n’a aucune archive des avis ${frenchAgency(agency).of} pour ces dates.`
		: `Transit has no record of ${agency.name}’s notices for these dates.`;
}

export function alertsNotPublishedLine(agency: AgencyName, locale: Locale, website = false) {
	const sentence = alertsNotPublished(agency, locale, website);
	return locale === 'fr' ? `Non publié\u00a0: ${sentence}` : `Not published: ${sentence}`;
}

/** A city whose alerts Transit collects, on dates the record holds none of them. */
export function alertsNotTrackedOnDates(agency: AgencyName, locale: Locale) {
	const sentence = alertsNotCollected(agency, locale);
	return locale === 'fr' ? `Non suivi\u00a0: ${sentence}` : `Not tracked: ${sentence}`;
}

/** The agency's notices carry no effect (detour, reduced service, …). */
export function noticeEffectNotPublished(agency: AgencyName, locale: Locale) {
	return either(
		locale,
		`${agency.name} does not publish the effect of its notices.`,
		`${frenchAgency(agency).start} ne publie pas l’effet de ses avis.`,
	);
}

/** A line with no real-time feed, shown from its timetable. */
export function liveFeedNotPublishedForLine(agency: AgencyName, locale: Locale) {
	return either(
		locale,
		`${agency.name} publishes no real-time feed for this line. Its timetable is shown below.`,
		`${frenchAgency(agency).start} ne publie pas de flux en temps réel pour cette ligne. Son horaire est présenté ci-dessous.`,
	);
}

/** Lines with no real-time feed, listed apart from the ranked ones. */
export function liveFeedNotPublishedForLines(agency: AgencyName | null, locale: Locale) {
	return agency
		? either(
				locale,
				`${agency.name} publishes no real-time feed for these lines, so they are listed apart and never ranked.`,
				`${frenchAgency(agency).start} ne publie aucun flux en temps réel pour ces lignes\u00a0: elles sont présentées à part et jamais classées.`,
			)
		: either(
				locale,
				'The agency publishes no real-time feed for these lines, so they are listed apart and never ranked.',
				'La société de transport ne publie aucun flux en temps réel pour ces lignes\u00a0: elles sont présentées à part et jamais classées.',
			);
}

/** A schedule-only line: nothing observed to measure against its timetable. */
export function vehiclePositionsNotPublishedForLine(agency: AgencyName | null, locale: Locale) {
	return agency
		? either(
				locale,
				`${agency.name} publishes no vehicle positions for this line.`,
				`${frenchAgency(agency).start} ne publie aucune position de véhicule pour cette ligne.`,
			)
		: either(
				locale,
				'The agency publishes no vehicle positions for this line.',
				'La société de transport ne publie aucune position de véhicule pour cette ligne.',
			);
}

/** The timetable leaves a stop's wheelchair boarding undeclared. */
export function wheelchairBoardingNotDeclared(agency: AgencyName, locale: Locale) {
	return either(
		locale,
		`${agency.name} does not declare wheelchair boarding for this stop.`,
		`${frenchAgency(agency).start} ne déclare pas l’accessibilité en fauteuil roulant pour cet arrêt.`,
	);
}

/**
 * The timetable names no blocks (the chain of trips one vehicle is scheduled to run) on a service
 * date. `then` says what the page does instead: offer the other lookups, or show vehicle shifts.
 */
export function blocksNotPublished(
	agency: AgencyName | null,
	locale: Locale,
	then: 'lookup' | 'shifts',
) {
	const [en, fr] =
		then === 'lookup'
			? [
					'Look up a vehicle shift by vehicle number or line instead.',
					'Consultez plutôt le quart d’un véhicule par son numéro ou par ligne.',
				]
			: ['Vehicle shifts are shown instead.', 'Les quarts des véhicules sont affichés à la place.'];
	return either(
		locale,
		`${agency?.name ?? 'The agency'} did not group its trips into blocks in its timetable for this service date. ${en}`,
		`${agency ? frenchAgency(agency).start : 'La société de transport'} n’a pas regroupé ses trajets en blocs de service dans son horaire à cette date de service. ${fr}`,
	);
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

/** Whose gap late live data is: the agency's source, Transit, or not known. */
export type LiveDataGap = 'source-unreadable' | 'source-unreachable' | 'transit' | 'unknown';

/**
 * The Live notice for late live data, in one or two short sentences: whose gap it is, then when
 * the data was last updated (and, when `shown` is true, that the retained data is still shown).
 * `age` is a relative time ("5 minutes ago"), or null when it is unknown. With `some`, only part
 * of what the page shows is late, so no age is given. An unknown gap blames no one: it says
 * plainly that the data is late.
 */
export function liveDataLate(
	gap: LiveDataGap,
	agency: AgencyName | null,
	locale: Locale,
	{ age, some = false, shown = true }: { age: string | null; some?: boolean; shown?: boolean },
) {
	const fr = agency ? frenchAgency(agency) : null;
	const cause = {
		'source-unreadable': either(
			locale,
			`${agency?.name ?? 'The agency'} published a live file that could not be read.`,
			`${fr?.start ?? 'La société de transport'} a publié des données en direct illisibles.`,
		),
		'source-unreachable': either(
			locale,
			`${agency ? possessive(agency.name) : 'The agency’s'} live feed is not answering.`,
			`Le flux en direct ${fr?.of ?? 'de la société de transport'} ne répond pas.`,
		),
		transit: either(
			locale,
			'Transit could not refresh live data.',
			'Transit n’a pas pu actualiser les données en direct.',
		),
		unknown: null,
	}[gap];
	if (some && !cause) {
		return shown
			? either(
					locale,
					'Some live data shown is late.',
					'Une partie des données en direct affichées est en retard.',
				)
			: either(
					locale,
					'Some live data is late.',
					'Une partie des données en direct est en retard.',
				);
	}
	const second = some
		? shown
			? either(
					locale,
					'Some data shown is late.',
					'Une partie des données affichées est en retard.',
				)
			: either(locale, 'Some live data is late.', 'Une partie des données en direct est en retard.')
		: shown
			? gap === 'source-unreadable'
				? age
					? either(
							locale,
							`Showing the last readable data, updated ${age}.`,
							`Les dernières données lisibles, mises à jour ${age}, restent affichées.`,
						)
					: either(
							locale,
							'Showing the last readable data.',
							'Les dernières données lisibles restent affichées.',
						)
				: age
					? either(
							locale,
							`Showing data last updated ${age}.`,
							`Les données affichées ont été mises à jour ${age}.`,
						)
					: cause
						? either(
								locale,
								'Showing the last data received.',
								'Les dernières données reçues restent affichées.',
							)
						: null
			: age
				? gap === 'source-unreadable'
					? either(
							locale,
							`Last readable update: ${age}.`,
							`Dernière mise à jour lisible\u00a0: ${age}.`,
						)
					: either(locale, `Last update: ${age}.`, `Dernière mise à jour\u00a0: ${age}.`)
				: null;
	if (cause) return second ? `${cause} ${second}` : cause;
	if (second)
		return `${either(locale, 'Live data is late.', 'Les données en direct sont en retard.')} ${second}`;
	return either(
		locale,
		'Live data is late, and its last update time is unknown.',
		'Les données en direct sont en retard et l’heure de leur dernière mise à jour est inconnue.',
	);
}

/** A few words for a live stamp that replaces its age while the data is late. */
export function liveDataLateShort(gap: LiveDataGap, agency: AgencyName | null, locale: Locale) {
	const fr = agency ? frenchAgency(agency) : null;
	switch (gap) {
		case 'source-unreadable':
			return either(
				locale,
				`unreadable file from ${agency?.name ?? 'the agency'}`,
				`données illisibles ${fr?.of ?? 'de la société de transport'}`,
			);
		case 'source-unreachable':
			return either(
				locale,
				`${agency?.name ?? 'agency'} not answering`,
				`${fr?.subject ?? 'la société de transport'} ne répond pas`,
			);
		case 'transit':
			return either(locale, 'refresh unavailable', 'actualisation indisponible');
		case 'unknown':
			return either(locale, 'late', 'en retard');
	}
}
