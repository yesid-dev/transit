import { z } from 'zod';
import {
	CORRIDOR_REASONS,
	PROXY_HEALTH_STATES,
	type CorridorReason,
	type ProxyHealthAnswer,
} from '../../../../../contracts/v2.ts';
import type {
	MeasureCounts,
	MeasureExclusions,
	MeasureValues,
} from '#lib/engine/measureFamilies.ts';
import { FLEET_SUPPLY_STEPS } from '#lib/engine/questionCatalogue.ts';
import { searchIndexSchema } from '#lib/search/searchIndex.ts';
import { tripIdSchema } from '#lib/schemas/types.ts';

const bilingual = z.object({ en: z.string(), fr: z.string() });
const engineState = z.enum([
	'measured',
	'not_measured',
	'too_few_to_judge',
	'no_live_data',
	'not_tracked',
	'unknown',
]);
// A ranking leaves out an entity under its low-coverage limit (older engines never send it), and
// an excess-wait ranking leaves out lines with no frequent periods in the selection.
const exclusionReason = engineState.or(z.enum(['low_coverage', 'no_frequent_periods']));
const share = z.number().min(0).max(1);
const count = z.int().nonnegative();
const counts = z.record(z.string(), count.nullable());
const hoursCovered = z.object({
	covered: count,
	scheduled: count,
	share: share.nullable(),
	partial_day: z.boolean(),
	partial_days: count,
	days_evaluated: count,
	missing_hours: z.array(count).optional(),
	partial_dates: z.array(z.iso.date()).optional(),
});
const evidence = z.object({
	start_date: z.iso.date(),
	end_date: z.iso.date(),
	days_included: z.array(z.iso.date()),
	days_measured: z.array(z.iso.date()),
	days_not_measured: z.array(z.iso.date()),
	days_not_measured_reasons: z.record(z.iso.date(), z.string()).optional(),
	days_not_tracked: z.array(z.iso.date()).optional(),
	days_excluded_low_coverage: z.array(z.iso.date()).optional(),
	days_pending: z.array(z.iso.date()).optional(),
	hours_covered: hoursCovered.optional(),
	method_version: z.string(),
	cleaning_versions: z.array(count),
	query_ms: z.number(),
});
const state = z.object({ state: engineState, state_text: bilingual });
const rateCoverage = z.object({
	share_observed: share.nullable().optional(),
	share_eligible: share.nullable().optional(),
	share_occupancy_readings: share.nullable().optional(),
	low_coverage: z.boolean().optional(),
	coverage_reason: z.literal('insufficient_coverage').optional(),
});
const rankingFloors = z.object({
	line: z.record(z.string(), count).optional(),
	stop: z.record(z.string(), count).optional(),
	departure: z.object({ observed_service_dates: count, classified: count }).optional(),
});

export const corridorReasons = CORRIDOR_REASONS;
export type { CorridorReason, ProxyHealthAnswer };

export const healthResponseSchema = z.object({
	engine: z.enum(PROXY_HEALTH_STATES),
}) satisfies z.ZodType<ProxyHealthAnswer>;
const _exactProxyHealth: z.infer<typeof healthResponseSchema> = {} as ProxyHealthAnswer;

/**
 * The form of a Record answer: one figure for each measure asked, a series of cells, a delay
 * distribution, a ranking or an open data scorecard. Each answer carries its form, added when it
 * is read, so a screen tells them apart by name instead of probing their fields.
 */
export type RecordForm = 'measure' | 'series' | 'distribution' | 'ranking' | 'scorecard';

function formed<const F extends RecordForm, S extends z.ZodType<object>>(form: F, schema: S) {
	return schema.transform((answer) => ({ form, ...(answer as z.output<S>) }));
}

export const measureAnswer = formed(
	'measure',
	state.extend({
		measure: z.enum(['on_time', 'trips_run', 'punctuality']),
		value: z.record(z.string(), z.number().nullable()),
		coverage_note: bilingual.nullable(),
		info: z
			.array(z.object({ id: z.string().optional(), minimum_sample: count.optional() }))
			.optional(),
		evidence: evidence.extend({ ...rateCoverage.shape, counts, excluded: counts }),
	}),
);

const rankingEnvelope = state.partial().extend({
	class: z.string().nullable(),
	coverage_note: bilingual.nullable(),
	info: z
		.array(
			z.object({
				minimum_sample: count,
				ranking_minimum_sample: count.optional(),
				ranking_floors: rankingFloors.optional(),
			}),
		)
		.nonempty(),
	evidence,
});

const rankingAnswerBody = rankingEnvelope.extend({
	measure: z.literal('on_time'),
	kind: z.enum(['line', 'stop']),
	rows: z.array(
		z.object({
			...rateCoverage.shape,
			counts: counts.optional(),
			id: z.string(),
			rank: count,
			value: share,
			sample: count,
			ranking_bound: share.nullable().optional(),
			range: z.object({ lower: share, upper: share, method: z.string() }),
		}),
	),
	excluded: z.array(
		z.object({
			...rateCoverage.shape,
			id: z.string().optional(),
			reason: exclusionReason,
			reason_text: bilingual,
			sample: count.nullable().optional(),
			counts: counts.optional(),
		}),
	),
});

export const rankingAnswer = formed('ranking', rankingAnswerBody);

export type MeasureAnswer = z.infer<typeof measureAnswer>;
export type RankingAnswer = z.infer<typeof rankingAnswer>;

const numericRecordCount = z.number().nullable().catch(null);
const recordCounts = z.record(z.string(), numericRecordCount);
const translatedMessage = z.object({ en: z.string().nullable(), fr: z.string().nullable() });
const recordStateName = engineState.or(z.literal('not_published'));
const waitingStateName = recordStateName.or(z.literal('no_frequent_periods'));
const recordState = state.extend({ state: recordStateName });

export const recordCell = recordState.extend({
	state: waitingStateName,
	value: z.record(z.string(), z.number().nullable()),
	evidence: z.object({
		...rateCoverage.shape,
		counts: recordCounts,
		measure_states: z.record(z.string(), waitingStateName).optional(),
		excluded: recordCounts.optional(),
		days_included: z.array(z.iso.date()),
		hours_covered: hoursCovered.optional(),
		timepoint: z.boolean().nullable().optional(),
		observed_delay_seconds: z.number().nullable().optional(),
		trip_ids: z.array(tripIdSchema()).optional(),
		/** Set by the Daily report before it keeps its first few notices. */
		notice_total: z.number().int().nonnegative().optional(),
		alert_messages: z
			.array(
				z.object({
					source: z.string(),
					id: z.string(),
					version: z.string(),
					reissue_ids: z.array(z.string()).optional(),
					routes: z.array(z.string()),
					stops: z.array(z.string()),
					effect: z.string().nullable().optional(),
					header: translatedMessage,
					description: translatedMessage,
					periods: z
						.array(
							z.object({
								start: z.iso.datetime({ offset: true }),
								end: z.iso.datetime({ offset: true }),
							}),
						)
						.optional(),
				}),
			)
			.nullable()
			.optional(),
		periods: z
			.array(
				z.object({
					period_text: bilingual,
					start_hour: count,
					end_hour: count,
					day_type: z.string(),
					days: count,
					scheduled_trips: count,
					scheduled_clock_hours: count,
					scheduled_frequency: z.number().nonnegative(),
				}),
			)
			.optional(),
		boundary_departures: z
			.array(
				z.object({
					measure: z.enum(['first_trip', 'last_trip']),
					service_date: z.iso.date(),
					scheduled_departure: z.string(),
					scheduled: count,
				}),
			)
			.nullable()
			.optional(),
		percentage_levels: z
			.array(
				z.object({
					percentage: count,
					vehicle_seconds: z.number(),
					share: share.nullable(),
				}),
			)
			.optional(),
	}),
});

const recordEnvelope = z.object({
	evidence,
	coverage_note: bilingual.nullable(),
});

const recordMethod = z.object({
	id: z.string().optional(),
	minimum_sample: count.optional(),
	minimum_coverage: share.optional(),
	ranking_floors: rankingFloors.optional(),
	text: z
		.object({
			en: z.object({ definition: z.string().optional(), counts: z.string(), limits: z.string() }),
			fr: z.object({ definition: z.string().optional(), counts: z.string(), limits: z.string() }),
		})
		.optional(),
});

const recordMeasureBody = recordEnvelope.extend({
	...recordCell.shape,
	label: z.string().optional(),
	evidence: evidence
		.extend({
			...recordCell.shape.evidence.shape,
			counts: z
				.object({
					longest_silent_seconds: numericRecordCount.optional(),
					longest_silent_date: z.iso.date().nullish().catch(undefined),
				})
				.catchall(numericRecordCount),
		})
		.transform(({ counts: { longest_silent_date, ...counts }, ...rest }) => ({
			...rest,
			counts,
			...(longest_silent_date === undefined ? {} : { longest_silent_date }),
		})),
	info: z.array(recordMethod).optional(),
});

export const recordMeasure = formed('measure', recordMeasureBody);

const recordSeriesBody = recordEnvelope.extend({
	...state.partial().shape,
	label: z.string().optional(),
	info: z
		.array(
			recordMethod.extend({
				minimum_sample: count,
				low_coverage_below: share.optional(),
			}),
		)
		.optional(),
	cells: z.array(
		recordCell.extend({
			key: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
			label: z.string().optional(),
		}),
	),
});

export const recordSeries = formed('series', recordSeriesBody);

export const vehicleDayBundle = formed(
	'series',
	recordSeriesBody.extend({ overall: recordMeasure.optional() }),
);

const delayDistributionBody = recordSeriesBody.omit({ label: true }).extend({
	...state.shape,
	measure: z.literal('delay_distribution'),
	group: z.literal('delay_minute'),
	// A distribution's evidence is its window and the punctuality counts it bins, nothing else.
	evidence: evidence.extend({
		...rateCoverage.pick({ share_observed: true, low_coverage: true, coverage_reason: true }).shape,
		counts: recordCounts,
		excluded: recordCounts.optional(),
		hours_covered: hoursCovered.optional(),
	}),
	cells: z.array(
		z.object({
			state: z.literal('measured'),
			state_text: bilingual,
			key: z.object({
				min_seconds: z.int().nullable(),
				max_seconds: z.int().nullable(),
				band: z.enum(['early', 'on_time', 'late']),
			}),
			value: z.object({ delay_distribution: share, stop_events: count }),
			evidence: z.object({
				counts: recordCounts,
				excluded: recordCounts.optional(),
				days_included: z.array(z.iso.date()),
			}),
		}),
	),
});

export const delayDistribution = formed('distribution', delayDistributionBody);

export const departureRanking = formed(
	'ranking',
	rankingAnswerBody.extend({
		kind: z.literal('departure'),
		measure: z.literal('late'),
		rows: z.array(
			rankingAnswerBody.shape.rows.element.extend({
				departure: z.string(),
				direction: z.number().nullable(),
				counts: recordCounts,
			}),
		),
	}),
);

export type HoursCovered = z.infer<typeof hoursCovered>;
export type RecordEvidence = z.infer<typeof evidence>;
export type DelayDistribution = z.infer<typeof delayDistribution>;
export type DepartureRanking = z.infer<typeof departureRanking>;

type CellShape = z.infer<typeof recordCell>;
type MeasureShape = z.infer<typeof recordMeasure>;
type SeriesShape = z.infer<typeof recordSeries>;

/** Evidence whose counts and exclusions are keyed by what the measure's family declares. */
type KeyedEvidence<
	E extends { counts: object; excluded?: object },
	M extends string,
	Moved extends string = never,
> = Omit<E, 'counts' | 'excluded'> & {
	counts: Omit<MeasureCounts<M>, Moved>;
	excluded?: MeasureExclusions<M>;
};

/**
 * One cell of a series. Its values and counts are keyed by its measure, so reading a name the
 * measure does not declare fails to compile. A measure known only as a string reads the cell as
 * the schema parses it, with any name.
 */
export type RecordCell<M extends string = string> = string extends M
	? CellShape
	: Omit<CellShape, 'value' | 'evidence'> & {
			value: MeasureValues<M>;
			evidence: KeyedEvidence<CellShape['evidence'], M>;
		};

/** One figure for each measure asked, with the evidence behind it. */
export type RecordMeasure<M extends string = string> = string extends M
	? MeasureShape
	: Omit<MeasureShape, 'value' | 'evidence'> & {
			value: MeasureValues<M>;
			// Reading a figure moves the longest silent date out of its counts, beside them.
			evidence: KeyedEvidence<MeasureShape['evidence'], M, 'longest_silent_date'>;
		};

/** A cell for each key of the group the question asked for. */
export type RecordSeries<M extends string = string> = string extends M
	? SeriesShape
	: Omit<SeriesShape, 'cells'> & {
			cells: (RecordCell<M> & Pick<SeriesShape['cells'][number], 'key' | 'label'>)[];
		};

/** Every form a /measure or /ranking question can answer in; `form` tells them apart. */
export type RecordAnswer =
	| RecordMeasure
	| RecordSeries
	| DelayDistribution
	| RankingAnswer
	| DepartureRanking;

const rankingIdentity = z.object({
	...rateCoverage.shape,
	excluded: recordCounts.optional(),
	id: z.string(),
	label: z.string().optional(),
	classes: z.array(z.string()),
	line: z.string().optional(),
	direction: z.number().nullable().optional(),
	departure: z.string().optional(),
	sample: z.number().nonnegative().nullable(),
	counts: recordCounts,
});

const rankingsRecordBody = rankingEnvelope.extend({
	// An excess-wait ranking where no line has frequent periods, or any ranking where every
	// candidate is below its coverage limit, says so for the whole ranking.
	state: exclusionReason.optional(),
	kind: z.enum(['line', 'stop', 'departure', 'vehicle']),
	measure: z.string(),
	reference: recordMeasure.optional(),
	available_classes: z.array(z.string()),
	ranked_count: count,
	rows: z.array(
		rankingIdentity.extend({
			rank: count,
			sample: z.number().nonnegative(),
			value: z.number(),
			ranking_bound: z.number().nullable().optional(),
			range: z.object({
				lower: z.number().nullable(),
				upper: z.number().nullable(),
				method: z.string(),
			}),
		}),
	),
	excluded: z.array(rankingIdentity.extend({ reason: exclusionReason, reason_text: bilingual })),
	range_notes: z.record(z.string(), bilingual),
	info: z
		.array(
			z.object({
				minimum_sample: count,
				ranking_minimum_sample: z.number().nonnegative().optional(),
				ranking_floors: rankingFloors.optional(),
				text: z.object({
					en: z.object({ definition: z.string() }),
					fr: z.object({ definition: z.string() }),
				}),
			}),
		)
		.nonempty(),
});

export const rankingsRecord = formed('ranking', rankingsRecordBody);

export type RankingsRecord = z.infer<typeof rankingsRecord>;

// Each scorecard answer has one numeric value or readings by feed, field or horizon.
const scorecardReading = z.union([z.number(), z.literal('over_10_minutes'), z.null()]);
const scorecardValues = z.union([
	scorecardReading,
	z.record(z.string(), z.union([scorecardReading, z.record(z.string(), scorecardReading)])),
]);
const scorecardAnswerBody = recordEnvelope.extend({
	...recordState.shape,
	value: z.record(z.string(), scorecardValues),
	info: z.array(z.object({ id: z.string(), minimum_sample: count })),
	evidence: evidence.extend({
		counts: z.record(z.string(), z.record(z.string(), z.unknown())),
		dimension_states: z.record(z.string(), z.record(z.string(), recordStateName)),
		capture_gap_days: z.record(z.string(), z.array(z.iso.date())),
		days_not_measured_reasons: z.record(z.iso.date(), z.string()),
	}),
});

export const scorecardAnswer = formed('scorecard', scorecardAnswerBody);

export type ScorecardAnswer = z.infer<typeof scorecardAnswer>;

const finderSeriesBody = recordEnvelope.extend({
	info: recordSeriesBody.shape.info,
	cells: z.array(
		recordSeriesBody.shape.cells.element.omit({ label: true }).extend({
			evidence: rateCoverage.omit({ share_occupancy_readings: true }).extend({
				counts: recordCounts,
				excluded: z.object({ route_without_live_data: count.nullable().optional() }).optional(),
			}),
		}),
	),
});

export const finderSeries = formed('series', finderSeriesBody);

export type FinderSeries = z.infer<typeof finderSeries>;
export type FinderCell = FinderSeries['cells'][number];

const methodText = z.object({
	definition: z.string(),
	unit: z.string(),
	counts: z.string(),
	exclusions: z.string(),
	limits: z.string(),
	histogram: z.string().optional(),
});
const catalogKey = z.string().regex(/^[a-z][a-z0-9_]*$/);
export const methodCatalog = z.array(
	z.object({
		id: catalogKey,
		family: catalogKey,
		family_text: bilingual.optional(),
		method_version: z.string(),
		since: z.iso.date(),
		minimum_sample: count,
		ranking_minimum_sample: count.optional(),
		ranking_floors: rankingFloors.optional(),
		csv_columns: z.object({ en: z.array(z.string()), fr: z.array(z.string()) }),
		text: z.object({ en: methodText, fr: methodText }),
	}),
);

export const tableHealth = z.object({
	status: z.enum(['present', 'missing', 'incomplete', 'not_measured', 'not_tracked']),
	reason: z.string().optional(),
});

export const dataHealth = z.object({
	city: z.string(),
	from: z.iso.date(),
	to: z.iso.date(),
	cleaning_version: z.string(),
	days: z.array(
		tableHealth.extend({
			service_date: z.iso.date(),
			cleaning_version: z.string(),
			source_date: z.iso.date().optional(),
			tables: z.record(z.string(), tableHealth),
		}),
	),
});

const blockShiftTrip = z.object({
	trip_id: z.string(),
	route_id: z.string().nullable(),
	direction_id: z.number().int().nullable(),
	block_id: z.string().nullable(),
	vehicle_id: z.string().nullable(),
	vehicle_label: z.string().optional(),
	state: z.string(),
	state_reason: z.string().nullable(),
	route_has_live_data: z.boolean(),
	scheduled_start_seconds: z.number().int().nullable(),
	scheduled_end_seconds: z.number().int().nullable(),
	scheduled_start: z.string().nullable(),
	scheduled_end: z.string().nullable(),
	first_delay_seconds: z.number().int().nullable(),
	last_delay_seconds: z.number().int().nullable(),
	scheduled_layover_seconds: z.number().int().nullable(),
	swapped_from_vehicle: z.string().nullable(),
	swapped_from_vehicle_label: z.string().optional(),
});

export const blockShifts = z.object({
	city: z.string(),
	service_date: z.iso.date(),
	day_type: z.enum(['weekday', 'saturday', 'sunday']),
	mode: z.enum(['block', 'vehicle', 'line']),
	query: z.string(),
	state: z.enum(['measured', 'not_measured', 'not_tracked', 'not_published']),
	state_text: bilingual,
	block_tracking: z.enum(['published', 'not_published', 'not_tracked', 'unknown']),
	reason: z.string().nullable(),
	day: z.object({
		service_date: z.iso.date(),
		day_type: z.enum(['weekday', 'saturday', 'sunday']),
		cleaning_version: z.string(),
		status: z.enum(['present', 'missing', 'incomplete', 'not_measured']),
		reason: z.string().nullable(),
	}),
	summary: z
		.object({
			trip_count: count,
			ran_count: count,
			cancelled_count: count,
			missing_count: count,
			unconfirmed_count: count,
			not_measured_count: count,
			block_count: count,
			vehicle_count: count,
			swap_count: count,
			routes_touched: z.array(z.string()),
			graph_truncated: z.boolean(),
		})
		.nullable(),
	blocks: z.array(
		z.object({
			block_id: z.string(),
			trip_count: count,
			routes: z.array(z.string()),
			vehicles: z.array(z.string()),
			swap_count: count,
		}),
	),
	vehicles: z.array(
		z.object({
			vehicle_id: z.string(),
			label: z.string().optional(),
			trip_count: count,
			routes: z.array(z.string()),
			blocks: z.array(z.string()),
		}),
	),
	trips: z.array(blockShiftTrip),
	candidates: z.array(
		z.object({
			id: z.string(),
			label: z.string().optional(),
			kind: z.enum(['block', 'vehicle']),
			trip_count: count,
			ran_count: count,
			cancelled_count: count,
			missing_count: count,
			first_departure: z.string().nullable(),
			last_departure: z.string().nullable(),
			routes: z.array(z.string()),
			partners: z.array(z.string()),
			partner_labels: z.record(z.string(), z.string()).optional(),
		}),
	),
	evidence: z.object({
		cleaning_version: z.string(),
		method_version: z.string(),
		days_pending: count,
		query_ms: z.number(),
	}),
});

export const fleetSupplySlot = z.object({
	slot: z.string(),
	start_seconds: count,
	end_seconds: count,
	state: z.enum(['measured', 'not_measured']),
	capture_coverage: z.number(),
	scheduled_trips_active: z.number().nonnegative(),
	scheduled_no_live_data: z.number().nonnegative(),
	vehicles_in_service: z.number().nonnegative().nullable(),
	vehicles_out_of_service: z.number().nonnegative().nullable(),
	supply_gap: z.number().nullable(),
	supply_ratio: z.number().nullable(),
	trips_cancelled_active: z.number().nonnegative(),
	trips_missing_active: z.number().nonnegative(),
});

export const fleetSupply = z.object({
	city: z.string(),
	service_date: z.iso.date(),
	day_type: z.enum(['weekday', 'saturday', 'sunday']),
	step_minutes: z.literal(FLEET_SUPPLY_STEPS),
	state: z.enum(['measured', 'not_measured', 'not_tracked']),
	state_text: bilingual,
	reason: z.string().nullable(),
	day: z.object({
		service_date: z.iso.date(),
		day_type: z.enum(['weekday', 'saturday', 'sunday']),
		cleaning_version: z.string(),
		status: z.enum(['present', 'missing', 'incomplete', 'not_measured', 'not_tracked']),
		reason: z.string().nullable(),
	}),
	summary: z
		.object({
			scheduled_live_trips: count,
			scheduled_no_live_data_trips: count,
			trips_ran: count,
			trips_cancelled: count,
			trips_missing: count,
			trips_unconfirmed: count,
			trips_not_measured: count,
			trips_capture_gap: count,
			distinct_vehicles_in_service: count,
			distinct_vehicles_out_of_service: count,
			scheduled_hours: z.number().nullable(),
			observed_vehicle_hours: z.number().nullable(),
			peak_scheduled_trips: z.number().nonnegative(),
			peak_scheduled_slot: z.string().nullable(),
			peak_vehicles_in_service: z.number().nonnegative().nullable(),
			peak_vehicles_slot: z.string().nullable(),
			worst_deficit: z.number().nullable(),
			worst_deficit_slot: z.string().nullable(),
			measured_slots: count,
			unmeasured_slots: count,
			total_slots: count,
			capture_coverage_share: z.number(),
		})
		.nullable(),
	slots: z.array(fleetSupplySlot),
	evidence: z.object({
		cleaning_version: z.string(),
		method_version: z.string(),
		min_slot_coverage_share: z.number(),
		days_pending: count,
		query_ms: z.number(),
	}),
});

export type BlockShifts = z.infer<typeof blockShifts>;
export type FleetSupply = z.infer<typeof fleetSupply>;
export type MethodEntry = z.infer<typeof methodCatalog>[number];
export type DataHealthAnswer = z.infer<typeof dataHealth>;
export type TableHealth = z.infer<typeof tableHealth>;

const scheduleDiffStatus = z.enum(['added', 'removed', 'increased', 'decreased', 'unchanged']);

const scheduleDiffDay = z.object({
	service_date: z.iso.date(),
	day_type: z.enum(['weekday', 'saturday', 'sunday']),
	cleaning_version: z.string(),
	schedule_sha256: z.string().nullable(),
	status: z.enum(['present', 'missing', 'incomplete', 'not_measured']),
	reason: z.string().nullable(),
});

export const scheduleDiff = z.object({
	city: z.string(),
	before: z.iso.date(),
	after: z.iso.date(),
	cuts: z.object({
		line: z.string().optional(),
		direction: z.number().int().optional(),
	}),
	state: z.enum(['measured', 'not_measured']),
	state_text: bilingual,
	same_schedule_edition: z.boolean().nullable(),
	before_day: scheduleDiffDay,
	after_day: scheduleDiffDay,
	summary: z
		.object({
			before_trips: count,
			after_trips: count,
			trips_delta: z.number().int(),
			trips_delta_pct: z.number().nullable(),
			before_hours: z.number().nullable(),
			after_hours: z.number().nullable(),
			hours_delta: z.number().nullable(),
			before_lines: count,
			after_lines: count,
			lines_added: count,
			lines_removed: count,
		})
		.nullable(),
	periods: z.array(
		z.object({
			period: z.string(),
			period_text: bilingual,
			start_hour: z.number().int(),
			end_hour: z.number().int(),
			before_trips: count,
			after_trips: count,
			trips_delta: z.number().int(),
			before_frequency: z.number(),
			after_frequency: z.number(),
			frequency_delta: z.number(),
		}),
	),
	lines: z.array(
		z.object({
			route_id: z.string(),
			before_trips: count,
			after_trips: count,
			trips_delta: z.number().int(),
			trips_delta_pct: z.number().nullable(),
			before_hours: z.number().nullable(),
			after_hours: z.number().nullable(),
			hours_delta: z.number().nullable(),
			status: scheduleDiffStatus,
		}),
	),
	departures: z.array(
		z.object({
			direction_id: z.number().int().nullable(),
			first_stop_id: z.string().nullable(),
			departure: z.string(),
			departure_seconds: z.number().int(),
			before_count: count,
			after_count: count,
			delta: z.number().int(),
			before_gap_seconds: z.number().int().nullable(),
			after_gap_seconds: z.number().int().nullable(),
			status: scheduleDiffStatus,
		}),
	),
	evidence: z.object({
		cleaning_version: z.string(),
		method_version: z.string(),
		days_pending: count,
		query_ms: z.number(),
	}),
});

export type ScheduleDiff = z.infer<typeof scheduleDiff>;

const missingDataStopBreakdown = z.object({
	scheduled: count,
	observed: count,
	bus_silent: count,
	feed_down: count,
	missing: count,
	observed_share: share.nullable(),
	missing_share: share.nullable(),
	bus_silent_share: share.nullable(),
	feed_down_share: share.nullable(),
});

const missingDataTripBreakdown = z.object({
	scheduled: count,
	ran: count,
	bus_silent: count,
	missing: count,
	unconfirmed: count,
	feed_down: count,
	total_missing: count,
	ran_share: share.nullable(),
	missing_share: share.nullable(),
	bus_silent_share: share.nullable(),
	feed_down_share: share.nullable(),
});

export const missingData = z.object({
	city: z.string(),
	from: z.iso.date(),
	to: z.iso.date(),
	cleaning_version: z.string(),
	method_version: z.string(),
	summary: z.object({
		days_in_range: count,
		days_measured: count,
		days_partial: count,
		days_below_min_coverage: count,
		days_not_measured: count,
		days_missing: count,
		covered_hours: count.nullable(),
		scheduled_hours: count.nullable(),
		hours_coverage_share: share.nullable(),
		stops: missingDataStopBreakdown.nullable(),
		trips: missingDataTripBreakdown.nullable(),
	}),
	days: z.array(
		z.object({
			service_date: z.iso.date(),
			week_start: z.iso.date(),
			status: z.enum(['measured', 'partial', 'not_measured', 'missing', 'incomplete']),
			reason: z.string().nullable(),
			partial_day: z.boolean(),
			covered_hours: count.nullable(),
			scheduled_hours: count.nullable(),
			hours_coverage_share: share.nullable(),
			missing_hours: z.array(count),
			stops: missingDataStopBreakdown.nullable(),
			trips: missingDataTripBreakdown.nullable(),
			polls: z
				.object({
					usable: count,
					empty: count,
					error: count,
					stale_or_duplicate: count,
					largest_gap_seconds: count.nullable(),
				})
				.nullable(),
		}),
	),
	weeks: z.array(
		z.object({
			week_start: z.iso.date(),
			week_end: z.iso.date(),
			days_in_range: count,
			days_measured: count,
			days_partial: count,
			days_below_min_coverage: count,
			covered_hours: count.nullable(),
			scheduled_hours: count.nullable(),
			hours_coverage_share: share.nullable(),
			stops: missingDataStopBreakdown.nullable(),
			trips: missingDataTripBreakdown.nullable(),
		}),
	),
	evidence: z.object({
		city: z.string(),
		start_date: z.iso.date(),
		end_date: z.iso.date(),
		cleaning_version: z.string(),
		method_version: z.string(),
		min_hour_capture_coverage: share,
		partial_day_hours_ratio: share,
		days_pending: count,
		source_date: z.iso.date().optional(),
		query_ms: z.number(),
	}),
});

export const gpsIntegrityExample = z.object({
	service_date: z.iso.date(),
	kind: z.enum(['null_island', 'out_of_bounds', 'teleport_jump']),
	vehicle_id: z.string(),
	vehicle_label: z.string().optional(),
	route_id: z.string().nullable(),
	observed_at_utc: z.string(),
	latitude: z.number(),
	longitude: z.number(),
	prev_latitude: z.number().nullable().optional(),
	prev_longitude: z.number().nullable().optional(),
	distance_m: z.number().nullable().optional(),
	elapsed_seconds: z.number().nullable().optional(),
	implied_speed_kmh: z.number().nullable().optional(),
});

export const gpsIntegrity = z.object({
	city: z.string(),
	from: z.iso.date(),
	to: z.iso.date(),
	cleaning_version: z.string(),
	method_version: z.string(),
	state: z.enum(['measured', 'not_measured', 'not_tracked']),
	bounds: z.array(z.number()).length(4).nullable(),
	summary: z
		.object({
			days_in_range: count,
			days_measured: count,
			days_not_measured: count,
			days_missing: count,
			total_positions: count,
			with_coords: count,
			missing_coords: count,
			null_island: count,
			out_of_bounds: count,
			teleport_jumps: count,
			flagged_positions: count,
			flagged_share: share.nullable(),
			affected_vehicles: count,
			affected_routes: count,
		})
		.nullable(),
	days: z.array(
		z.object({
			service_date: z.iso.date(),
			week_start: z.iso.date(),
			status: z.enum(['measured', 'not_measured', 'missing', 'incomplete']),
			reason: z.string().nullable(),
			total_positions: count.nullable(),
			with_coords: count.nullable(),
			missing_coords: count.nullable(),
			null_island: count.nullable(),
			out_of_bounds: count.nullable(),
			teleport_jumps: count.nullable(),
			flagged_positions: count.nullable(),
			flagged_share: share.nullable(),
			affected_vehicles: count.nullable(),
			affected_routes: count.nullable(),
		}),
	),
	weeks: z.array(
		z.object({
			week_start: z.iso.date(),
			week_end: z.iso.date(),
			days_in_range: count,
			days_measured: count,
			total_positions: count.nullable(),
			with_coords: count.nullable(),
			missing_coords: count.nullable(),
			null_island: count.nullable(),
			out_of_bounds: count.nullable(),
			teleport_jumps: count.nullable(),
			flagged_positions: count.nullable(),
			flagged_share: share.nullable(),
			affected_vehicles: count.nullable(),
			affected_routes: count.nullable(),
		}),
	),
	examples: z.array(gpsIntegrityExample),
	evidence: z.object({
		city: z.string(),
		start_date: z.iso.date(),
		end_date: z.iso.date(),
		cleaning_version: z.string(),
		method_version: z.string(),
		max_plausible_speed_kmh: z.number(),
		min_jump_metres: z.number(),
		days_pending: count,
		source_date: z.iso.date().optional(),
		query_ms: z.number(),
	}),
});

export type MissingDataAnswer = z.infer<typeof missingData>;
export type GpsIntegrityAnswer = z.infer<typeof gpsIntegrity>;
export type GpsIntegrityExample = z.infer<typeof gpsIntegrityExample>;

export const vehicleIndexSchema = searchIndexSchema.pick({ vehicles: true, vehicle_state: true });
