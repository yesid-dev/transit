import { expect, it } from 'vitest';
import type { RecordMeasure, RecordSeries } from '#lib/server/engine.ts';
import {
	assignmentCaution,
	notTracked,
	vehicleHeadline,
	vehicleRecordState,
	vehicleReading,
	vehicleReportDays,
	vehicleServiceDays,
	vehicleSilentDaysNote,
} from './vehicleText.ts';

it('leads with the published status even when the numerical offset is behind schedule', () => {
	const vehicle = { status: 'on_time', delay_min: 4 } as const;
	expect(vehicleHeadline(vehicle, 'en')).toEqual({
		value: 'On time',
		timing: '4 min behind the timetable',
	});
	expect(vehicleHeadline(vehicle, 'fr')).toEqual({
		value: 'À l’heure',
		timing: '4 min après l’horaire',
	});
	expect(vehicleHeadline({ status: 'on_time', delay_min: -1 }, 'en')).toEqual({
		value: 'On time',
		timing: '1 min ahead of the timetable',
	});
	expect(vehicleHeadline({ status: 'on_time', delay_min: 0 }, 'fr')).toEqual({
		value: 'À l’heure',
		timing: 'à l’heure prévue',
	});
	expect(vehicleHeadline({ status: 'late', delay_min: 8 }, 'en')).toEqual({
		value: '8 min late',
		timing: 'against the timetable',
	});
	expect(vehicleHeadline({ status: 'early', delay_min: -2 }, 'fr')).toEqual({
		value: '2 min d’avance',
		timing: 'par rapport à l’horaire',
	});
	expect(vehicleHeadline({ status: 'late', delay_min: null }, 'en')).toEqual({
		value: 'Delay unknown',
		timing: null,
	});
});

it.each([
	['not_measured', 'Non mesuré'],
	['too_few_to_judge', 'Trop peu pour juger'],
	['unknown', 'Inconnu'],
])('keeps the engine’s %s explanation', (state, text) => {
	expect(vehicleRecordState(state, text, 'fr')).toBe(text);
});

it('explains the tracking limit and the influence of assignments in both languages', () => {
	expect(vehicleRecordState('not_tracked', '', 'en')).toContain('stable vehicle numbers');
	expect(notTracked.fr).toContain('numéros de véhicule stables');
	expect(assignmentCaution.en).toContain('lines and hours it is assigned to');
	expect(assignmentCaution.fr).toContain('lignes et les heures qu’on lui confie');
});

const period = { from: '2026-11-08', to: '2026-11-11' };
const evidence = {
	start_date: period.from,
	end_date: period.to,
	days_included: ['2026-11-08', '2026-11-09'],
	days_measured: ['2026-11-08', '2026-11-09'],
	days_not_measured: ['2026-11-10', '2026-11-11'],
	method_version: 'fixture',
	cleaning_versions: [8],
	query_ms: 1,
};
const measures: RecordMeasure = {
	state: 'measured',
	state_text: { en: 'Measured', fr: 'Mesuré' },
	value: { vehicle_days_in_service: 1, vehicle_reporting_gaps_per_100_hours: 130.76 },
	evidence: { ...evidence, counts: {} },
	coverage_note: null,
};

function dailyCell(
	day: string,
	active: number,
	state: 'measured' | 'not_measured' = 'measured',
): RecordSeries['cells'][number] {
	return {
		key: { day },
		state,
		state_text: measures.state_text,
		value: { vehicle_days_in_service: active, vehicle_hours_in_service: active ? 2.5 : 0 },
		evidence: { counts: {}, days_included: state === 'measured' ? [day] : [] },
	};
}

it.each([
	['en', '1 of 2', '2.5', 'No report that day', '130.8'],
	['fr', '1 sur 2', '2,5', 'Aucun signalement', '130,8'],
] as const)(
	'uses measured dates and distinguishes unmeasured days in %s',
	(locale, ratio, hours, noReport, rate) => {
		expect(vehicleServiceDays(measures, locale)).toEqual({ ratio, total: 2, partial: true });
		expect(vehicleReading(measures, 'vehicle_reporting_gaps_per_100_hours', locale)).toBe(rate);
		const days = vehicleReportDays(
			{
				evidence,
				coverage_note: null,
				cells: [
					dailyCell('2026-11-08', 1),
					dailyCell('2026-11-09', 0),
					dailyCell('2026-11-10', 0, 'not_measured'),
				],
			},
			period,
			locale,
		);
		expect(days.map(({ state }) => state)).toEqual([
			'in_service',
			'not_reporting',
			'not_measured',
			'not_measured',
		]);
		expect(days[0].report).toEqual({ value: hours + ' h', fraction: 1 });
		expect(days[1]).toMatchObject({
			dateLabel: expect.stringContaining(noReport),
			report: { value: '◇', fraction: 0 },
		});
		expect(days.slice(2).map(({ report }) => report)).toEqual([null, null]);
		expect(days.slice(2).every(({ dateLabel }) => !dateLabel.includes(noReport))).toBe(true);
	},
);

it.each([
	['en', 'No report that day'],
	['fr', 'Aucun signalement ce jour-là'],
] as const)('reads a measured day without a row as a day with no report, in %s', (locale, said) => {
	const days = vehicleReportDays(
		{
			evidence: { ...evidence, days_measured: [...evidence.days_measured, '2026-11-11'] },
			coverage_note: null,
			cells: [dailyCell('2026-11-08', 1)],
		},
		period,
		locale,
	);
	expect(days.map(({ state }) => state)).toEqual([
		'in_service',
		'not_reporting',
		'not_measured',
		'not_reporting',
	]);
	expect(days[3].dateLabel).toContain(said);
});

it.each([
	['en', 'No report that day'],
	['fr', 'Aucun signalement ce jour-là'],
] as const)(
	'reads an unknown row with no reading on a measured day as no report, in %s',
	(locale, said) => {
		// Vehicle 30021, 18 to 24 Nov: Saturday and Sunday come back "unknown" with no value.
		const silent = {
			...dailyCell('2026-11-09', 0),
			state: 'unknown' as const,
			value: { vehicle_days_in_service: null, vehicle_hours_in_service: null },
		};
		const days = vehicleReportDays(
			{ evidence, coverage_note: null, cells: [dailyCell('2026-11-08', 1), silent] },
			period,
			locale,
		);
		expect(days.map(({ state }) => state)).toEqual([
			'in_service',
			'not_reporting',
			'not_measured',
			'not_measured',
		]);
		expect(days[1].dateLabel).toContain(said);
	},
);

// Fable final review MUST 4: Ottawa vehicle 2101, 21 to 27 Nov, "5 of 7" with two measured days
// that have no row; the sentence must count those days as the strip does.
const week = { from: '2026-11-21', to: '2026-11-27' };
const weekDays = ['21', '22', '23', '24', '25', '26', '27'].map((day) => `2026-11-${day}`);
function weekWith(silent: readonly string[]) {
	return vehicleReportDays(
		{
			evidence: {
				...evidence,
				start_date: week.from,
				end_date: week.to,
				days_included: weekDays,
				days_measured: weekDays,
				days_not_measured: [],
			},
			coverage_note: null,
			// A silent day has no row at all, as on the live site.
			cells: weekDays.filter((day) => !silent.includes(day)).map((day) => dailyCell(day, 1)),
		},
		week,
		'en',
	);
}

it.each([
	['en', 0, null],
	['en', 1, 'On the other day it did not report. That is not the same as out of service.'],
	['en', 2, 'On the other 2 days it did not report. That is not the same as out of service.'],
	['en', 7, 'It did not report on any of these days. That is not the same as out of service.'],
	['fr', 0, null],
	[
		'fr',
		1,
		'Le jour restant, il n’a transmis aucun signalement. Cela ne veut pas dire qu’il était hors service.',
	],
	[
		'fr',
		2,
		'Les 2 autres jours, il n’a transmis aucun signalement. Cela ne veut pas dire qu’il était hors service.',
	],
	[
		'fr',
		7,
		'Il n’a transmis aucun signalement ces jours-là. Cela ne veut pas dire qu’il était hors service.',
	],
] as const)(
	'says the days with no report as the strip counts them, %s with %i',
	(locale, count, said) => {
		const days = weekWith(weekDays.slice(weekDays.length - count));
		expect(days.filter(({ state }) => state === 'not_reporting')).toHaveLength(count);
		expect(vehicleSilentDaysNote(days, locale)).toBe(said);
	},
);

it('leaves an unmeasured day out of the days it did not report', () => {
	const days = vehicleReportDays(
		{ evidence, coverage_note: null, cells: [dailyCell('2026-11-08', 1)] },
		period,
		'en',
	);
	// 9 Nov is measured with no row; 10 and 11 Nov were not measured.
	expect(vehicleSilentDaysNote(days, 'en')).toBe(
		'On the other day it did not report. That is not the same as out of service.',
	);
});
