import { expect, it } from 'vitest';
import {
	countedRecordDays,
	coverageText,
	excludedLowCoverageText,
	hoursCoveredText,
	partialDayNotice,
	presentRecordLead,
	rateStateText,
	timingBasis,
} from './recordText.ts';

it('distinguishes measured days from the full selected period in both languages', () => {
	const evidence = {
		start_date: '2026-10-01',
		end_date: '2026-11-14',
		days_included: Array.from({ length: 42 }, (_, index) =>
			new Date(Date.UTC(2026, 9, index + 1)).toISOString().slice(0, 10),
		),
	};
	expect(countedRecordDays(evidence, 'en')).toBe('42 of the 45 days');
	expect(countedRecordDays(evidence, 'fr')).toBe('42 des 45 jours');
	expect(countedRecordDays({ ...evidence, end_date: '2026-11-11' }, 'en')).toBe('42 days');
	expect(countedRecordDays({ ...evidence, days_included: [] }, 'en')).toBe('');
});

it('shows the share and scheduled stop count alongside the low-coverage warning', () => {
	const evidence = { counts: { scheduled: 434854 }, share_observed: 0.567 };
	expect(coverageText(evidence, 'en')).toBe('56.7% of 434,854 scheduled stops observed');
	expect(
		coverageText({ ...evidence, share_observed: 0.4, low_coverage: true }, 'fr').replace(
			/\s/g,
			' ',
		),
	).toBe('40,0 % des 434 854 passages prévus observés · Faible couverture');
});

it('keeps the reason for an engine-gated rate and its known coverage', () => {
	const answer = {
		state: 'not_measured',
		state_text: { en: 'Not measured', fr: 'Non mesuré' },
		evidence: {
			counts: { scheduled: 500, eligible: 80 },
			excluded: { route_without_live_data: 100 },
			share_eligible: 0.2,
			coverage_reason: 'insufficient_coverage',
			low_coverage: true,
		},
	} as const;
	expect(rateStateText(answer, 'en')).toBe(
		'Not measured: too little observed · Status known for 20.0% of 400 scheduled trips on lines with live data',
	);
	expect(rateStateText(answer, 'fr')).toContain('Non mesuré\u00a0: trop peu observé');
	// The two limits are said once each: a figure that is not measured is never also low coverage.
	expect(rateStateText(answer, 'en')).not.toContain('Low coverage');
	expect(rateStateText(answer, 'fr')).not.toContain('Faible couverture');
});

it('shows all timing sources and warns only when most times are predictions', () => {
	expect(timingBasis({ vehicle_stopped: 50, trip_update_passed: 50 }, 'en')).toBe(
		'Observed times: 50.0% vehicle reported stopped, 50.0% last prediction before the vehicle passed.',
	);
	expect(timingBasis({ vehicle_nearby: 60, trip_update_passed: 40 }, 'en')).toBe(
		'Observed times: 60.0% vehicle GPS near the stop, 40.0% last prediction before the vehicle passed.',
	);
	expect(
		timingBasis(
			{
				punctuality_vehicle_stopped: 2,
				punctuality_trip_update_reported: 2,
				punctuality_trip_update_passed: 6,
			},
			'fr',
		).replace(/\s/g, ' '),
	).toBe(
		'Heures observées : 20,0 % véhicule signalé à l’arrêt, 20,0 % heure signalée par la société de transport, 60,0 % dernière prévision avant le passage du véhicule. La plupart de ces heures proviennent de prévisions.',
	);
	// The colon never opens a line on its own.
	expect(timingBasis({ punctuality_vehicle_stopped: 1 }, 'fr')).toMatch(
		/^Heures observées\u00a0: /,
	);
});

it('formats hours covered and partial-day notices in both languages', () => {
	const singlePartial = {
		covered: 14,
		scheduled: 20,
		share: 0.7,
		partial_day: true,
		partial_days: 1,
		days_evaluated: 1,
		missing_hours: [5, 6, 7, 8, 9, 10],
	};
	expect(hoursCoveredText(singlePartial, 'en')).toBe('14 of 20 service hrs covered (partial day)');
	expect(hoursCoveredText(singlePartial, 'fr')).toBe('14 h sur 20 couvertes (journée partielle)');
	expect(partialDayNotice({ hours_covered: singlePartial }, 'en')).toBe(
		'Partial day: 14 of 20 scheduled service hours had live data.',
	);
	expect(partialDayNotice({ hours_covered: singlePartial }, 'fr')).toContain(
		'Journée partielle\u00a0: 14 des 20 heures de service prévues',
	);

	expect(excludedLowCoverageText(['2026-11-12'], 'en')).toBe(
		'1 day excluded (under 25% of scheduled stops observed).',
	);
	expect(excludedLowCoverageText(['2026-11-12', '2026-11-13'], 'fr')).toContain(
		'2 jours exclus (moins de 25\u00a0%',
	);

	const lead = presentRecordLead(
		{
			kind: 'answer',
			answer: {
				state: 'measured',
				state_text: { en: 'Measured', fr: 'Mesuré' },
				value: { on_time: 0.812 },
				evidence: {
					start_date: '2026-11-10',
					end_date: '2026-11-16',
					days_included: ['2026-11-10', '2026-11-11'],
					days_excluded_low_coverage: ['2026-11-12'],
					counts: { on_time: 812, classified: 1000, scheduled: 1200 },
					hours_covered: {
						covered: 120,
						scheduled: 140,
						share: 120 / 140,
						partial_day: true,
						partial_days: 2,
						days_evaluated: 7,
					},
				},
			},
		},
		'on_time',
		{ sentence: 'were on time.', sample: ['1,000 stop arrivals'] },
		'en',
	);
	expect(lead.evidence?.hours).toBe('120 of 140 service hrs covered (2 partial days)');
	expect(lead.evidence?.notice).toContain('2 of 7 measured days had partial live data');
	expect(lead.evidence?.notice).toContain('1 day excluded');
});

// French counts of one take a singular verb.
it.each([
	[1, '1 des 7 jours mesurés avait des données'],
	[2, '2 des 7 jours mesurés avaient des données'],
])('agrees the French verb with %i partial days', (partial_days, said) => {
	const hours = {
		scheduled: 140,
		covered: 120,
		partial_days,
		days_evaluated: 7,
		partial_day: false,
		share: null,
	};
	expect(partialDayNotice({ hours_covered: hours }, 'fr')).toContain(said);
});

it.each([
	[1, '1 des 20 heures de service prévues avait des données'],
	[14, '14 des 20 heures de service prévues avaient des données'],
])('agrees the French verb with %i covered hours of one day', (covered, said) => {
	const hours = {
		scheduled: 20,
		covered,
		partial_days: 1,
		days_evaluated: 1,
		partial_day: true,
		share: null,
	};
	expect(partialDayNotice({ hours_covered: hours }, 'fr')).toContain(said);
});
