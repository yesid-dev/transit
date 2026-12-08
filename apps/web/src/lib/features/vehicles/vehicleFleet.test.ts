import { expect, it } from 'vitest';
import type { RecordSeries } from '#lib/server/engine.ts';
import { fleetView, projectFleetAnswer, projectVehicleFleet } from './vehicleFleet.ts';

const date = '2026-11-04';
const evidence = {
	start_date: date,
	end_date: date,
	days_included: [date],
	days_measured: [date],
	days_not_measured: [],
	cleaning_versions: [8],
	method_version: 'test',
	query_ms: 1,
};
const source: RecordSeries = {
	form: 'series',
	evidence,
	coverage_note: null,
	cells: Array.from({ length: 25 }, (_, index) => ({
		key: { vehicle: `49-${index + 1}` },
		state: 'measured',
		state_text: { en: 'Measured', fr: 'Mesuré' },
		value: { vehicle_days_in_service: index === 0 ? 0 : 1 },
		evidence: {
			days_included: [date],
			counts: { hours_in_service: index === 0 ? 0 : 3, lines_run: 2, trips_run: 4 },
		},
	})),
};

it.each(['en', 'fr'] as const)(
	'maps the first page and avoids false zero readings in %s',
	(locale) => {
		const first = projectVehicleFleet(source, fleetView(new URLSearchParams()), locale);
		expect(first.rows).toHaveLength(20);
		expect(first.total).toBe(25);
		expect(first.active).toBe(24);
		expect(first.reportingCounts).toEqual({ reported: 24, didNotReport: 1, unmeasured: 0 });
		// A vehicle that did not report is listed after every vehicle with a reading.
		expect(first.rows.map(({ id }) => id)).not.toContain('49-1');
		expect(first.rows[0]).toMatchObject({ id: '49-2', days: 1, hours: 3, lines: 2, trips: 4 });
		const all = projectVehicleFleet(source, fleetView(new URLSearchParams('shown=40')), locale);
		expect(all.rows.at(-1)).toEqual({
			id: '49-1',
			state: 'not_reporting',
			days: null,
			hours: null,
			lines: null,
			trips: null,
		});
		const silent = projectVehicleFleet(
			source,
			fleetView(new URLSearchParams('reporting=silent')),
			locale,
		);
		expect(silent.rows.map(({ id }) => id)).toEqual(['49-1']);
		expect(silent.fleet).toBe(25);
		expect(silent.reportingCounts).toEqual({ reported: 0, didNotReport: 1, unmeasured: 0 });
	},
);

it('keeps an unmeasured vehicle apart from one known not to have reported', () => {
	const answer: RecordSeries = {
		...source,
		cells: [
			...source.cells,
			{ ...source.cells[0]!, key: { vehicle: '49-26' }, state: 'not_measured' },
		],
	};
	const reading = projectVehicleFleet(answer, fleetView(new URLSearchParams('q=49-26')), 'en');
	expect(reading.reportingCounts).toEqual({ reported: 0, didNotReport: 0, unmeasured: 1 });
});

it('reports a city that does not track vehicles as an answer, and passes other readings through', () => {
	const view = fleetView(new URLSearchParams());
	const untracked = {
		state: 'not_tracked',
		state_text: { en: 'Not tracked', fr: 'Non suivi' },
	} as unknown as RecordSeries;
	expect(projectFleetAnswer({ kind: 'answer', answer: untracked }, view, 'en')).toEqual({
		kind: 'answer',
		answer: { state: 'not_tracked' },
	});
	expect(projectFleetAnswer({ kind: 'busy' }, view, 'en')).toEqual({ kind: 'busy' });
	expect(projectFleetAnswer({ kind: 'timeout' }, view, 'en')).toEqual({ kind: 'timeout' });
});

it('carries optional vehicle labels, filters by label or id, and sorts by display label', () => {
	const answer: RecordSeries = {
		...source,
		cells: [
			{
				...source.cells[1]!,
				key: { vehicle: 'veh-uuid-z' },
				label: '200',
			},
			{
				...source.cells[1]!,
				key: { vehicle: 'veh-uuid-a' },
				label: '100',
			},
		],
	};
	const sorted = projectVehicleFleet(answer, fleetView(new URLSearchParams('sort=vehicle')), 'en');
	expect(sorted.rows.map(({ id, label }) => ({ id, label }))).toEqual([
		{ id: 'veh-uuid-a', label: '100' },
		{ id: 'veh-uuid-z', label: '200' },
	]);
	const byLabel = projectVehicleFleet(answer, fleetView(new URLSearchParams('q=200')), 'en');
	expect(byLabel.rows.map(({ id }) => id)).toEqual(['veh-uuid-z']);
	const byId = projectVehicleFleet(answer, fleetView(new URLSearchParams('q=veh-uuid-a')), 'en');
	expect(byId.rows.map(({ id }) => id)).toEqual(['veh-uuid-a']);
});

it('treats a whitespace-only label as missing across row display, search, sort and codesOnly', () => {
	const feedCode = '5af54e49-d005-4cbf-90e4-bc42b52593ad';
	const answer: RecordSeries = {
		...source,
		cells: [
			{ ...source.cells[1]!, key: { vehicle: '40061' }, label: '   ' },
			{ ...source.cells[1]!, key: { vehicle: feedCode }, label: '   ' },
			{ ...source.cells[1]!, key: { vehicle: 'veh-z' }, label: '100' },
		],
	};
	const fleet = projectVehicleFleet(answer, fleetView(new URLSearchParams()), 'en');
	expect(fleet.rows.map(({ id, label }) => ({ id, label }))).toEqual([
		{ id: feedCode, label: undefined },
		{ id: 'veh-z', label: '100' },
		{ id: '40061', label: undefined },
	]);
	expect(fleet.codesOnly).toBe(false);

	const codesOnlyAnswer: RecordSeries = {
		...source,
		cells: [{ ...source.cells[1]!, key: { vehicle: feedCode }, label: '   ' }],
	};
	const codesOnlyFleet = projectVehicleFleet(
		codesOnlyAnswer,
		fleetView(new URLSearchParams(`q=${feedCode.slice(0, 8)}`)),
		'en',
	);
	expect(codesOnlyFleet.codesOnly).toBe(true);
	expect(codesOnlyFleet.rows.map(({ id }) => id)).toEqual([feedCode]);
});
