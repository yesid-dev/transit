// The measure families the Engine's Answer contract declares (answer-contract.json): the
// measures each answers, and the names it may send in its counts and exclusions.
// answerContract.test.ts fails when this copy and the Engine's differ.

export const MEASURE_FAMILIES = {
	punctuality: {
		measures: ['early', 'on_time', 'late', 'median_delay', 'p90_delay'],
		counts: [
			'scheduled',
			'classified',
			'on_time',
			'early',
			'late',
			'vehicle_stopped',
			'vehicle_nearby',
			'trip_update_reported',
			'trip_update_passed',
			'observed_trips',
			'observed_service_dates',
		],
		excluded: ['added', 'cancelled', 'capture_gap', 'route_without_live_data', 'unclassified'],
	},
	service_delivered: {
		measures: [
			'trips_run',
			'cancelled_trips',
			'missing_trips',
			'service_hours',
			'first_trip',
			'last_trip',
		],
		counts: [
			'scheduled',
			'eligible',
			'ran',
			'cancelled',
			'missing',
			'unconfirmed',
			'not_measured',
			'cancellation_notices',
			'cancellations_announced_after_departure',
			'ran_hours',
			'scheduled_hours',
			'trips_with_duration',
		],
		excluded: ['added', 'route_without_live_data', 'capture_gap', 'unconfirmed'],
	},
	crowding: {
		measures: [
			'crowding_empty',
			'crowding_many_seats',
			'crowding_few_seats',
			'crowding_standing',
			'crowding_crushed',
			'crowding_full',
		],
		counts: [
			'intervals',
			'readings',
			'occupancy_readings',
			'occupancy_vehicle_seconds',
			'level_vehicle_seconds',
		],
		excluded: ['capped_intervals', 'readings_without_occupancy'],
	},
	alert_counts: {
		measures: ['notices', 'alerts', 'alert_versions', 'alert_hours'],
		counts: ['notices', 'alerts', 'alert_versions', 'alert_seconds', 'active_spans'],
		excluded: [],
	},
	waiting_and_gaps: {
		measures: [
			'observed_headway',
			'scheduled_headway',
			'bunching',
			'long_gaps',
			'excess_wait_time',
		],
		counts: [
			'scheduled_headways',
			'frequent_headways',
			'covered_scheduled_headways',
			'observed_headways',
			'observed_trip_pairs',
			'scheduled_seconds',
			'scheduled_squared_seconds',
			'observed_seconds',
			'observed_squared_seconds',
			'wait_weight',
			'weighted_excess',
			'bunching',
			'long_gaps',
		],
		excluded: [
			'capture_gap',
			'missing_observation',
			'non_frequent',
			'route_without_live_data',
			'unknown_direction',
			'unknown_passage',
		],
	},
	service_offered: {
		measures: ['scheduled_trips', 'scheduled_frequency', 'below_minimum_service'],
		counts: [
			'scheduled_trips',
			'scheduled_clock_hours',
			'service_units',
			'eligible_periods',
			'below_minimum_service',
		],
		excluded: [],
	},
	vehicles: {
		measures: [
			'vehicle_days_in_service',
			'vehicle_hours_in_service',
			'vehicle_lines_run',
			'vehicle_trips_run',
			'vehicle_reporting_gaps',
			'vehicle_silent_hours',
			'vehicle_reporting_gaps_per_100_hours',
			'vehicle_unfinished_trips',
			'vehicle_unfinished_trips_per_100_trips',
			'vehicle_early',
			'vehicle_on_time',
			'vehicle_late',
			'vehicle_median_delay',
			'vehicle_p90_delay',
		],
		counts: [
			'days_in_service',
			'hours_in_service',
			'lines_run',
			'trips_run',
			'silent_hours',
			'reporting_gaps',
			'longest_silent_seconds',
			'longest_silent_date',
			'completion_sample',
			'completion_confirmed_upstream_reassignments',
			'punctuality_scheduled',
			'punctuality_classified',
			'punctuality_on_time',
			'punctuality_early',
			'punctuality_late',
			'punctuality_added',
			'punctuality_cancelled',
			'punctuality_capture_gap',
			'punctuality_route_without_live_data',
			'punctuality_unclassified',
			'punctuality_vehicle_stopped',
			'punctuality_vehicle_nearby',
			'punctuality_trip_update_reported',
			'punctuality_trip_update_passed',
		],
		excluded: [
			'completion_capture_gap',
			'completion_unknown',
			'reporting_gaps_capture_gap',
			'reporting_gaps_capture_gap_hours',
		],
	},
	corridors: {
		measures: ['median_time_lost', 'p90_time_lost', 'mean_time_lost', 'total_vehicle_minutes_lost'],
		counts: [
			'scheduled_runs',
			'observed_runs',
			'scheduled_seconds',
			'observed_seconds',
			'vehicle_stopped',
			'vehicle_nearby',
			'trip_update_reported',
			'trip_update_passed',
		],
		excluded: [
			'route_without_live_data',
			'cancelled',
			'missing_observation',
			'capture_gap',
			'incomparable_basis',
			'invalid_scheduled_run',
			'negative_observed_run',
			'excessive_observed_run',
		],
	},
	open_data_scorecard: {
		measures: [
			'poll_success',
			'feed_update_interval',
			'feed_age_at_capture',
			'vehicle_field_completeness',
			'live_trip_coverage',
			'vehicles_without_trip',
			'prediction_error',
		],
		counts: [
			'poll_success',
			'feed_update_interval',
			'feed_age_at_capture',
			'live_trip_coverage',
			'prediction_error',
			'vehicle_field_completeness',
			'vehicles_without_trip',
		],
		excluded: [
			'poll_success',
			'feed_update_interval',
			'feed_age_at_capture',
			'live_trip_coverage',
			'prediction_error',
			'vehicle_field_completeness',
			'vehicles_without_trip',
		],
	},
	accessibility: {
		measures: ['accessible_trips', 'accessible_stops'],
		counts: [
			'trips_accessible',
			'trips_not_accessible',
			'trips_no_information',
			'trips_not_published',
			'stops_accessible',
			'stops_not_accessible',
			'stops_no_information',
			'stops_not_published',
		],
		excluded: [],
	},
} as const;

/** The family each measure, and each family id, is answered by. */
export const MEASURE_FAMILY = {
	accessibility: 'accessibility',
	accessible_stops: 'accessibility',
	accessible_trips: 'accessibility',
	alert_counts: 'alert_counts',
	alert_hours: 'alert_counts',
	alert_versions: 'alert_counts',
	alerts: 'alert_counts',
	below_minimum_service: 'service_offered',
	bunching: 'waiting_and_gaps',
	cancelled_trips: 'service_delivered',
	clear_run: 'clear_run',
	clear_run_time_lost: 'clear_run',
	corridors: 'corridors',
	crowding: 'crowding',
	crowding_crushed: 'crowding',
	crowding_empty: 'crowding',
	crowding_few_seats: 'crowding',
	crowding_full: 'crowding',
	crowding_many_seats: 'crowding',
	crowding_standing: 'crowding',
	delay_distribution: 'punctuality',
	early: 'punctuality',
	excess_wait_time: 'waiting_and_gaps',
	feed_age_at_capture: 'open_data_scorecard',
	feed_update_interval: 'open_data_scorecard',
	first_trip: 'service_delivered',
	last_trip: 'service_delivered',
	late: 'punctuality',
	live_trip_coverage: 'open_data_scorecard',
	long_gaps: 'waiting_and_gaps',
	mean_time_lost: 'corridors',
	median_delay: 'punctuality',
	median_time_lost: 'corridors',
	missing_trips: 'service_delivered',
	notices: 'alert_counts',
	observed_headway: 'waiting_and_gaps',
	on_time: 'punctuality',
	open_data_scorecard: 'open_data_scorecard',
	p90_delay: 'punctuality',
	p90_time_lost: 'corridors',
	poll_success: 'open_data_scorecard',
	prediction_error: 'open_data_scorecard',
	punctuality: 'punctuality',
	scheduled_frequency: 'service_offered',
	scheduled_headway: 'waiting_and_gaps',
	scheduled_trips: 'service_offered',
	service_delivered: 'service_delivered',
	service_hours: 'service_delivered',
	service_offered: 'service_offered',
	stretch_clear_run_speed: 'stretch_timing',
	stretch_time_lost: 'stretch_timing',
	stretch_timing: 'stretch_timing',
	total_vehicle_minutes_lost: 'corridors',
	trips_run: 'service_delivered',
	vehicle_days_in_service: 'vehicles',
	vehicle_early: 'vehicles',
	vehicle_field_completeness: 'open_data_scorecard',
	vehicle_hours_in_service: 'vehicles',
	vehicle_late: 'vehicles',
	vehicle_lines_run: 'vehicles',
	vehicle_median_delay: 'vehicles',
	vehicle_on_time: 'vehicles',
	vehicle_p90_delay: 'vehicles',
	vehicle_reporting_gaps: 'vehicles',
	vehicle_reporting_gaps_per_100_hours: 'vehicles',
	vehicle_silent_hours: 'vehicles',
	vehicle_trips_run: 'vehicles',
	vehicle_unfinished_trips: 'vehicles',
	vehicle_unfinished_trips_per_100_trips: 'vehicles',
	vehicles: 'vehicles',
	vehicles_without_trip: 'open_data_scorecard',
	waiting_and_gaps: 'waiting_and_gaps',
} as const;

export type MeasureFamilyId = keyof typeof MEASURE_FAMILIES;
export type MeasureId = keyof typeof MEASURE_FAMILY;
type Families = typeof MEASURE_FAMILIES;
type FamilyOf<M> = M extends MeasureId ? (typeof MEASURE_FAMILY)[M] : never;
type Declared<F, Part extends 'measures' | 'counts' | 'excluded'> = F extends MeasureFamilyId
	? Families[F][Part][number]
	: never;

/** The names a measure's values carry: the measure itself, or each measure of a family. */
export type ValueName<M extends string> = M extends MeasureFamilyId ? Declared<M, 'measures'> : M;
/** The names a measure's family may send in its counts. */
export type CountName<M extends string> = Declared<FamilyOf<M>, 'counts'>;
/** The names a measure's family may send in its exclusions. */
export type ExclusionName<M extends string> = Declared<FamilyOf<M>, 'excluded'>;

/**
 * Figures keyed by the names a known measure declares. A measure known only as a string, or one
 * whose family declares no names, keeps any key: its reader decides the key at run time.
 */
type Keyed<M extends string, Name extends string, Figures> = string extends M
	? Record<string, number | null>
	: [Name] extends [never]
		? Record<string, number | null>
		: Figures;

/** A value for each measure asked: the Engine sends every one, null when it has none. */
export type MeasureValues<M extends string> = M extends string
	? Keyed<M, ValueName<M>, { [K in ValueName<M>]: number | null }>
	: never;
/** Counts by name. A family sends only the counts that apply to the question, so any can be absent. */
export type MeasureCounts<M extends string> = M extends string
	? Keyed<M, CountName<M>, { [K in CountName<M>]?: number | null }>
	: never;
/** Exclusions by name, which like counts depend on the question. */
export type MeasureExclusions<M extends string> = M extends string
	? Keyed<M, ExclusionName<M>, { [K in ExclusionName<M>]?: number | null }>
	: never;
