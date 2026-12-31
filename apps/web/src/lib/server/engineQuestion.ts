import type { BlockId, CityId, LineId, VehicleId } from '../../../../../contracts/v2.ts';
import { DEFAULT_FLEET_SUPPLY_STEP, type FleetSupplyStep } from '#lib/engine/questionCatalogue.ts';
import type { MapDayType } from '#lib/filters/mapReadings.ts';
import type { FrameCuts } from '#lib/site/frameState.ts';
import type { DateWindow } from '#lib/record/window.ts';

export const QUESTION_ORIGIN = 'https://data.yesid.dev';

export type EnginePeriod = DateWindow &
	FrameCuts & {
		city: CityId;
		visitorIp?: string | null;
	};
export type EngineQuestion = {
	path: string;
	parameters: Record<string, string>;
	revalidate?: boolean;
};
/** A /measure or /ranking question. Literal parameters give AnswerFor its exact answer. */
export type RecordQuery<P extends Record<string, string> = Record<string, string>> = {
	path: '/measure' | '/ranking';
	parameters: P;
};

const ALERT_MEASURES = new Set([
	'alert_counts',
	'alerts',
	'notices',
	'alert_hours',
	'alert_versions',
]);
const BOUNDARY_MEASURES = new Set(['first_trip', 'last_trip']);
const FEED_SCORECARD_MEASURES = new Set([
	'poll_success',
	'feed_update_interval',
	'feed_age_at_capture',
	'open_data_scorecard',
]);
const SCORECARD_VEHICLE_MEASURES = new Set(['vehicle_field_completeness', 'vehicles_without_trip']);

function frameCutParameters(
	{ day_type, time_band, route_type }: FrameCuts,
	path: string,
	parameters: Record<string, string>,
): Record<string, string> {
	if ((path !== '/measure' && path !== '/ranking') || parameters.view === 'map') return {};
	const measure = parameters.measure ?? '';
	const cuts: Record<string, string> = {};
	if (
		route_type !== undefined &&
		!parameters.route_type &&
		!parameters.line &&
		!parameters.vehicle &&
		!FEED_SCORECARD_MEASURES.has(measure) &&
		!SCORECARD_VEHICLE_MEASURES.has(measure)
	) {
		cuts.route_type = String(route_type);
	}
	if (ALERT_MEASURES.has(measure)) return cuts;
	if (day_type && !parameters.day_type) cuts.day_type = day_type;
	const vehicleMeasure =
		!SCORECARD_VEHICLE_MEASURES.has(measure) &&
		(measure === 'vehicles' || measure.startsWith('vehicle_') || parameters.kind === 'vehicle');
	if (
		time_band &&
		!parameters.time_band &&
		!parameters.hour &&
		!vehicleMeasure &&
		!BOUNDARY_MEASURES.has(measure) &&
		!FEED_SCORECARD_MEASURES.has(measure)
	) {
		cuts.time_band = time_band;
	}
	return cuts;
}

export function questionUrl({ path, parameters }: EngineQuestion, origin = QUESTION_ORIGIN) {
	const url = new URL(`/v2${path}`, origin);
	url.search = new URLSearchParams(parameters).toString();
	return url;
}

export function cityQuestion(city: CityId, path: string): EngineQuestion {
	return { path: `/${encodeURIComponent(city)}${path}`, parameters: {} };
}

export function scheduleDiffQuestion(
	city: CityId,
	before: string,
	after: string,
	cuts: { line?: LineId; direction?: '0' | '1'; format?: 'csv'; lang?: 'en' | 'fr' } = {},
): EngineQuestion {
	const parameters: Record<string, string> = { before, after };
	if (cuts.line) parameters.line = cuts.line;
	if (cuts.line && cuts.direction) parameters.direction = cuts.direction;
	if (cuts.format) parameters.format = cuts.format;
	if (cuts.lang) parameters.lang = cuts.lang;
	return { ...cityQuestion(city, '/schedule-diff'), parameters };
}

export function periodQuestion(
	{ city, from, to, day_type, time_band, route_type }: EnginePeriod,
	path: string,
	parameters: Record<string, string> = {},
): EngineQuestion {
	return {
		...cityQuestion(city, path),
		parameters: {
			from,
			to,
			...frameCutParameters({ day_type, time_band, route_type }, path, parameters),
			...parameters,
		},
	};
}

export function measureQuestion(
	measure: 'on_time' | 'trips_run' | 'punctuality',
	period: EnginePeriod,
) {
	return periodQuestion(period, '/measure', { measure });
}

/**
 * The Overview's three lowest lines or stops. Lines are ranked across every service class, the
 * same list Rankings opens on; without a class the engine ranks one class only.
 */
export function overviewRankingParameters(kind: 'line' | 'stop'): Record<string, string> {
	return { kind, measure: 'on_time', ...(kind === 'line' ? { class: 'all' } : {}), limit: '3' };
}

export function overviewRankingQuestion(kind: 'line' | 'stop', period: EnginePeriod) {
	return periodQuestion(period, '/ranking', overviewRankingParameters(kind));
}

export const finderQuestions = {
	lines: {
		punctuality: { measure: 'on_time', group: 'line' },
		trips: { measure: 'trips_run', group: 'line' },
	},
	stops: { punctuality: { measure: 'on_time', group: 'stop_id' } },
} as const;

export type FinderQuestionParameters = {
	measure: 'on_time' | 'trips_run';
	group: 'line' | 'stop_id';
};

/**
 * Questions that scan every reading of the period and take seconds of engine time for each week
 * asked. A page sends them after its quicker questions, so the quick cards fill first.
 */
const heavyMeasures = new Set([
	'crowding',
	'stretch_clear_run_speed',
	'stretch_time_lost',
	'stretch_timing',
	'vehicle_days_in_service',
	'vehicle_field_completeness',
	'vehicle_reporting_gaps_per_100_hours',
	'vehicle_unfinished_trips',
	'waiting_and_gaps',
]);

export function isHeavyQuestion({ kind, measure, vehicle }: Record<string, string | undefined>) {
	return (
		kind === 'vehicle' ||
		heavyMeasures.has(measure ?? '') ||
		(measure === 'vehicles' && vehicle !== undefined)
	);
}

export function finderQuestion(parameters: FinderQuestionParameters, period: EnginePeriod) {
	return periodQuestion(period, '/measure', parameters);
}

export function dataHealthQuestion(period: EnginePeriod) {
	return periodQuestion(period, '/data-health');
}

export function missingDataQuestion(period: EnginePeriod) {
	return periodQuestion(period, '/missing-data');
}

export function gpsIntegrityQuestion(period: EnginePeriod) {
	return periodQuestion(period, '/gps-integrity');
}

export type BlocksSelector =
	| { block: BlockId; vehicle?: never; line?: never }
	| { vehicle: VehicleId; block?: never; line?: never }
	| { line: LineId; block?: never; vehicle?: never };

export function blocksQuestion(
	city: CityId,
	date: string,
	selector: BlocksSelector,
): EngineQuestion {
	const parameters: Record<string, string> = { date };
	if ('block' in selector && selector.block) parameters.block = selector.block;
	else if ('vehicle' in selector && selector.vehicle) parameters.vehicle = selector.vehicle;
	else if ('line' in selector && selector.line) parameters.line = selector.line;
	return { ...cityQuestion(city, '/blocks'), parameters };
}

export function fleetSupplyQuestion(
	city: CityId,
	date: string,
	step: FleetSupplyStep = DEFAULT_FLEET_SUPPLY_STEP,
): EngineQuestion {
	return {
		...cityQuestion(city, '/fleet-supply'),
		// The Engine's own step is left out, so both forms share one answer.
		parameters: { date, ...(step === DEFAULT_FLEET_SUPPLY_STEP ? {} : { step: String(step) }) },
	};
}

export const methodQuestion: EngineQuestion = { path: '/how-we-measure', parameters: {} };
export const citiesQuestion: EngineQuestion = { path: '/cities', parameters: {} };
export const freshCitiesQuestion: EngineQuestion = {
	path: '/cities',
	parameters: {},
	revalidate: true,
};

export function scheduleQuestion(city: CityId) {
	return cityQuestion(city, '/schedule-index');
}

export function searchIndexQuestion(city: CityId) {
	return cityQuestion(city, '/search-index');
}

export function mapRecordQuestion(
	period: EnginePeriod,
	line?: LineId,
	direction?: string,
	layer?: 'corridors' | 'clear-run' | 'speed' | 'waits',
	cuts?: {
		lines?: readonly LineId[];
		vehicleType?: number;
		hours?: readonly [number, number];
		dayType?: MapDayType;
	},
) {
	return periodQuestion(period, '/measure', {
		view: 'map',
		...(layer === 'clear-run'
			? { measure: 'stretch_time_lost', group: 'stretch' }
			: layer === 'speed'
				? { measure: 'stretch_clear_run_speed', group: 'stretch' }
				: layer === 'waits'
					? { measure: 'excess_wait_time', group: 'line_stop' }
					: line || layer === 'corridors'
						? { measure: 'mean_time_lost', group: 'segment' }
						: { measure: 'late', group: 'stop_id' }),
		...(line ? { line } : cuts?.lines ? { lines: JSON.stringify(cuts.lines) } : {}),
		...(direction ? { direction } : {}),
		...(cuts?.vehicleType !== undefined ? { route_type: String(cuts.vehicleType) } : {}),
		...(cuts?.dayType ? { day_type: cuts.dayType } : {}),
		...(cuts?.hours ? { hour_from: String(cuts.hours[0]), hour_to: String(cuts.hours[1]) } : {}),
	});
}
