import type { CaptureFeedPause } from '#lib/live/captureSnapshot.ts';
import type { Locale } from '#lib/i18n/copy.ts';
import { frenchAgency, possessive, type AgencyName } from './agency.ts';
import { frenchOf as elidedOf } from './french.ts';
import { PRODUCT_NAME } from '../deployment.ts';

/**
 * Whose gap it is. A value the agency does not publish names that agency ("… does not publish
 * …"); a value this site did not collect names the site. "Does not publish" needs the provider
 * declaration or an Engine reason: rows or notices that lack a value do not say whose gap it is,
 * so their sentence states only what is known. Screens ask here for the sentence instead of
 * writing their own, so every gap reads the same and French agency grammar is applied once.
 * A sentence that takes `agency: null` is for a page whose city is not known yet; it then names
 * "the agency" without guessing which one.
 */

function either(locale: Locale, en: string, fr: string) {
	return locale === 'fr' ? fr : en;
}

/** The agency's English name, or null when unknown or blank. */
function englishName(agency: AgencyName | null): string | null {
	return agency?.name.trim() || null;
}

/**
 * The agency as the subject of a French sentence, and the words that agree with it: plural for a
 * declared "des …" form. Before the city is known (or with a blank name) it is "la société de
 * transport".
 */
function frenchSubject(agency: AgencyName | null) {
	const french = agency ? frenchAgency(agency) : null;
	return {
		start: french?.start.trim() || 'La société de transport',
		subject: french?.subject.trim() || 'la société de transport',
		agree: (singular: string, plural: string) => (french?.plural ? plural : singular),
	};
}

/** The agency has no open service-alert feed in the provider declaration. */
export function alertsNotPublished(agency: AgencyName, locale: Locale, website = false) {
	if (locale === 'fr') {
		const who = frenchSubject(agency);
		const sentence = `${who.start} ${who.agree('ne publie pas ses', 'ne publient pas leurs')} avis de service en données ouvertes.`;
		return website
			? `${sentence} Ils sont affichés sur ${who.agree('son', 'leur')} site Web.`
			: sentence;
	}
	const sentence = `${agency.name} does not publish its service alerts as open data.`;
	return website ? `${sentence} It posts them on its website.` : sentence;
}

/** Transit has no archived notices for these dates despite a declared source. */
export function alertsNotCollected(agency: AgencyName, locale: Locale) {
	return locale === 'fr'
		? `${PRODUCT_NAME} n’a aucune archive des avis ${frenchAgency(agency).of} pour ces dates.`
		: `${PRODUCT_NAME} has no record of ${agency.name}’s notices for these dates.`;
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

/** None of the notices shown carries an effect (detour, reduced service, …). */
export function noticeEffectNotListed(locale: Locale) {
	return either(
		locale,
		'No effect is listed for these notices.',
		'Aucun effet n’est indiqué pour ces avis.',
	);
}

/** A line with no real-time feed, shown from its timetable. */
export function liveFeedNotPublishedForLine(agency: AgencyName, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency.name} publishes no real-time feed for this line. Its timetable is shown below.`,
		`${who.start} ${who.agree('ne publie', 'ne publient')} pas de flux en temps réel pour cette ligne. ${who.agree('Son', 'Leur')} horaire est présenté ci-dessous.`,
	);
}

/** Lines with no real-time feed, listed apart from the ranked ones. */
export function liveFeedNotPublishedForLines(agency: AgencyName | null, locale: Locale) {
	const who = frenchSubject(agency);
	return agency
		? either(
				locale,
				`${agency.name} publishes no real-time feed for these lines, so they are listed apart and never ranked.`,
				`${who.start} ${who.agree('ne publie', 'ne publient')} aucun flux en temps réel pour ces lignes\u00a0: elles sont présentées à part et jamais classées.`,
			)
		: either(
				locale,
				'The agency publishes no real-time feed for these lines, so they are listed apart and never ranked.',
				'La société de transport ne publie aucun flux en temps réel pour ces lignes\u00a0: elles sont présentées à part et jamais classées.',
			);
}

/** A schedule-only line: nothing observed to measure against its timetable. */
export function vehiclePositionsNotPublishedForLine(agency: AgencyName | null, locale: Locale) {
	const who = frenchSubject(agency);
	return agency
		? either(
				locale,
				`${agency.name} publishes no vehicle positions for this line.`,
				`${who.start} ${who.agree('ne publie', 'ne publient')} aucune position de véhicule pour cette ligne.`,
			)
		: either(
				locale,
				'The agency publishes no vehicle positions for this line.',
				'La société de transport ne publie aucune position de véhicule pour cette ligne.',
			);
}

/** A stop whose wheelchair field says "no information" (GTFS 0): the agency's gap. */
export function noAccessibilityInformation(agency: AgencyName, locale: Locale) {
	return either(
		locale,
		`No accessibility information for this stop in ${possessive(agency.name)} timetable.`,
		`Aucune information d’accessibilité pour cet arrêt dans l’horaire ${frenchAgency(agency).of}.`,
	);
}

/** The timetable carries no wheelchair boarding value at all for a stop. */
export function wheelchairBoardingNotDeclared(agency: AgencyName, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency.name} does not declare wheelchair boarding for this stop.`,
		`${who.start} ${who.agree('ne déclare', 'ne déclarent')} pas l’accessibilité en fauteuil roulant pour cet arrêt.`,
	);
}

/** What the Blocks page does without blocks: offer the other lookups, or show vehicle shifts. */
function insteadOfBlocks(then: 'lookup' | 'shifts') {
	return then === 'lookup'
		? [
				'Look up a vehicle shift by vehicle number or line instead.',
				'Consultez plutôt le quart d’un véhicule par son numéro ou par ligne.',
			]
		: ['Vehicle shifts are shown instead.', 'Les quarts des véhicules sont affichés à la place.'];
}

/** The timetable names no blocks (the chain of trips one vehicle runs) on a service date. */
export function blocksNotPublished(
	agency: AgencyName | null,
	locale: Locale,
	then: 'lookup' | 'shifts',
) {
	const [en, fr] = insteadOfBlocks(then);
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency?.name ?? 'The agency'} did not group its trips into blocks in its timetable for this service date. ${en}`,
		`${who.start} ${who.agree('n’a pas regroupé ses', 'n’ont pas regroupé leurs')} trajets en blocs de service dans ${who.agree('son', 'leur')} horaire à cette date de service. ${fr}`,
	);
}

/** Transit has no blocks for a service date, whatever the timetable names. */
export function blocksNotKept(locale: Locale, then: 'lookup' | 'shifts') {
	const [en, fr] = insteadOfBlocks(then);
	return either(
		locale,
		`${PRODUCT_NAME} has no blocks for this service date. ${en}`,
		`${PRODUCT_NAME} n’a aucun bloc de service pour cette date de service. ${fr}`,
	);
}

/** Why Transit cannot show one service date: a sentence, and a few words for a date list. */
const serviceDateGaps = {
	no_manifest: {
		sentence: [
			`${PRODUCT_NAME} has no record for this service date.`,
			`${PRODUCT_NAME} n’a aucun bilan pour cette date de service.`,
		],
		short: [`no record from ${PRODUCT_NAME}`, `aucun bilan de ${PRODUCT_NAME}`],
	},
	invalid_manifest: {
		sentence: [
			`${PRODUCT_NAME} could not check its record for this service date.`,
			`${PRODUCT_NAME} n’a pas pu vérifier son bilan pour cette date de service.`,
		],
		short: [
			`${PRODUCT_NAME} could not check its record`,
			`${PRODUCT_NAME} n’a pas pu vérifier son bilan`,
		],
	},
	file_missing: {
		sentence: [
			`The ${PRODUCT_NAME} record for this service date is missing a file.`,
			`Il manque un fichier au bilan de ${PRODUCT_NAME} pour cette date de service.`,
		],
		short: [
			`a file is missing from the ${PRODUCT_NAME} record`,
			`fichier manquant au bilan de ${PRODUCT_NAME}`,
		],
	},
	size_mismatch: {
		sentence: [
			`The ${PRODUCT_NAME} record for this service date is incomplete.`,
			`Le bilan de ${PRODUCT_NAME} pour cette date de service est incomplet.`,
		],
		short: [`the ${PRODUCT_NAME} record is incomplete`, `bilan de ${PRODUCT_NAME} incomplet`],
	},
	no_raw_captures: {
		sentence: [
			`${PRODUCT_NAME} received no live data for this service date.`,
			`${PRODUCT_NAME} n’a reçu aucune donnée en direct pour cette date de service.`,
		],
		short: [
			`${PRODUCT_NAME} received no live data`,
			`${PRODUCT_NAME} n’a reçu aucune donnée en direct`,
		],
	},
	no_schedule_edition: {
		sentence: [
			`${PRODUCT_NAME} has no timetable for this service date.`,
			`${PRODUCT_NAME} n’a aucun horaire pour cette date de service.`,
		],
		short: [`${PRODUCT_NAME} has no timetable`, `${PRODUCT_NAME} n’a aucun horaire`],
	},
	schedule_archive_unreadable: {
		sentence: [
			`${PRODUCT_NAME} could not read the timetable for this service date.`,
			`${PRODUCT_NAME} n’a pas pu lire l’horaire de cette date de service.`,
		],
		short: [
			`${PRODUCT_NAME} could not read the timetable`,
			`${PRODUCT_NAME} n’a pas pu lire l’horaire`,
		],
	},
} as const;

/** The sentence for a service date Transit cannot show, or null for any other reason. */
export function serviceDateGap(
	reason: string | null,
	locale: Locale,
	form: 'sentence' | 'short' = 'sentence',
) {
	if (!reason || !Object.hasOwn(serviceDateGaps, reason)) return null;
	const [en, fr] = serviceDateGaps[reason as keyof typeof serviceDateGaps][form];
	return either(locale, en, fr);
}

/** Said on a French page whose agency writes its names and notices in English only. */
export function publishesInEnglishOnly(agency: AgencyName) {
	const who = frenchSubject(agency);
	return `${who.start} ${who.agree('publie ses', 'publient leurs')} noms et ${who.agree('ses', 'leurs')} avis en anglais seulement.`;
}

/** The agency publishes no vehicle positions at all. */
export function vehiclePositionsNotPublished(agency: AgencyName | null, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency?.name ?? 'The agency'} does not publish vehicle positions.`,
		`${who.start} ${who.agree('ne publie pas les positions de ses', 'ne publient pas les positions de leurs')} véhicules.`,
	);
}

/** The agency does not publish a vehicle positions feed for the selected dates. */
export function vehiclePositionsFeedNotPublished(agency: AgencyName | null, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${englishName(agency) ?? 'The agency'} does not publish a vehicle positions feed for these dates.`,
		`${who.start} ${who.agree('ne publie', 'ne publient')} pas de flux de positions de véhicules pour ces dates.`,
	);
}

/** Legend label for a data-health table state that the agency does not publish. */
export function notPublishedByAgency(agency: AgencyName | null, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`Not published: ${englishName(agency) ?? 'the agency'} does not publish it`,
		`Non publié\u00a0: ${who.subject} ${who.agree('ne le publie', 'ne le publient')} pas`,
	);
}

/** The agency's feed could not tell its vehicles apart on one service date. */
export function vehicleNumbersNotStable(agency: AgencyName | null, locale: Locale) {
	return either(
		locale,
		`${agency ? possessive(agency.name) : 'The agency’s'} feed did not give stable vehicle numbers on this service date.`,
		`Le flux ${agency ? frenchAgency(agency).of : 'de la société de transport'} n’a pas fourni de numéros de véhicule stables à cette date de service.`,
	);
}

/** Transit received too little of a service date's vehicle positions to measure it. */
export function vehiclePositionsNotReceived(locale: Locale) {
	return either(
		locale,
		`${PRODUCT_NAME} did not receive vehicle positions for enough of this service date to measure it.`,
		`${PRODUCT_NAME} n’a pas reçu les positions des véhicules pendant une assez grande partie de cette date de service pour la mesurer.`,
	);
}

/** No vehicle can be followed one by one, for lack of positions or of stable numbers. */
export function vehiclesNotTracked(
	agency: AgencyName | null,
	locale: Locale,
	positionsPublished = true,
) {
	const fr = agency ? frenchAgency(agency) : null;
	const who = frenchSubject(agency);
	if (!positionsPublished)
		return either(
			locale,
			`${agency?.name ?? 'The agency'} does not publish vehicle positions, so vehicles are not tracked.`,
			`${who.start} ${who.agree('ne publie pas les positions de ses', 'ne publient pas les positions de leurs')} véhicules\u00a0: les véhicules ne sont pas suivis.`,
		);
	return either(
		locale,
		`${agency ? possessive(agency.name) : 'The agency’s'} feed does not give stable vehicle numbers, so vehicles are not tracked.`,
		`Le flux ${fr?.of ?? 'de la société de transport'} ne fournit pas de numéros de véhicule stables\u00a0: les véhicules ne sont pas suivis.`,
	);
}

/**
 * What the codes are in a list where no vehicle has a number to show. It says nothing about why:
 * no declaration the web reads says whether the agency publishes the painted numbers.
 */
export function feedCodesNote(agency: AgencyName | null, locale: Locale) {
	return either(
		locale,
		`Each code is the vehicle’s ID in ${agency ? possessive(agency.name) : 'the agency’s'} live feed.`,
		`Chaque code est l’identifiant du véhicule dans le flux en direct ${agency ? frenchAgency(agency).of : 'de la société de transport'}.`,
	);
}

/** The same on one vehicle's page: the words that lead into its code. */
export function feedCodeNote(agency: AgencyName | null, locale: Locale) {
	return either(
		locale,
		`ID in ${agency ? possessive(agency.name) : 'the agency’s'} live feed:`,
		`Identifiant dans le flux en direct ${agency ? frenchAgency(agency).of : 'de la société de transport'}\u00a0:`,
	);
}

/** Said beside a live list where a delay can read "Delay unknown". It names no cause. */
export function delayUnknownNote(subject: 'stop' | 'vehicle' | 'report', locale: Locale) {
	const [en, fr] = {
		stop: ['this stop', 'cet arrêt'],
		vehicle: ['the vehicle', 'le véhicule'],
		report: ['the last report', 'le dernier signalement'],
	}[subject] as [string, string];
	return either(
		locale,
		`“Delay unknown” means no usable delay is available for ${en}.`,
		`«\u00a0Retard inconnu\u00a0» signifie qu’aucun retard exploitable n’est disponible pour ${fr}.`,
	);
}

/** The agency publishes nothing live for one vehicle type (`type` is its name, in lower case). */
export function realTimeNotPublishedForType(
	agency: AgencyName | null,
	type: string,
	locale: Locale,
) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency?.name ?? 'The agency'} does not publish real-time data for this vehicle type (${type}). Its lines and stops are still shown from the schedule.`,
		`${who.start} ${who.agree('ne publie', 'ne publient')} pas de données temps réel pour ce type de véhicule (${type}). Les lignes et les arrêts restent consultables selon l’horaire.`,
	);
}

/** The feed check has no live feed of the agency's to read. */
export function noLiveFeedToCheck(agency: AgencyName | null, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency?.name ?? 'The agency'} publishes no live feed to check.`,
		`${who.start} ${who.agree('ne publie', 'ne publient')} aucun flux en direct à vérifier.`,
	);
}

/** The agency publishes no arrival predictions, so a stop has none to show. */
export function livePredictionsNotPublished(agency: AgencyName, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency.name} does not publish live arrival predictions.`,
		`${who.start} ${who.agree('ne publie', 'ne publient')} pas de prévisions de passage en direct.`,
	);
}

/** Every line at a stop is one the agency publishes a timetable for and nothing live. */
export function onlyTimetableForStopLines(agency: AgencyName, locale: Locale) {
	const who = frenchSubject(agency);
	return either(
		locale,
		`${agency.name} publishes only a timetable for the lines serving this stop.`,
		`${who.start} ${who.agree('ne publie', 'ne publient')} qu’un horaire pour les lignes qui desservent cet arrêt.`,
	);
}

/**
 * Said once under a live table when no row has a direction (and, with `nextStop`, no next stop
 * either), instead of "Unknown" on every row. The feed and the timetable both fill these, so the
 * sentence names no one.
 */
export function noHeadingNote(locale: Locale, nextStop = false) {
	return nextStop
		? either(
				locale,
				'No direction or next stop is available for these vehicles right now.',
				'La direction et le prochain arrêt de ces véhicules ne sont pas disponibles en ce moment.',
			)
		: either(
				locale,
				'No direction is available for these vehicles right now.',
				'La direction de ces véhicules n’est pas disponible en ce moment.',
			);
}

/**
 * Said where a live vehicle detail would be when the agency's feed left it out: a line missing
 * from the vehicle's own message, or a field the provider declaration says the feed never gives.
 */
export function notInFeed(agency: AgencyName | null, locale: Locale) {
	if (!agency) return either(locale, 'Not in the feed', 'Absent du flux');
	return either(
		locale,
		`Not in ${possessive(agency.name)} feed`,
		`Absent du flux ${frenchAgency(agency).of}`,
	);
}

/** A flagged reading's vehicle came with no line: said in place of "Line …" in a sentence. */
export function noLineInFeed(agency: AgencyName | null, locale: Locale) {
	if (!agency) return either(locale, 'No line in the feed', 'Aucune ligne dans le flux');
	return either(
		locale,
		`No line in ${possessive(agency.name)} feed`,
		`Aucune ligne dans le flux ${frenchAgency(agency).of}`,
	);
}

/** A live vehicle detail that can be missing for reasons the live data does not show. */
export type LiveVehicleDetail =
	| 'next-stop'
	| 'stop-not-in-timetable'
	| 'room-on-board'
	| 'report-time';

/** The declared vehicle field behind each detail, when the provider can declare it unpublished. */
const declaredField: Partial<Record<LiveVehicleDetail, string>> = {
	'next-stop': 'stop',
	'room-on-board': 'occupancy',
};

/**
 * Said where a live vehicle detail would be. It names the agency's feed only when the provider
 * declaration says the feed leaves that field out; otherwise it says what is missing and blames no
 * one, since Transit's own matching or checks can leave the same gap.
 */
export function missingVehicleDetail(
	detail: LiveVehicleDetail,
	locale: Locale,
	{
		agency = null,
		unpublished = [],
	}: { agency?: AgencyName | null; unpublished?: readonly string[] } = {},
) {
	const field = declaredField[detail];
	if (field && unpublished.includes(field)) return notInFeed(agency, locale);
	switch (detail) {
		case 'next-stop':
			return either(
				locale,
				'No next stop in the live data',
				'Aucun prochain arrêt dans les données en direct',
			);
		case 'stop-not-in-timetable':
			return either(locale, 'Stop not in the timetable', 'Arrêt absent de l’horaire');
		case 'room-on-board':
			return either(locale, 'No room-on-board reading', 'Aucun relevé des places à bord');
		case 'report-time':
			return either(locale, 'No report time available', 'Heure de signalement non disponible');
	}
}

/** The vehicle's own report says its agency has no room-on-board information for it. */
export function noOccupancyInformation(agency: AgencyName | null, locale: Locale) {
	if (!agency)
		return either(
			locale,
			'No information from the agency',
			'Aucune information de la société de transport',
		);
	return either(
		locale,
		`No information from ${agency.name}`,
		`Aucune information ${frenchAgency(agency).of}`,
	);
}

/**
 * Said where a vehicle's next stop would be when the provider declaration says the city's live
 * feed gives none: the gap is the agency's, not Transit's.
 */
export function noNextStopNote(agency: AgencyName, locale: Locale) {
	if (locale === 'fr') return `Le flux ${frenchAgency(agency).of} n’indique pas le prochain arrêt.`;
	return `${agency.name}’s feed does not give the next stop.`;
}

export function roomOnBoardUnavailable(agency: AgencyName, locale: Locale, published?: boolean) {
	const who = frenchSubject(agency);
	if (published === false)
		return locale === 'fr'
			? `${who.start} ${who.agree('ne publie', 'ne publient')} pas la place à bord.`
			: `${agency.name} does not publish room on board.`;
	if (published === true)
		return locale === 'fr'
			? `${PRODUCT_NAME} n’a pas relevé la place à bord des véhicules ${frenchAgency(agency).of} à ces dates.`
			: `${PRODUCT_NAME} did not record room on board for ${agency.name} on these dates.`;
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
	const who = frenchSubject(agency);
	const cause = {
		'source-unreadable': either(
			locale,
			`${agency?.name ?? 'The agency'} published a live file that could not be read.`,
			`${who.start} ${who.agree('a', 'ont')} publié des données en direct illisibles.`,
		),
		'source-unreachable': either(
			locale,
			`${agency ? possessive(agency.name) : 'The agency’s'} live feed is not answering.`,
			`Le flux en direct ${fr?.of ?? 'de la société de transport'} ne répond pas.`,
		),
		transit: either(
			locale,
			`${PRODUCT_NAME} could not refresh live data.`,
			`${PRODUCT_NAME} n’a pas pu actualiser les données en direct.`,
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
	const who = frenchSubject(agency);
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
				`${who.subject} ${who.agree('ne répond', 'ne répondent')} pas`,
			);
		case 'transit':
			return either(locale, 'refresh unavailable', 'actualisation indisponible');
		case 'unknown':
			return either(locale, 'late', 'en retard');
	}
}

/** Wall-clock hour and minute read verbatim from a server-written local-offset ISO timestamp. */
function isoLocalClock(iso: string): { hour: number; minute: number } | null {
	const match = /T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u.exec(iso);
	if (!match) return null;
	const hour = Number(match[1]);
	const minute = Number(match[2]);
	if (hour > 23 || minute > 59) return null;
	return { hour, minute };
}

function englishClockParts(hour: number, minute: number) {
	const period = hour < 12 ? 'a.m.' : 'p.m.';
	const hour12 = hour % 12 || 12;
	const text = minute === 0 ? String(hour12) : `${hour12}:${String(minute).padStart(2, '0')}`;
	return { text, period };
}

function frenchClock(hour: number, minute: number): string {
	const base = `${hour}\u00a0h`;
	return minute === 0 ? base : `${base}\u00a0${String(minute).padStart(2, '0')}`;
}

function pauseResumeClock(pause: CaptureFeedPause, locale: Locale): string | null {
	const end = isoLocalClock(pause.until);
	if (!end) return null;
	if (locale === 'fr') return frenchClock(end.hour, end.minute);
	const parts = englishClockParts(end.hour, end.minute);
	return `${parts.text} ${parts.period}`;
}

/** The network's place name from its labels, used to qualify local pause hours. */
export interface PausePlace {
	readonly city: string;
	readonly frenchCity?: string | null;
	readonly frenchOf?: string | null;
}

function pauseTimePlace(place: PausePlace | null | undefined, locale: Locale): string | null {
	if (!place) return null;
	if (locale === 'fr') {
		const declared = place.frenchOf?.trim();
		if (declared) return `heure ${declared}`;
		const name = (place.frenchCity ?? place.city).trim();
		if (!name) return null;
		return `heure ${elidedOf(name) ?? `de ${name}`}`;
	}
	const name = place.city.trim();
	return name ? `${name} time` : null;
}

/**
 * Plain notice for a planned nightly pause of a network's live feeds.
 * Reads local wall-clock hours from the server-written ISO timestamps without computing time zones.
 */
export function liveDataPaused(
	pause: CaptureFeedPause,
	locale: Locale,
	place?: PausePlace | null,
): string {
	const start = isoLocalClock(pause.from);
	const end = isoLocalClock(pause.until);
	if (!start || !end) {
		return either(
			locale,
			'Live data for this network is paused.',
			'Les données en direct de ce réseau sont en pause.',
		);
	}
	const where = pauseTimePlace(place, locale);
	if (locale === 'fr') {
		const fromText = frenchClock(start.hour, start.minute);
		const untilText = frenchClock(end.hour, end.minute);
		const qualified = where ? `, ${where}` : '';
		return `Les données en direct de ce réseau font une pause de ${fromText} à ${untilText}${qualified}. Elles reprennent à ${untilText}.`;
	}
	const fromParts = englishClockParts(start.hour, start.minute);
	const untilParts = englishClockParts(end.hour, end.minute);
	const range =
		fromParts.period === untilParts.period
			? `from ${fromParts.text} to ${untilParts.text} ${untilParts.period}`
			: `from ${fromParts.text} ${fromParts.period} to ${untilParts.text} ${untilParts.period}`;
	const firstSentence = where ? `${range} ${where}.` : range;
	return `Live data for this network pauses ${firstSentence} It resumes at ${untilParts.text} ${untilParts.period}`;
}

/** Short stamp label for a planned pause: "paused until 4 a.m. Metro Vancouver time" / "en pause jusqu’à 4 h, heure du Grand Vancouver". */
export function liveDataPausedShort(
	pause: CaptureFeedPause,
	locale: Locale,
	place?: PausePlace | null,
): string {
	const resume = pauseResumeClock(pause, locale);
	if (!resume) return either(locale, 'paused', 'en pause');
	const where = pauseTimePlace(place, locale);
	if (locale === 'fr') {
		return where ? `en pause jusqu’à ${resume}, ${where}` : `en pause jusqu’à ${resume}`;
	}
	return where ? `paused until ${resume} ${where}` : `paused until ${resume}`;
}

/** Sentence-case status label for Data health tables and Overview rows. */
export function liveDataPausedStatus(
	pause: CaptureFeedPause,
	locale: Locale,
	place?: PausePlace | null,
): string {
	const resume = pauseResumeClock(pause, locale);
	if (!resume) return either(locale, 'Paused', 'En pause');
	const where = pauseTimePlace(place, locale);
	if (locale === 'fr') {
		return where ? `En pause jusqu’à ${resume}, ${where}` : `En pause jusqu’à ${resume}`;
	}
	return where ? `Paused until ${resume} ${where}` : `Paused until ${resume}`;
}
