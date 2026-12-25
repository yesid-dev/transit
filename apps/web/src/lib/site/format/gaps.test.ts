import { describe, expect, it } from 'vitest';
import { formatBlockTrackingBanner, formatBlocksReason } from '#lib/features/blocks/blocks.ts';
import { formatFleetSupplyReason } from '#lib/features/fleetSupply/fleetSupply.ts';
import { formatDayReceiptStatus } from '#lib/features/scheduleDiff/scheduleDiff.ts';
import type { AgencyName } from './agency.ts';
import { noLiveStopNotices, noPublishedNotices, noticeCountEvidence } from './alerts.ts';
import {
	alertsNotPublished,
	blocksNotPublished,
	delayUnknownNote,
	feedCodeNote,
	feedCodesNote,
	liveDataLate,
	liveDataLateShort,
	liveFeedNotPublishedForLine,
	liveFeedNotPublishedForLines,
	livePredictionsNotPublished,
	noHeadingNote,
	noLiveFeedToCheck,
	notPublishedByAgency,
	noticeEffectNotListed,
	onlyTimetableForStopLines,
	realTimeNotPublishedForType,
	roomOnBoardUnavailable,
	vehiclePositionsFeedNotPublished,
	vehiclePositionsNotPublished,
	vehiclePositionsNotPublishedForLine,
	vehiclesNotTracked,
	wheelchairBoardingNotDeclared,
} from './gaps.ts';

// A Record screen with a missing value says whose gap it is: the agency by name, or Transit.
const agency = { name: 'Example Transit', frenchOf: 'de la Société Exemple' };
// Words for how Transit stores its days, which no screen says.
const jargon = /GTFS|block_id|clean|receipt|built|archived|propres?|le reçu|construi|brute/iu;
const dayReasons = [
	'no_manifest',
	'invalid_manifest',
	'file_missing',
	'size_mismatch',
	'no_raw_captures',
	'no_schedule_edition',
	'schedule_archive_unreadable',
];

describe('a service date Transit cannot show', () => {
	it.each(dayReasons)('%s is Transit’s gap on Fleet supply and Blocks', (reason) => {
		for (const locale of ['en', 'fr'] as const) {
			const fleet = formatFleetSupplyReason(reason, locale, agency);
			expect(fleet).toMatch(/transitstats\.ca/u);
			expect(fleet).not.toMatch(jargon);
			expect(formatBlocksReason(reason, locale, agency)).toBe(fleet);
		}
	});

	it.each(dayReasons)('%s is Transit’s gap on Schedule changes', (reason) => {
		for (const locale of ['en', 'fr'] as const) {
			const status = formatDayReceiptStatus(
				{
					service_date: '2026-10-29',
					day_type: 'weekday',
					cleaning_version: '12',
					schedule_sha256: null,
					status: 'missing',
					reason,
				},
				locale,
			);
			expect(status).toMatch(/transitstats\.ca/u);
			expect(status).not.toMatch(jargon);
		}
	});

	it('says Transit has no blocks for the date, apart from an agency that publishes none', () => {
		expect(formatBlocksReason('requires_v13', 'en', agency)).toBe(
			'transitstats.ca has no blocks for this service date. Look up a vehicle shift by vehicle number or line instead.',
		);
		expect(formatBlockTrackingBanner('not_tracked', 'fr', agency)).toBe(
			'transitstats.ca n’a aucun bloc de service pour cette date de service. Les quarts des véhicules sont affichés à la place.',
		);
	});

	it('keeps vehicle positions Transit did not receive as Transit’s gap', () => {
		expect(formatFleetSupplyReason('capture_gap', 'en', agency)).toBe(
			'transitstats.ca did not receive vehicle positions for enough of this service date to measure it.',
		);
	});
});

// Rows and notices that lack a value do not say whose gap it is.
it.each(['en', 'fr'] as const)(
	'never says an agency does not publish what rows alone are missing (%s)',
	(locale) => {
		for (const sentence of [
			feedCodesNote(agency, locale),
			feedCodesNote(null, locale),
			feedCodeNote(agency, locale),
			feedCodeNote(null, locale),
			delayUnknownNote('stop', locale),
			noHeadingNote(locale),
			noHeadingNote(locale, true),
			noticeEffectNotListed(locale),
		])
			expect(sentence).not.toMatch(/publish|publie|publié/iu);
	},
);

it.each([
	['en', '“Delay unknown” means no usable delay is available for '],
	[
		'fr',
		'«\u00a0Retard inconnu\u00a0» signifie qu’aucun retard exploitable n’est disponible pour ',
	],
] as const)('words every "delay unknown" note one way (%s)', (locale, lead) => {
	for (const subject of ['stop', 'vehicle', 'report'] as const)
		expect(delayUnknownNote(subject, locale).startsWith(lead)).toBe(true);
});

// A declared "des …" form is a plural subject: its verbs and possessives agree with it.
describe('the French agreement with the agency', () => {
	const one = { name: 'Exemple', frenchOf: 'de la Société Exemple' };
	const many = { name: 'Exemple', frenchOf: 'des Transports Exemple' };
	const sentences: [string, (agency: AgencyName) => string, string, string][] = [
		[
			'alerts',
			(agency) => alertsNotPublished(agency, 'fr', true),
			'La Société Exemple ne publie pas ses avis de service en données ouvertes. Ils sont affichés sur son site Web.',
			'Les Transports Exemple ne publient pas leurs avis de service en données ouvertes. Ils sont affichés sur leur site Web.',
		],
		[
			'one line',
			(agency) => liveFeedNotPublishedForLine(agency, 'fr'),
			'La Société Exemple ne publie pas de flux en temps réel pour cette ligne. Son horaire est présenté ci-dessous.',
			'Les Transports Exemple ne publient pas de flux en temps réel pour cette ligne. Leur horaire est présenté ci-dessous.',
		],
		[
			'lines',
			(agency) => liveFeedNotPublishedForLines(agency, 'fr'),
			'La Société Exemple ne publie aucun flux',
			'Les Transports Exemple ne publient aucun flux',
		],
		[
			'positions of a line',
			(agency) => vehiclePositionsNotPublishedForLine(agency, 'fr'),
			'La Société Exemple ne publie aucune position',
			'Les Transports Exemple ne publient aucune position',
		],
		[
			'wheelchair boarding',
			(agency) => wheelchairBoardingNotDeclared(agency, 'fr'),
			'La Société Exemple ne déclare pas',
			'Les Transports Exemple ne déclarent pas',
		],
		[
			'blocks',
			(agency) => blocksNotPublished(agency, 'fr', 'shifts'),
			'La Société Exemple n’a pas regroupé ses trajets en blocs de service dans son horaire',
			'Les Transports Exemple n’ont pas regroupé leurs trajets en blocs de service dans leur horaire',
		],
		[
			'vehicle positions',
			(agency) => vehiclePositionsNotPublished(agency, 'fr'),
			'La Société Exemple ne publie pas les positions de ses véhicules.',
			'Les Transports Exemple ne publient pas les positions de leurs véhicules.',
		],
		[
			'vehicle positions feed on selected dates',
			(agency) => vehiclePositionsFeedNotPublished(agency, 'fr'),
			'La Société Exemple ne publie pas de flux de positions de véhicules pour ces dates.',
			'Les Transports Exemple ne publient pas de flux de positions de véhicules pour ces dates.',
		],
		[
			'data-health legend not published',
			(agency) => notPublishedByAgency(agency, 'fr'),
			'Non publié\u00a0: la Société Exemple ne le publie pas',
			'Non publié\u00a0: les Transports Exemple ne le publient pas',
		],
		[
			'untracked vehicles without positions',
			(agency) => vehiclesNotTracked(agency, 'fr', false),
			'La Société Exemple ne publie pas les positions de ses véhicules',
			'Les Transports Exemple ne publient pas les positions de leurs véhicules',
		],
		[
			'vehicle type',
			(agency) => realTimeNotPublishedForType(agency, 'métro', 'fr'),
			'La Société Exemple ne publie pas de données',
			'Les Transports Exemple ne publient pas de données',
		],
		[
			'feed check',
			(agency) => noLiveFeedToCheck(agency, 'fr'),
			'La Société Exemple ne publie aucun flux',
			'Les Transports Exemple ne publient aucun flux',
		],
		[
			'predictions',
			(agency) => livePredictionsNotPublished(agency, 'fr'),
			'La Société Exemple ne publie pas de prévisions',
			'Les Transports Exemple ne publient pas de prévisions',
		],
		[
			'timetable only',
			(agency) => onlyTimetableForStopLines(agency, 'fr'),
			'La Société Exemple ne publie qu’un horaire',
			'Les Transports Exemple ne publient qu’un horaire',
		],
		[
			'feed codes',
			(agency) => feedCodesNote(agency, 'fr'),
			'le flux en direct de la Société Exemple',
			'le flux en direct des Transports Exemple',
		],
		[
			'room on board',
			(agency) => roomOnBoardUnavailable(agency, 'fr', false),
			'La Société Exemple ne publie pas la place',
			'Les Transports Exemple ne publient pas la place',
		],
		[
			'unreadable live file',
			(agency) => liveDataLate('source-unreadable', agency, 'fr', { age: null }),
			'La Société Exemple a publié',
			'Les Transports Exemple ont publié',
		],
		[
			'short live stamp',
			(agency) => liveDataLateShort('source-unreachable', agency, 'fr'),
			'la Société Exemple ne répond pas',
			'les Transports Exemple ne répondent pas',
		],
		[
			'a notice published again',
			(agency) => noticeCountEvidence(1, 3, agency, 'fr'),
			'La Société Exemple l’a publié 3 fois, en comptant chaque copie et chaque version.',
			'Les Transports Exemple l’ont publié 3 fois, en comptant chaque copie et chaque version.',
		],
		[
			'notices published again',
			(agency) => noticeCountEvidence(2, 3, agency, 'fr'),
			'La Société Exemple les a publiés 3 fois, en comptant chaque copie et chaque version.',
			'Les Transports Exemple les ont publiés 3 fois, en comptant chaque copie et chaque version.',
		],
		[
			'no live stop notice',
			(agency) => noLiveStopNotices(agency, 'fr'),
			'La Société Exemple n’a aucun avis',
			'Les Transports Exemple n’ont aucun avis',
		],
		[
			'no published notice',
			(agency) => noPublishedNotices(agency, 'line', 'fr'),
			'La Société Exemple n’a publié aucun avis',
			'Les Transports Exemple n’ont publié aucun avis',
		],
	];

	it.each(sentences)('agrees in the sentence about %s', (_, say, singular, plural) => {
		expect(say(one)).toContain(singular);
		expect(say(many)).toContain(plural);
	});
});

describe('a value the agency does not publish', () => {
	it.each([
		['no_vehicle_positions_feed', 'en', 'Example Transit does not publish vehicle positions.'],
		[
			'no_vehicle_positions_feed',
			'fr',
			'La Société Exemple ne publie pas les positions de ses véhicules.',
		],
		[
			'unstable_vehicle_ids',
			'en',
			'Example Transit’s feed did not give stable vehicle numbers on this service date.',
		],
		[
			'unstable_vehicle_ids',
			'fr',
			'Le flux de la Société Exemple n’a pas fourni de numéros de véhicule stables à cette date de service.',
		],
	] as const)('names the agency for %s (%s)', (reason, locale, sentence) => {
		expect(formatFleetSupplyReason(reason, locale, agency)).toBe(sentence);
	});

	it('words the data-health vehicle positions feed gap and legend in EN and FR', () => {
		expect(vehiclePositionsFeedNotPublished(agency, 'en')).toBe(
			'Example Transit does not publish a vehicle positions feed for these dates.',
		);
		expect(vehiclePositionsFeedNotPublished(null, 'en')).toBe(
			'The agency does not publish a vehicle positions feed for these dates.',
		);
		expect(vehiclePositionsFeedNotPublished(null, 'fr')).toBe(
			'La société de transport ne publie pas de flux de positions de véhicules pour ces dates.',
		);
		expect(notPublishedByAgency(agency, 'en')).toBe(
			'Not published: Example Transit does not publish it',
		);
		expect(notPublishedByAgency(null, 'en')).toBe('Not published: the agency does not publish it');
		expect(notPublishedByAgency(null, 'fr')).toBe(
			'Non publié\u00a0: la société de transport ne le publie pas',
		);
		for (const empty of [{ name: '' }, { name: '   ' }]) {
			expect(vehiclePositionsFeedNotPublished(empty, 'en')).toBe(
				'The agency does not publish a vehicle positions feed for these dates.',
			);
			expect(vehiclePositionsFeedNotPublished(empty, 'fr')).toBe(
				'La société de transport ne publie pas de flux de positions de véhicules pour ces dates.',
			);
			expect(notPublishedByAgency(empty, 'en')).toBe(
				'Not published: the agency does not publish it',
			);
			expect(notPublishedByAgency(empty, 'fr')).toBe(
				'Non publié\u00a0: la société de transport ne le publie pas',
			);
		}
	});
});
