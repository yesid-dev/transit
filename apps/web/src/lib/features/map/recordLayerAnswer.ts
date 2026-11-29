import { z } from 'zod';
import { mapRecordEvidence } from './recordMapAnswer';

const count = z.number().int().nonnegative();
const positiveCount = z.number().int().positive();
const seconds = z.number();
const idColumn = z.array(z.string().min(1));
const state = z.enum([
	'measured',
	'not_measured',
	'unknown',
	'too_few_to_judge',
	'no_live_data',
	'no_frequent_periods',
]);
const columns = {
	minimum_sample: count,
	line: idColumn,
	direction: z.array(z.union([z.literal(0), z.literal(1), z.null()])),
	value: z.array(seconds.nullable()),
	sample: z.array(count),
	state: z.array(state),
	low_coverage: z.array(z.boolean()),
	evidence: mapRecordEvidence,
};
const stretchColumns = {
	minimum_sample: count,
	from_stop: idColumn,
	to_stop: idColumn,
	pieces: z.array(positiveCount),
	piece: z.array(positiveCount),
	length_m: z.array(z.number().nonnegative()),
	from_lat: z.array(z.number()),
	from_lon: z.array(z.number()),
	to_lat: z.array(z.number()),
	to_lon: z.array(z.number()),
	passes: z.array(count),
	clear_run_seconds: z.array(seconds.nullable()),
	median_seconds: z.array(seconds.nullable()),
	time_lost_seconds: z.array(seconds.nullable()),
	total_time_lost_seconds: z.array(seconds.nullable()),
	clear_run_speed_kmh: z.array(z.number().nullable()),
	value: z.array(seconds.nullable()),
	state: z.array(state),
	evidence: mapRecordEvidence,
};

export const recordLayerAnswer = z
	.discriminatedUnion('measure', [
		z.object({
			...stretchColumns,
			measure: z.literal('stretch_time_lost'),
		}),
		z.object({
			...stretchColumns,
			measure: z.literal('stretch_clear_run_speed'),
		}),
		z.object({
			...columns,
			measure: z.literal('clear_run_time_lost'),
			from_stop: idColumn,
			to_stop: idColumn,
			clear_run_seconds: z.array(seconds.nullable()),
			median_run_seconds: z.array(seconds.nullable()),
		}),
		z.object({
			...columns,
			measure: z.literal('excess_wait_time'),
			stop: idColumn,
		}),
	])
	.refine((answer) => {
		const { state, value } = answer;
		if (answer.measure === 'stretch_time_lost' || answer.measure === 'stretch_clear_run_speed') {
			const stretchArrays = [
				answer.from_stop,
				answer.to_stop,
				answer.pieces,
				answer.piece,
				answer.length_m,
				answer.from_lat,
				answer.from_lon,
				answer.to_lat,
				answer.to_lon,
				answer.passes,
				answer.clear_run_seconds,
				answer.median_seconds,
				answer.time_lost_seconds,
				answer.total_time_lost_seconds,
				answer.clear_run_speed_kmh,
				value,
			];
			return (
				stretchArrays.every((column) => column.length === state.length) &&
				state.every((reading, index) => (reading === 'measured') === (value[index] !== null))
			);
		}
		const { direction, line, low_coverage, sample } = answer;
		const extra =
			answer.measure === 'clear_run_time_lost'
				? [answer.from_stop, answer.to_stop, answer.clear_run_seconds, answer.median_run_seconds]
				: [answer.stop];
		return (
			[direction, line, low_coverage, sample, value, ...extra].every(
				(column) => column.length === state.length,
			) && state.every((reading, index) => (reading === 'measured') === (value[index] !== null))
		);
	});

export type RecordLayerAnswer = z.infer<typeof recordLayerAnswer>;
export type RecordLayerState = z.infer<typeof state>;
