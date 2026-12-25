import { describe, expect, it } from 'vitest';
import { healthFrom } from '#lib/live/__fixtures__/feedHealth.ts';
import { lateNotice } from '#lib/live/liveNotice.ts';
import type { RecordMeasure, RecordSeries } from '#lib/server/engine.ts';
import { vehiclesNotTracked } from '#lib/site/format/gaps.ts';
import { isFeedCode } from '#lib/site/format/vehicles.ts';
import {
	assignmentCaution,
	fleetLateSentence,
	roomOnBoardReading,
	vehicleHeading,
	vehicleHeadline,
	vehicleLastPositionNotice,
	vehicleNoReportNotice,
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
	expect(vehicleHeadline({ status: 'unknown', delay_min: 3 }, 'fr')).toEqual({
		value: 'Retard inconnu',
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

it.each([
	['5af54e49-d005-4cbf-90e4-bc42b52593ad', true],
	['2G9B32AA0RA098733', true],
	['3131069309', true],
	['3131-359990', true],
	['38701014', true],
	['40061', false],
	['0041', false],
	['RTL11927', false],
	// A long name with no number in it is a name, not a code.
	['layout-bus', false],
	['night-shuttle', false],
])('tells a feed code from a number painted on a vehicle: %s', (id, code) => {
	expect(isFeedCode(id)).toBe(code);
});

it('labels a feed code as such without claiming the agency publishes no number', () => {
	const agency = { name: 'Example Transit', frenchOf: 'de la Société Exemple' };
	const code = '5af54e49-d005-4cbf-90e4-bc42b52593ad';
	expect(vehicleHeading(undefined, code, agency, 'en')).toEqual({
		title: 'Vehicle',
		note: { prefix: 'ID in Example Transit’s live feed:', code },
	});
	expect(vehicleHeading(undefined, code, agency, 'fr')).toEqual({
		title: 'Véhicule',
		note: { prefix: 'Identifiant dans le flux en direct de la Société Exemple\u00a0:', code },
	});
	// A published label or a painted number is the title, with nothing to explain.
	expect(vehicleHeading('1204', code, agency, 'en')).toEqual({ title: 'Vehicle 1204', note: null });
	expect(vehicleHeading(undefined, '40061', agency, 'fr')).toEqual({
		title: 'Véhicule 40061',
		note: null,
	});
});

it('explains the tracking limit and the influence of assignments in both languages', () => {
	const agency = { name: 'Example Transit', frenchOf: 'de la Société Exemple' };
	expect(vehicleRecordState('not_tracked', '', 'en', agency)).toBe(
		'Example Transit’s feed does not give stable vehicle numbers, so vehicles are not tracked.',
	);
	expect(vehiclesNotTracked(agency, 'fr')).toBe(
		'Le flux de la Société Exemple ne fournit pas de numéros de véhicule stables\u00a0: les véhicules ne sont pas suivis.',
	);
	expect(vehiclesNotTracked(agency, 'en', false)).toBe(
		'Example Transit does not publish vehicle positions, so vehicles are not tracked.',
	);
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
	form: 'measure',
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
				form: 'series',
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
		expect(days[0]?.report).toEqual({ value: hours + '\u00a0h', fraction: 1 });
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
			form: 'series',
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
	expect(days[3]?.dateLabel).toContain(said);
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
			{
				form: 'series',
				evidence,
				coverage_note: null,
				cells: [dailyCell('2026-11-08', 1), silent],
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
		expect(days[1]?.dateLabel).toContain(said);
	},
);

// Fable final review MUST 4: Ottawa vehicle 2101, 21 to 27 Nov, "5 of 7" with two measured days
// that have no row; the sentence must count those days as the strip does.
const week = { from: '2026-11-21', to: '2026-11-27' };
const weekDays = ['21', '22', '23', '24', '25', '26', '27'].map((day) => `2026-11-${day}`);
function weekWith(silent: readonly string[]) {
	return vehicleReportDays(
		{
			form: 'series',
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
		{ form: 'series', evidence, coverage_note: null, cells: [dailyCell('2026-11-08', 1)] },
		period,
		'en',
	);
	// 9 Nov is measured with no row; 10 and 11 Nov were not measured.
	expect(vehicleSilentDaysNote(days, 'en')).toBe(
		'On the other day it did not report. That is not the same as out of service.',
	);
});

describe('late notice wording on the vehicle and fleet screens', () => {
	const declared = { name: 'Société Exemple', frenchOf: 'de la Société Exemple' };
	const undeclared = { name: 'Example Transit' };

	it.each([
		[
			'source-unreadable',
			'Example Transit published a live file that could not be read. Showing the last readable data, updated 5\u00a0minutes ago. This is the last position received.',
			'La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles, mises à jour il y a 5\u00a0minutes, restent affichées. Voici la dernière position reçue.',
		],
		[
			'source-unreachable',
			'Example Transit’s live feed is not answering. Showing data last updated 5\u00a0minutes ago. This is the last position received.',
			'Le flux en direct de la Société Exemple ne répond pas. Les données affichées ont été mises à jour il y a 5\u00a0minutes. Voici la dernière position reçue.',
		],
		[
			'transit',
			'transitstats.ca could not refresh live data. Showing data last updated 5\u00a0minutes ago. This is the last position received.',
			'transitstats.ca n’a pas pu actualiser les données en direct. Les données affichées ont été mises à jour il y a 5\u00a0minutes. Voici la dernière position reçue.',
		],
		[
			'unknown',
			'Live data is late. Showing data last updated 5\u00a0minutes ago. This is the last position received.',
			'Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5\u00a0minutes. Voici la dernière position reçue.',
		],
	] as const)('words a reporting vehicle held while late (%s)', (gap, en, fr) => {
		const health = [healthFrom({ state: 'stale', ageSeconds: 300, gap })];
		const enNotice = lateNotice(health, { agency: undeclared, locale: 'en' })!;
		const frNotice = lateNotice(health, { agency: declared, locale: 'fr' })!;
		expect(vehicleLastPositionNotice(enNotice, 'en')).toBe(en);
		expect(vehicleLastPositionNotice(frNotice, 'fr')).toBe(fr);
	});

	it.each([
		[
			'source-unreadable',
			300,
			'Example Transit published a live file that could not be read. Last readable update: 5\u00a0minutes ago. No report from this vehicle yet.',
			'La Société Exemple a publié des données en direct illisibles. Dernière mise à jour lisible\u00a0: il y a 5\u00a0minutes. Aucun signalement de ce véhicule pour l’instant.',
		],
		[
			'source-unreachable',
			300,
			'Example Transit’s live feed is not answering. Last update: 5\u00a0minutes ago. No report from this vehicle yet.',
			'Le flux en direct de la Société Exemple ne répond pas. Dernière mise à jour\u00a0: il y a 5\u00a0minutes. Aucun signalement de ce véhicule pour l’instant.',
		],
		[
			'transit',
			300,
			'transitstats.ca could not refresh live data. Last update: 5\u00a0minutes ago. No report from this vehicle yet.',
			'transitstats.ca n’a pas pu actualiser les données en direct. Dernière mise à jour\u00a0: il y a 5\u00a0minutes. Aucun signalement de ce véhicule pour l’instant.',
		],
		[
			'unknown',
			300,
			'Live data is late. Last update: 5\u00a0minutes ago. No report from this vehicle yet.',
			'Les données en direct sont en retard. Dernière mise à jour\u00a0: il y a 5\u00a0minutes. Aucun signalement de ce véhicule pour l’instant.',
		],
		[
			'source-unreadable',
			null,
			'Example Transit published a live file that could not be read. No report from this vehicle yet.',
			'La Société Exemple a publié des données en direct illisibles. Aucun signalement de ce véhicule pour l’instant.',
		],
		[
			'unknown',
			null,
			'Live data is late, and its last update time is unknown. No report from this vehicle yet.',
			'Les données en direct sont en retard et l’heure de leur dernière mise à jour est inconnue. Aucun signalement de ce véhicule pour l’instant.',
		],
	] as const)(
		'words a silent vehicle while late without claiming data is shown (%s, age %s)',
		(gap, ageSeconds, en, fr) => {
			const health = [healthFrom({ state: 'stale', ageSeconds, gap })];
			const enNotice = lateNotice(health, { agency: undeclared, locale: 'en', shown: false })!;
			const frNotice = lateNotice(health, { agency: declared, locale: 'fr', shown: false })!;
			expect(vehicleNoReportNotice(enNotice, 'en')).toBe(en);
			expect(vehicleNoReportNotice(frNotice, 'fr')).toBe(fr);
		},
	);

	it.each([
		[
			0,
			'unknown',
			'vehicles in the last report. Live data is late. Showing data last updated 5\u00a0minutes ago.',
			'véhicule dans le dernier relevé. Les données en direct sont en retard. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
		],
		[
			1,
			'source-unreadable',
			'vehicle in the last report. Example Transit published a live file that could not be read. Showing the last readable data, updated 5\u00a0minutes ago.',
			'véhicule dans le dernier relevé. La Société Exemple a publié des données en direct illisibles. Les dernières données lisibles, mises à jour il y a 5\u00a0minutes, restent affichées.',
		],
		[
			12,
			'source-unreachable',
			'vehicles in the last report. Example Transit’s live feed is not answering. Showing data last updated 5\u00a0minutes ago.',
			'véhicules dans le dernier relevé. Le flux en direct de la Société Exemple ne répond pas. Les données affichées ont été mises à jour il y a 5\u00a0minutes.',
		],
	] as const)('words the fleet count (%i) with the shared notice (%s)', (count, gap, en, fr) => {
		const health = [healthFrom({ state: 'stale', ageSeconds: 300, gap })];
		const enNotice = lateNotice(health, { agency: undeclared, locale: 'en' })!;
		const frNotice = lateNotice(health, { agency: declared, locale: 'fr' })!;
		expect(fleetLateSentence(count, enNotice, 'en')).toBe(en);
		expect(fleetLateSentence(count, frNotice, 'fr')).toBe(fr);
	});

	it('uses plain rider words with no long dashes, exclamation marks or jargon', () => {
		const said: string[] = [];
		for (const gap of ['source-unreadable', 'source-unreachable', 'transit', 'unknown'] as const)
			for (const locale of ['en', 'fr'] as const)
				for (const agency of [declared, undeclared, null])
					for (const ageSeconds of [300, null]) {
						const health = [healthFrom({ state: 'stale', ageSeconds, gap })];
						const notice = lateNotice(health, { agency, locale })!;
						const hidden = lateNotice(health, { agency, locale, shown: false })!;
						said.push(
							vehicleLastPositionNotice(notice, locale),
							vehicleNoReportNotice(hidden, locale),
							fleetLateSentence(0, notice, locale),
							fleetLateSentence(2, notice, locale),
						);
					}
		const text = said.join(' ');
		expect(text).not.toMatch(/[\u{2014}\u{2013}!]/u);
		expect(text).not.toMatch(/\b(?:bus|feed family|capture|poll|endpoint)\b/iu);
	});
});

describe('room on board', () => {
	const agency = { name: 'Example Transit', frenchOf: 'de la Société Exemple' };
	const none = { occupancy: null, occupancy_state: null, occupancy_percentage: null };
	it.each([
		['en', { ...none, occupancy: 'few_seats' as const }, 'Few seats'],
		['en', { ...none, occupancy_state: 'not_accepting' as const }, 'Not accepting passengers'],
		['fr', { ...none, occupancy_state: 'not_accepting' as const }, 'N’accepte pas de passagers'],
		['en', { ...none, occupancy_state: 'not_boardable' as const }, 'Cannot be boarded'],
		['fr', { ...none, occupancy_state: 'not_boardable' as const }, 'Embarquement impossible'],
		['en', { ...none, occupancy_state: 'no_data' as const }, 'No information from Example Transit'],
		[
			'fr',
			{ ...none, occupancy_state: 'no_data' as const },
			'Aucune information de la Société Exemple',
		],
		['en', { ...none, occupancy_percentage: 64 }, '64% full'],
		// A real share wins over the "no data" level sent with it.
		['en', { ...none, occupancy_state: 'no_data' as const, occupancy_percentage: 30 }, '30% full'],
		['fr', { ...none, occupancy_percentage: 64 }, 'Occupé à 64\u00a0%'],
		['en', none, 'No room-on-board reading'],
		['fr', none, 'Aucun relevé des places à bord'],
	] as const)('reads %s %j as %s', (locale, vehicle, expected) => {
		expect(roomOnBoardReading(vehicle, locale, { agency })).toBe(expected);
	});

	it('names the agency’s feed only when the declaration leaves room on board out', () => {
		expect(roomOnBoardReading(none, 'en', { agency, unpublished: ['occupancy'] })).toBe(
			'Not in Example Transit’s feed',
		);
		expect(roomOnBoardReading(none, 'en', { agency, unpublished: ['stop'] })).toBe(
			'No room-on-board reading',
		);
	});
});
