import type { Locale } from '#lib/i18n/index.ts';
import { compareLineLabels } from '#lib/site/lineOrder.ts';
import { shownVehicleName, vehicleLabelText } from '#lib/site/format/vehicles.ts';
import type { EngineResult, RecordAnswer, RecordSeries } from '#lib/server/engine.ts';
import { recordOutcome } from '#lib/features/record/recordOutcome.ts';
import { recordStateFor, type RecordState } from '#lib/features/record/recordStates.ts';
import { fleetPageSize, fleetView, type FleetView } from '#lib/features/listing/addressState.ts';

export { fleetPageSize, fleetView, type FleetView };

export type VehicleRecordRow = {
	id: string;
	label?: string;
	state?: RecordState;
	days: number | null;
	hours: number | null;
	lines: number | null;
	trips: number | null;
};

function recordRow(id: string, cell: RecordSeries['cells'][number]): VehicleRecordRow {
	const counts = cell.evidence.counts;
	const days = cell.value.vehicle_days_in_service ?? counts.days_in_service ?? null;
	const state =
		cell.state === 'measured'
			? days === 0
				? 'not_reporting'
				: undefined
			: recordStateFor(cell.state);
	const label = vehicleLabelText(cell.label);
	return {
		id,
		...(label ? { label } : {}),
		state,
		days: state ? null : days,
		hours: state ? null : (counts.hours_in_service ?? null),
		lines: state ? null : (counts.lines_run ?? null),
		trips: state ? null : (counts.trips_run ?? null),
	};
}

/** Project the fleet before serializing it. Counts describe the full selected period. */
export function projectVehicleFleet(answer: RecordSeries, view: FleetView, locale: Locale) {
	const all = answer.cells.flatMap((cell) =>
		typeof cell.key.vehicle === 'string' ? [recordRow(cell.key.vehicle, cell)] : [],
	);
	const compare = compareLineLabels(locale);
	const query = view.query.toLowerCase();
	const displayName = (row: VehicleRecordRow) => shownVehicleName(row.label, row.id) ?? row.id;
	const matches = all.filter(
		(row) =>
			(displayName(row).toLowerCase().includes(query) || row.id.toLowerCase().includes(query)) &&
			(view.reporting === 'reported'
				? (row.days ?? 0) > 0
				: view.reporting === 'silent'
					? row.state === 'not_reporting'
					: true),
	);
	// Vehicles that did not report come last, after every vehicle with a reading.
	const silent = (row: VehicleRecordRow) => (row.state === 'not_reporting' ? 1 : 0);
	matches.sort(
		(a, b) =>
			silent(a) - silent(b) || compare(displayName(a), displayName(b)) || compare(a.id, b.id),
	);
	const reported = matches.filter(({ days }) => (days ?? 0) > 0).length;
	const didNotReport = matches.filter(({ state }) => state === 'not_reporting').length;
	return {
		rows: matches.slice(0, view.shown),
		total: matches.length,
		reportingCounts: {
			reported,
			didNotReport,
			unmeasured: matches.length - reported - didNotReport,
		},
		fleet: all.length,
		// No row has a label or a painted number, so the list shows feed codes. This says nothing
		// about what the agency publishes.
		codesOnly: all.length > 0 && all.every((row) => shownVehicleName(row.label, row.id) === null),
		active: all.filter(({ days }) => (days ?? 0) > 0).length,
		canFilter:
			all.some(({ state }) => state === 'not_reporting') && all.some(({ days }) => (days ?? 0) > 0),
		daysInService: all.reduce<number | null>(
			(sum, row) => (row.days === null ? sum : (sum ?? 0) + row.days),
			null,
		),
		trips: all.reduce<number | null>(
			(sum, row) => (row.trips === null ? sum : (sum ?? 0) + row.trips),
			null,
		),
		evidence: answer.evidence,
		coverageNote: answer.coverage_note,
	};
}

/** A city whose vehicles are not tracked: the answer says so, with no rows to project. */
const fleetNotTracked = { state: 'not_tracked' } as const;

export type VehicleFleetAnswer = EngineResult<
	ReturnType<typeof projectVehicleFleet> | typeof fleetNotTracked
>;

export function projectFleetAnswer(
	result: EngineResult<RecordAnswer>,
	view: FleetView,
	locale: Locale,
): VehicleFleetAnswer {
	if (recordOutcome(result).kind === 'not_tracked')
		return { kind: 'answer', answer: fleetNotTracked };
	if (result.kind !== 'answer') return result;
	if (result.answer.form !== 'series') return { kind: 'unreachable' };
	return { ...result, answer: projectVehicleFleet(result.answer, view, locale) };
}
