import { expect, it } from 'vitest';
import type { RankingsRecord } from '#lib/server/engine.ts';
import { ranking } from '#lib/features/home/overviewRecord.fixture.ts';
import { recordMessage } from '../record/recordText.ts';
import { rankingMeasures, rankingSelection, reporting } from './rankingSelection.ts';
import {
	classText,
	exclusionText,
	measureMeaning,
	rankedNoun,
	rankingCitation,
	rankingCountLines,
	rankingHeadline,
	rankingLead,
	rankingRange,
	rankingValue,
	rankingWay,
	serviceClassDefinition,
} from './rankingText.ts';
import { citationSource } from '#lib/site/presenter.ts';

const entry = { id: '24', classes: ['3:regular'], counts: {}, sample: 100 };
const row = {
	...entry,
	rank: 1,
	value: 0.48,
	range: { lower: 0.38, upper: 0.58, method: 'wilson_95' },
};
const answer: RankingsRecord = {
	...ranking,
	available_classes: ['3:regular'],
	ranked_count: 0,
	rows: [],
	excluded: [],
	range_notes: {},
	info: [{ minimum_sample: 30, text: { en: { definition: '' }, fr: { definition: '' } } }],
};

it('renders bounds in the engine’s units, including zero and negative bounds', () => {
	expect(rankingRange(row, 'on_time', 'en')).toBe('38.0% to 58.0%');
	expect(
		rankingRange(
			{ ...row, range: { lower: -32.5, upper: -27.5, method: 'histogram_half_bin' } },
			'median_delay',
			'fr',
		),
	).toBe('−0,5 min à −0,5 min');
	expect(
		rankingRange(
			{
				...row,
				range: { lower: null, upper: null, method: 'vehicle_reporting_uncertainty_unknown' },
			},
			reporting,
			'en',
		),
	).toBe('Unknown');
	expect(rankingValue(0, reporting, 'fr')).toBe('0,0');
});

it('only ranks vehicles on reporting gaps, including visits to old completion links', () => {
	expect(rankingMeasures.vehicle).toEqual([reporting]);
	const oldLink = new URLSearchParams({
		kind: 'vehicle',
		measure: 'vehicle_unfinished_trips_per_100_trips',
	});
	expect(rankingSelection('/repeat-offenders', oldLink).measure).toBe(reporting);
});

it('keeps a measured zero count and shows trips only when reported', () => {
	expect(
		rankingCountLines({ ...row, sample: 20.5, counts: { reporting_gaps: 0 } }, reporting, 'en'),
	).toEqual(['0 times in 20.5 hours']);
	expect(
		rankingCountLines({ ...row, sample: 21.47, counts: { reporting_gaps: 155 } }, reporting, 'fr'),
	).toEqual(['155 interruptions en 21,5 heures']);
	expect(rankingValue(721.9, reporting, 'en')).toBe('7.2');
	expect(rankingCountLines(row, 'on_time', 'fr')).toEqual(['100 passages enregistrés aux arrêts']);
	expect(rankingCountLines({ ...row, counts: { observed_trips: 1 } }, 'on_time', 'fr')).toEqual([
		'100 passages enregistrés aux arrêts',
		'1 trajet',
	]);
});

it.each([
	['on_time', 'is the lowest on-time share', 'est la plus faible part à l’heure'],
	['late', 'is the highest late share', 'est la plus forte part en retard'],
	['early', 'is the highest early departure share', 'est la plus forte part de départs en avance'],
	['median_delay', 'is the longest median delay', 'est le retard médian le plus long'],
	['excess_wait_time', 'is the longest excess wait', 'est l’attente excédentaire la plus longue'],
	[
		'cancelled_trips',
		'is the highest cancelled trip share',
		'est la plus forte part de trajets annulés',
	],
	[
		'missing_trips',
		'is the highest missing trip share',
		'est la plus forte part de trajets manquants',
	],
	[
		reporting,
		'times an hour is the highest rate of reporting interruptions',
		'fois par heure est le taux d’interruption des signalements le plus élevé',
	],
] as const)('leads with the appropriate wording for %s', (measure, en, fr) => {
	const ranked = { rows: Array.from({ length: 20 }, () => row), ranked_count: 20 };
	expect(rankingLead(ranked, row, measure, '20 lines with enough to judge', 'en')).toBe(
		`${en} among the 20 lines with enough to judge:`,
	);
	expect(
		rankingLead(ranked, row, measure, '20 lignes avec assez de données pour conclure', 'fr'),
	).toBe(`${fr} parmi les 20 lignes avec assez de données pour conclure\u00a0:`);
});

it('says ranked lowest, never top-ranked, when the engine order differs from the order of values', () => {
	const ranked = { rows: [row, { ...row, value: 0.44 }], ranked_count: 2 };
	expect(rankingLead(ranked, row, 'on_time', '2 lines with enough to judge', 'en')).toBe(
		'is the on-time share ranked lowest among the 2 lines with enough to judge:',
	);
});

it('names class choices plainly and defines the engine rule', () => {
	expect(classText('all', 'en')).toBe('All lines');
	expect(classText('3:frequent', 'fr', ['3:regular', '3:frequent'])).toBe('Lignes fréquentes');
	expect(classText('1:frequent', 'en', ['1:frequent', '3:frequent'])).toBe(
		'Frequent lines (metro)',
	);
	expect(serviceClassDefinition('3:frequent', 'en')).toContain('10 minutes or less');
});

it('names ferry and communal taxi classes instead of their raw route type', () => {
	const classes = ['3:regular', '4:regular', '1501:regular'];
	expect(classText('4:regular', 'en', classes)).toBe('Regular lines (ferry)');
	expect(classText('4:regular', 'fr', classes)).toBe('Lignes régulières (traversier)');
	expect(classText('1501:regular', 'en', classes)).toBe('Regular lines (communal taxi)');
	expect(classText('1501:regular', 'fr', classes)).toBe('Lignes régulières (taxi collectif)');
	expect(classText('1502:regular', 'en', ['1502:regular', '3:regular'])).toBe(
		'Regular lines (type 1502)',
	);
});

it.each([
	['too_few_to_judge', 'Too few to judge', 'Trop peu pour juger'],
	['no_live_data', 'No live data', 'Aucune donnée en direct'],
	['not_measured', 'Not measured', 'Non mesuré'],
	['unknown', 'Unknown', 'Inconnu'],
	['not_tracked', 'Not tracked', 'Non suivi'],
] as const)('renders %s without inventing a value or a sample', (reason, en, fr) => {
	const excluded = { ...entry, sample: null, reason, reason_text: { en, fr } };
	expect(exclusionText(excluded, 'on_time', 'en')).toBe(en);
	expect(recordMessage({ kind: 'answer', answer: { ...answer, excluded: [excluded] } }, 'fr')).toBe(
		fr,
	);
});

it('shows the observed sample for an entry below the minimum', () => {
	expect(
		exclusionText(
			{
				...entry,
				sample: 2.25,
				reason: 'too_few_to_judge',
				reason_text: { en: 'Too few to judge', fr: 'Trop peu pour juger' },
			},
			reporting,
			'fr',
		),
	).toBe('Trop peu pour juger · 2,3\u00a0h en service');
});

it('distinguishes no recorded days from an unknown result on recorded days', () => {
	expect(recordMessage({ kind: 'answer', answer }, 'en')).toBe('Unknown');
	expect(
		recordMessage(
			{
				kind: 'answer',
				answer: { ...answer, evidence: { ...answer.evidence, days_included: [] } },
			},
			'en',
		),
	).toBe('Not measured');
	expect(recordMessage({ kind: 'answer', answer: { ...answer, rows: [row] } }, 'en')).toBeNull();
});

it('names a low-coverage exclusion with its observed share, as the engine reports it', () => {
	// Line 872, STM, 18 to 24 Nov 2026: 516 of 1,560 scheduled stop events observed.
	const excluded = {
		...entry,
		id: '872',
		sample: 516,
		counts: { scheduled: 1560, classified: 516 },
		share_observed: 516 / 1560,
		low_coverage: true,
		reason: 'low_coverage' as const,
		reason_text: { en: 'Low coverage', fr: 'Faible couverture' },
	};
	expect(exclusionText(excluded, 'on_time', 'en')).toBe(
		'Low coverage: 33.1% of scheduled stop arrivals observed',
	);
	expect(exclusionText(excluded, 'on_time', 'fr').replace(/\s/g, ' ')).toBe(
		'Faible couverture : 33,1 % des passages prévus observés',
	);
	const trips = { ...excluded, share_observed: undefined, share_eligible: 0.72 };
	expect(exclusionText(trips, 'cancelled_trips', 'en')).toBe(
		'Low coverage: status known for 72.0% of scheduled trips',
	);
});

it('says the on-time window as every other screen does and names a chosen class', () => {
	const engine = 'Share of stops from 60 seconds early to 300 seconds late, including both limits.';
	expect(measureMeaning('on_time', engine, 'en')).toBe(
		'Between 1 minute early and 5 minutes late, counted at each scheduled stop of each trip.',
	);
	expect(measureMeaning('on_time', engine, 'fr')).toContain('1 minute');
	expect(rankedNoun('line', '3:regular', ['3:regular', '3:night'], 'en')).toBe('regular lines');
	expect(rankedNoun('line', '3:regular', ['3:regular'], 'fr')).toBe('lignes régulières');
	expect(rankedNoun('line', 'all', [], 'en')).toBeNull();
	expect(rankedNoun('line', '3:regular', ['3:regular'], 'en', 1)).toBe('regular line');
	expect(rankedNoun('line', '3:frequent', ['3:frequent'], 'fr', 1)).toBe('ligne fréquente');
	expect(rankedNoun('line', '3:night', ['3:night'], 'fr', 1)).toBe('ligne de nuit');
	expect(rankedNoun('stop', null, [], 'en')).toBeNull();
});

it('never says top-ranked in either language', () => {
	for (const measure of rankingMeasures.line)
		for (const locale of ['en', 'fr'] as const) {
			const text = rankingLead(
				{ rows: [row, { ...row, value: 0.1 }], ranked_count: 2 },
				row,
				measure,
				'x',
				locale,
			);
			expect(text).not.toMatch(/top-ranked|en tête/);
		}
});

const plainText = (text: string | null) => text?.replace(/[\u00a0\u202f]/gu, ' ') ?? null;

it('says which way each on-time row misses, from the counts the engine returns', () => {
	// OC Transpo line 659, 19 to 25 November 2026: 560 early, 170 on time, 48 late.
	const line659 = { counts: { classified: 778, early: 560, on_time: 170, late: 48 } };
	expect(rankingWay(line659, 'on_time', 'en')).toBe('early 72.0%, late 6.2%');
	expect(plainText(rankingWay(line659, 'on_time', 'fr'))).toBe('en avance 72,0 %, en retard 6,2 %');
	// A late or early ranking already names its way.
	expect(rankingWay(line659, 'late', 'en')).toBeNull();
	expect(rankingWay(line659, 'early', 'en')).toBeNull();
	expect(rankingWay({ counts: {} }, 'on_time', 'en')).toBeNull();
});

it('says how long a vehicle’s interruptions last beside their count', () => {
	// STM vehicle 44019: 83 interruptions, 1.45 silent hours, 17.5 hours in service.
	const vehicle = {
		...row,
		sample: 17.527747080555557,
		counts: { reporting_gaps: 83, silent_hours: 1.450030923611111 },
	};
	expect(rankingCountLines(vehicle, reporting, 'en').map(plainText)).toEqual([
		'83 times in 17.5 hours',
		'lasting 63 s on average',
	]);
	expect(rankingCountLines(vehicle, reporting, 'fr').map(plainText)).toEqual([
		'83 interruptions en 17,5 heures',
		'd’une durée moyenne de 63 s',
	]);
});

it('cites a ranking with the agency’s name, its source and licence, and the access date', () => {
	const ranked: RankingsRecord = {
		...answer,
		class: 'all',
		evidence: {
			...answer.evidence,
			start_date: '2026-11-19',
			end_date: '2026-11-25',
			// A weekend filter over a measured week, with one weekend day left out.
			days_measured: Array.from({ length: 7 }, (_, day) => `2026-11-${19 + day}`),
			days_included: ['2026-11-21'],
			days_excluded_low_coverage: ['2026-11-22'],
		},
	};
	const licence = {
		download_licence: {
			name: {
				en: 'Open Government Licence, City of Ottawa, v2.0',
				fr: 'Licence du gouvernement ouvert, Ville d’Ottawa, version 2.0',
			},
			source: { fr: 'd’OC Transpo' },
		},
	};
	const href =
		'https://t.test/rankings?provider=octranspo&frameMode=record&recordFrom=2026-11-19&recordTo=2026-11-25#ranking';
	const text = rankingCitation(
		'Lines',
		'On-time share',
		'OC Transpo',
		ranked,
		'en',
		href,
		undefined,
		citationSource('OC Transpo', licence, 'en'),
		'2026-11-27',
	);
	expect(text).toMatch(
		/^transitstats\.ca · Lines · On-time share · OC Transpo. 19 to 25 Nov 2026. All service classes. Counted: 1 day. Source:/u,
	);
	expect(text).toContain(
		'Source: OC Transpo open data, Open Government Licence, City of Ottawa, v2.0, computed by transitstats.ca. Accessed 27 Nov 2026. ' +
			href,
	);
	expect(text).not.toContain('octranspo.');
	expect(text).not.toMatch(/Method v|Méthode v|cleaning v|nettoyage v|capture-live-v/u);
	expect(text).not.toMatch(/ {2}|\.\./u);
	const french = plainText(
		rankingCitation(
			'Lignes',
			'Part à l’heure',
			'OC Transpo',
			ranked,
			'fr',
			href,
			undefined,
			citationSource('OC Transpo', licence, 'fr'),
			'2026-11-27',
		),
	);
	expect(french).not.toMatch(/Method v|Méthode v|cleaning v|nettoyage v|capture-live-v/u);
	expect(french).toContain(
		'Toutes les classes de service. Ce qui est compté : 1 jour. Source : données ouvertes d’OC Transpo, Licence du gouvernement ouvert, Ville d’Ottawa, version 2.0, calculs de transitstats.ca. Consulté le 27 nov. 2026.',
	);
});

it.each([
	[
		'en',
		'line',
		'line 659 Longfields-Davidson Heights / Leikin',
		{ classified: 778, early: 560, late: 48 },
		'116 lines with enough to judge',
		'is the lowest on-time share among the 116 lines with enough to judge: line 659 Longfields-Davidson Heights / Leikin (early 72.0%, late 6.2%).',
	],
	[
		'fr',
		'line',
		'ligne 659 Longfields-Davidson Heights / Leikin',
		{ classified: 778, early: 560, late: 48 },
		'116 lignes avec assez de données pour conclure',
		'est la plus faible part à l’heure parmi les 116 lignes avec assez de données pour conclure : ligne 659 Longfields-Davidson Heights / Leikin (en avance 72,0 %, en retard 6,2 %).',
	],
	[
		'en',
		'stop',
		'Saint-Hubert / Viger',
		{ classified: 1000, early: 757, late: 27 },
		'50 stops with enough to judge',
		'is the lowest on-time share among the 50 stops with enough to judge: Saint-Hubert / Viger (early 75.7%, late 2.7%).',
	],
	[
		'fr',
		'stop',
		'Saint-Hubert / Viger',
		{ classified: 1000, early: 757, late: 27 },
		'50 arrêts avec assez de données pour conclure',
		'est la plus faible part à l’heure parmi les 50 arrêts avec assez de données pour conclure : Saint-Hubert / Viger (en avance 75,7 %, en retard 2,7 %).',
	],
] as const)(
	'keeps a space before the miss direction in the %s %s headline',
	(locale, _kind, leader, counts, countText, sentence) => {
		const first = { ...row, value: 0.219, counts };
		const lead = rankingLead(
			{ rows: [first, { ...row, value: 0.5 }], ranked_count: 2 },
			first,
			'on_time',
			countText,
			locale,
		);
		const headline = rankingHeadline(lead, leader, rankingWay(first, 'on_time', locale));
		expect(plainText(headline)).toBe(sentence);
		expect(rankingHeadline(lead, leader, null)).toBe(`${lead} ${leader}.`);
	},
);

it('reads vehicle reporting per hour everywhere and never shows a non-zero fleet as 0.0', async () => {
	const { exclusionLabel, rankingReference } = await import('./rankingText.ts');
	// 2 gaps per 100 hours is 0.02 an hour: under 0.1, not none.
	expect(rankingValue(2, reporting, 'en')).toBe('< 0.1');
	expect(rankingValue(2, reporting, 'fr')).toBe('< 0,1');
	expect(rankingValue(0, reporting, 'en')).toBe('0.0');
	expect(rankingValue(100, reporting, 'en')).toBe('1.0');
	const engine =
		'Rate of reporting gaps per 100 observed vehicle-hours in service. A gap counts when it exceeds 5 minutes and three times the feed’s median reporting interval that day, between successive reports on the same trip.';
	expect(measureMeaning(reporting, engine, 'en')).toBe(
		'Average number of reporting interruptions per observed vehicle-hour in service. A gap counts when it exceeds 5 minutes and three times the feed’s median reporting interval that day, between successive reports on the same trip.',
	);
	expect(measureMeaning(reporting, engine, 'en')).not.toMatch(/100/u);
	const fleet = rankingReference(
		{
			kind: 'answer',
			answer: {
				form: 'measure',
				measure: reporting,
				state: 'measured',
				state_text: { en: 'Measured', fr: 'Mesuré' },
				value: { [reporting]: 2 },
				coverage_note: null,
				evidence: { ...answer.evidence, method_version: answer.evidence.method_version },
			},
		} as never,
		{ ...answer, kind: 'vehicle' },
		reporting,
		'en',
	);
	expect(fleet?.label).toBe('Fleet (< 0.1 times an hour)');
	// The two coverage reasons read apart.
	const left = {
		...entry,
		reason_text: { en: 'Insufficient coverage', fr: 'Couverture insuffisante' },
	};
	expect(exclusionLabel({ ...left, reason: 'low_coverage' }, 'en')).toBe(
		'Measured, but too little observed to rank',
	);
	expect(
		exclusionLabel(
			{ ...left, reason: 'not_measured', coverage_reason: 'insufficient_coverage' },
			'fr',
		),
	).toBe('Trop peu observé pour être mesuré');
	expect(exclusionLabel({ ...left, reason: 'no_live_data' }, 'en')).toBe('Insufficient coverage');
});
