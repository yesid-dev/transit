import { expect, it } from 'vitest';
import { presentRecordLead } from '#lib/features/record/recordText.ts';
import { presentStopLead } from '#lib/features/stops/stopRecordText.ts';
import type { RecordMeasure } from '#lib/server/engine.ts';
import { stampText } from '#lib/live/stamp.ts';
import {
	citationSource,
	citationSourceText,
	missDirection,
	pageCitation,
	presentHourCell,
	recordStamp,
	reportingGapLength,
	reportingGapsReading,
	unconfirmedTripsRange,
} from './presenter.ts';

const leadAnswer = {
	form: 'measure',
	state: 'measured',
	coverage_note: null,
	state_text: { en: 'Measured', fr: 'Mesuré' },
	value: { on_time: 0.75 },
	evidence: {
		start_date: '2026-11-01',
		end_date: '2026-11-03',
		days_included: ['2026-11-01', '2026-11-03'],
		days_measured: ['2026-11-01', '2026-11-03'],
		days_not_measured: ['2026-11-02'],
		method_version: 'punctuality-v2',
		cleaning_versions: [6],
		query_ms: 1,
		counts: { classified: 80, on_time: 60, scheduled: 200 },
		share_observed: 0.4,
		low_coverage: true,
	},
} satisfies RecordMeasure;

it('keeps a measured low-coverage share, dated stamp, counted days and older-answer notice', () => {
	const lead = presentRecordLead(
		{ kind: 'answer', answer: leadAnswer, lastGood: true },
		'on_time',
		{ sentence: 'Arrivaient à l’heure.', sample: ['80 passages aux arrêts'] },
		'fr',
	);
	expect(lead).toMatchObject({
		value: '75,0\u00a0%',
		sentence: 'Arrivaient à l’heure.',
		countedDays: '2 des 3 jours',
		time: { kind: 'record', label: recordStamp({ from: '2026-11-01', to: '2026-11-03' }, 'fr') },
		evidence: {
			lastGood: true,
			sample: '80 passages aux arrêts, 2 des 3 jours',
			coverage: '40,0\u00a0% des 200 passages prévus observés · Faible couverture',
		},
	});
	const compact = presentRecordLead(
		{ kind: 'answer', answer: leadAnswer },
		'on_time',
		{ sentence: 'Arrivaient à l’heure.', countsInFooter: true, coverageInAbout: true },
		'fr',
	);
	expect(compact).toMatchObject({
		value: '75,0\u00a0%',
		countedDays: '2 des 3 jours',
		evidence: undefined,
	});
});

it('keeps an insufficient-coverage answer distinct from an unavailable answer and a measured one', () => {
	const answer = {
		...leadAnswer,
		state: 'not_measured' as const,
		state_text: { en: 'Not measured', fr: 'Non mesuré' },
		evidence: { ...leadAnswer.evidence, coverage_reason: 'insufficient_coverage' as const },
	};
	const scope = { sentence: 'Were on time.', countsInFooter: true };
	const lead = presentRecordLead({ kind: 'answer', answer }, 'on_time', scope, 'en');
	expect(lead).toMatchObject({
		value: null,
		state: 'not_measured',
		countedDays: '2 of the 3 days',
	});
	expect(lead.sentence).toBe(
		'Not measured: too little observed · 40.0% of 200 scheduled stops observed',
	);
	expect(lead.evidence).toBeUndefined();
	const stop = presentStopLead(answer, undefined, scope.sentence, 'en');
	expect(stop.sentence).toBe(
		'80 of 200 scheduled stop arrivals were observed here on these dates.',
	);
	expect(stop.evidence?.sample).toContain('2 of the 3 days');
	expect(presentRecordLead({ kind: 'timeout' }, 'on_time', scope, 'en')).toMatchObject({
		value: null,
		state: undefined,
		time: undefined,
		sentence: 'The record is temporarily unavailable.',
	});
});

it('omits a days-only counted line and falls back to unknown when a measured share is absent', () => {
	const withoutCounts = {
		...leadAnswer,
		evidence: { ...leadAnswer.evidence, low_coverage: false },
	};
	expect(
		presentRecordLead(
			{ kind: 'answer', answer: withoutCounts },
			'on_time',
			{ sentence: 'Were on time.', sample: [null, null] },
			'en',
		),
	).toMatchObject({
		value: '75.0%',
		countedDays: '2 of the 3 days',
		evidence: undefined,
	});
	expect(
		presentRecordLead(
			{ kind: 'answer', answer: withoutCounts, lastGood: true },
			'on_time',
			{ sentence: 'Were on time.', sample: [null] },
			'en',
		).evidence,
	).toEqual({ sample: '', coverage: '', lastGood: true });

	const nullValue = {
		...withoutCounts,
		value: { on_time: null },
	};
	expect(
		presentRecordLead(
			{ kind: 'answer', answer: nullValue },
			'on_time',
			{ sentence: 'On time.' },
			'en',
		),
	).toMatchObject({
		value: null,
		state: 'unknown',
		sentence: 'Unknown',
	});

	const zeroClassified = {
		...withoutCounts,
		evidence: { ...withoutCounts.evidence, counts: { classified: 0, on_time: 0 } },
	};
	expect(
		presentRecordLead(
			{ kind: 'answer', answer: zeroClassified },
			'on_time',
			{ sentence: 'À l’heure.' },
			'fr',
		),
	).toMatchObject({
		value: null,
		state: 'unknown',
		sentence: 'Inconnu',
	});
});

it.each([
	[0, 'en', { text: '0', share: '0%', level: 0 }],
	[0.004, 'en', { text: '<1', share: '0.4%', level: 0 }],
	[0.004, 'fr', { text: '<1', share: '0,4\u00a0%', level: 0 }],
	[0.096, 'en', { text: '9', share: '9.6%', level: 0 }],
	[0.096, 'fr', { text: '9', share: '9,6\u00a0%', level: 0 }],
	[0.0999, 'en', { text: '9', share: '<10%', level: 0 }],
	[0.1, 'en', { text: '10', share: '10.0%', level: 1 }],
	[0.149, 'en', { text: '14', share: '14.9%', level: 1 }],
	[0.25, 'fr', { text: '25', share: '25,0\u00a0%', level: 4 }],
	[0.996, 'en', { text: '>99', share: '99.6%', level: 4 }],
	[0.996, 'fr', { text: '>99', share: '99,6\u00a0%', level: 4 }],
	[1, 'en', { text: '100', share: '100%', level: 4 }],
] as const)(
	'keeps hour-grid readings as whole percentages on their side of the threshold at %s in %s',
	(value, locale, expected) => {
		expect(presentHourCell(value, locale)).toEqual(expected);
	},
);

it('routes archive freshness stamp dates through the same presenter', () => {
	const stamp = {
		form: 'record',
		scope: 'window',
		dataThrough: '2026-11-03',
		publishedOn: null,
		nextUpdateUtc: null,
		warning: false,
	} as const;
	expect(stampText(stamp, 'en', undefined)).toBe(recordStamp(stamp, 'en'));
	expect(stampText({ ...stamp, dataThrough: null }, 'fr', undefined)).toBe('');
});

// Figures from the published STM and OC Transpo answers of 19 to 25 November 2026, as recomputed
// by the truth pass from the public day files.
const plain = (text: string | null) => text?.replace(/[\u00a0\u202f]/gu, ' ') ?? null;

it.each([
	// OC Transpo line 659: 560 early, 170 on time, 48 late of 778.
	[
		{ classified: 778, early: 560, on_time: 170, late: 48 },
		'early 72.0%, late 6.2%',
		'en avance 72,0 %, en retard 6,2 %',
	],
	// STM stop 52997: 84 early, 24 on time, 3 late of 111.
	[
		{ classified: 111, early: 84, on_time: 24, late: 3 },
		'early 75.7%, late 2.7%',
		'en avance 75,7 %, en retard 2,7 %',
	],
] as const)('says which way %o misses its on-time window', (counts, en, fr) => {
	expect(missDirection(counts, 'en')).toBe(en);
	expect(plain(missDirection(counts, 'fr'))).toBe(fr);
	// The French percent keeps its non-breaking space.
	expect(missDirection(counts, 'fr')).toMatch(/72,0\u00a0%|75,7\u00a0%/u);
});

it('says nothing about the way when a count is missing or nothing was observed', () => {
	expect(missDirection({ classified: 100, on_time: 48 }, 'en')).toBeNull();
	expect(missDirection({ classified: 0, early: 0, late: 0 }, 'en')).toBeNull();
	expect(missDirection(undefined, 'fr')).toBeNull();
});

it('gives both ends of the trips that ran when some trips could not be confirmed', () => {
	// STM: 105,782 ran of 106,631 with a known status; 5,343 never settled.
	expect(unconfirmedTripsRange(105_782, 106_631, 5343, 'en')).toBe(
		'5,343 more trips could not be confirmed, run or not: between 94.5% and 99.2% ran.',
	);
	expect(plain(unconfirmedTripsRange(105_782, 106_631, 5343, 'fr'))).toBe(
		'5 343 autres trajets n’ont pas pu être confirmés, effectués ou non : entre 94,5 % et 99,2 % des trajets ont été effectués.',
	);
	expect(unconfirmedTripsRange(9, 10, 1, 'en')).toBe(
		'1 more trip could not be confirmed, run or not: between 81.8% and 90.9% ran.',
	);
	expect(plain(unconfirmedTripsRange(9, 10, 1, 'fr'))).toBe(
		'1 autre trajet n’a pas pu être confirmé, effectué ou non : entre 81,8 % et 90,9 % des trajets ont été effectués.',
	);
	expect(unconfirmedTripsRange(9, 10, 0, 'en')).toBeNull();
});

it('says how long an interruption of reporting lasts on average', () => {
	// STM: 108,326 interruptions in 2,227.38 silent hours, about 74 s each.
	expect(plain(reportingGapLength(108_326, 2227.3847740891665, 'en'))).toBe(
		'lasting 74 s on average',
	);
	expect(plain(reportingGapLength(108_326, 2227.3847740891665, 'fr'))).toBe(
		'd’une durée moyenne de 74 s',
	);
	// One STM vehicle: 83 interruptions in 1.45 silent hours.
	expect(plain(reportingGapsReading(473.53490222412114, 83, 'en', 1.450030923611111))).toBe(
		'times it stopped reporting, about 4.7 an hour, lasting 63 s on average',
	);
	expect(plain(reportingGapsReading(473.53490222412114, 83, 'fr', 1.450030923611111))).toBe(
		'interruptions des signalements, environ 4,7 par heure, d’une durée moyenne de 63 s',
	);
	// Long silences read in minutes.
	expect(plain(reportingGapLength(2, 0.25, 'en'))).toBe('lasting 7.5 min on average');
	expect(plain(reportingGapLength(1, 0.01, 'en'))).toBe('lasting 36 s');
	expect(reportingGapLength(0, 0, 'en')).toBeNull();
	expect(reportingGapsReading(473.5, 83, 'en')).toBe(
		'times it stopped reporting, about 4.7 an hour',
	);
	expect(plain(reportingGapsReading(1.6764, 1, 'en', 0.20002))).toBe(
		'time it stopped reporting, lasting 12 min',
	);
	expect(plain(reportingGapsReading(1.6764, 1, 'fr', 0.20002))).toBe(
		'interruption des signalements, d’une durée de 12 min',
	);
});

const stm = {
	download_licence: {
		name: {
			en: 'Creative Commons Attribution 4.0 (CC BY 4.0)',
			fr: 'Creative Commons Attribution 4.0 (CC BY 4.0)',
		},
		source: { fr: 'de la STM' },
	},
};
const ottawa = {
	download_licence: {
		name: {
			en: 'Open Government Licence, City of Ottawa, v2.0',
			fr: 'Licence du gouvernement ouvert, Ville d’Ottawa, version 2.0',
		},
		source: { fr: 'd’OC Transpo' },
	},
};

it.each([
	[
		'en',
		stm,
		'STM',
		'transitstats.ca · Montréal. 19 to 25 Nov 2026. Source: STM open data, Creative Commons Attribution 4.0 (CC BY 4.0), computed by transitstats.ca. Accessed 27 Nov 2026. https://t.test/?provider=stm&frameMode=record&recordFrom=2026-11-19&recordTo=2026-11-25',
	],
	[
		'fr',
		stm,
		'STM',
		'transitstats.ca · Montréal. Du 19 au 25 nov. 2026. Source : données ouvertes de la STM, Creative Commons Attribution 4.0 (CC BY 4.0), calculs de transitstats.ca. Consulté le 27 nov. 2026. https://t.test/?provider=stm&frameMode=record&recordFrom=2026-11-19&recordTo=2026-11-25',
	],
	[
		'fr',
		ottawa,
		'OC Transpo',
		'transitstats.ca · Montréal. Du 19 au 25 nov. 2026. Source : données ouvertes d’OC Transpo, Licence du gouvernement ouvert, Ville d’Ottawa, version 2.0, calculs de transitstats.ca. Consulté le 27 nov. 2026. https://t.test/?provider=stm&frameMode=record&recordFrom=2026-11-19&recordTo=2026-11-25',
	],
] as const)(
	'cites the figures with their source, licence, access date and pinned address in %s',
	(locale, provider, operator, text) => {
		const period = { from: '2026-11-19', to: '2026-11-25' };
		const href =
			'https://t.test/?provider=stm&frameMode=record&recordFrom=2026-11-19&recordTo=2026-11-25';
		const source = citationSource(operator, provider, locale);
		expect(plain(pageCitation('Montréal', period, href, locale, source, '2026-11-27'))).toBe(text);
	},
);

it('names the source without a licence when the city declares none', () => {
	expect(citationSourceText(citationSource('STM', null, 'en'), 'en')).toBe(
		'STM open data, computed by transitstats.ca',
	);
	expect(citationSourceText(citationSource('STM', stm, 'fr'), 'fr')).toBe(
		'Données ouvertes de la STM, Creative Commons Attribution 4.0 (CC BY 4.0), calculs de transitstats.ca',
	);
});

it('says public feed instead of open data when a city explicitly has no download licence', () => {
	const unlicensed = { download_licence: null };
	expect(citationSourceText(citationSource('GOVA', unlicensed, 'en'), 'en')).toBe(
		'GOVA public feed, computed by transitstats.ca',
	);
	expect(citationSourceText(citationSource('GOVA', unlicensed, 'fr'), 'fr')).toBe(
		'Flux public de GOVA, calculs de transitstats.ca',
	);
});
