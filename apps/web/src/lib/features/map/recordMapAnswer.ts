import { z } from 'zod';

const count = z.number().int().nonnegative();
export const mapRecordEvidence = z.object({
	days_measured: z.array(z.iso.date()).optional(),
	days_not_measured: z.array(z.iso.date()),
	days_not_measured_reasons: z.record(z.iso.date(), z.string()).optional(),
	days_included: z.array(z.iso.date()).optional(),
	// Late stops only: measured days too thin for a longer total. Older engines never send it.
	days_excluded_low_coverage: z.array(z.iso.date()).optional(),
	source_date: z.iso.date().optional(),
	method_version: z.string().optional(),
	cleaning_versions: z.array(count).optional(),
});

/** `/api/map-record`'s body when the Record is busy: the wait is in its `Retry-After`. */
export const MAP_RECORD_BUSY = 'busy';

export const MAP_RECORD_STATE = {
	notMeasured: 0,
	tooFew: 1,
	noLiveData: 2,
	measured: 3,
} as const;
export type MapRecordState = (typeof MAP_RECORD_STATE)[keyof typeof MAP_RECORD_STATE];
/** The unmeasured states a legend or a mark draws in grey. */
export type MapRecordUnmeasuredState = Exclude<MapRecordState, typeof MAP_RECORD_STATE.measured>;

const mapRecordStates: ReadonlySet<unknown> = new Set(Object.values(MAP_RECORD_STATE));

/** Narrows a value read off a rendered map feature to a Record state. */
export function isMapRecordState(value: unknown): value is MapRecordState {
	return mapRecordStates.has(value);
}

const columns = {
	sample: z.array(count),
	state: z.array(
		z.union([
			z.literal(MAP_RECORD_STATE.notMeasured),
			z.literal(MAP_RECORD_STATE.tooFew),
			z.literal(MAP_RECORD_STATE.noLiveData),
			z.literal(MAP_RECORD_STATE.measured),
		]),
	),
	evidence: mapRecordEvidence,
};

export const mapRecordAnswer = z
	.discriminatedUnion('measure', [
		z.object({
			...columns,
			measure: z.literal('late'),
			stop: z.array(z.string()),
			value: z.array(count.max(1000).nullable()),
		}),
		z.object({
			...columns,
			measure: z.literal('mean_time_lost'),
			direction: z.array(z.number().int().nullable()).optional(),
			lines: z.array(z.array(z.string())).optional(),
			from_stop: z.array(z.string()),
			to_stop: z.array(z.string()),
			value: z.array(z.number().nullable()),
		}),
	])
	.refine((answer) => {
		const n = answer.state.length;
		const keys =
			answer.measure === 'late'
				? [answer.stop]
				: [
						answer.from_stop,
						answer.to_stop,
						...(answer.direction ? [answer.direction] : []),
						...(answer.lines ? [answer.lines] : []),
					];
		return (
			[answer.value, answer.sample, ...keys].every((column) => column.length === n) &&
			answer.state.every(
				(state, i) => (state === MAP_RECORD_STATE.measured) === (answer.value[i] !== null),
			)
		);
	});

export type MapRecordAnswer = z.infer<typeof mapRecordAnswer>;
