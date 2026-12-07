import type { ZodType } from 'zod';
import type { RecordQuery } from './engineQuestion.ts';
import {
	delayDistribution,
	departureRanking,
	rankingAnswer,
	recordMeasure,
	recordSeries,
	vehicleDayBundle,
	type DelayDistribution,
	type DepartureRanking,
	type RankingAnswer,
	type RecordAnswer,
	type RecordMeasure,
	type RecordSeries,
} from './engineSchemas.ts';

/**
 * What a Record question answers, read from its parameters the way answerSchema reads them at run
 * time: a ranking (of departures when it ranks them), a delay distribution, a series when it asks
 * for a group, or one figure for each measure. Only /ranking questions name a `kind`, as the
 * Question catalogue declares. A question whose parameters are known only as strings answers any
 * form, so its reader tells them apart by `form`; a union of known questions answers the union
 * of their answers.
 */
export type AnswerFor<Q extends RecordQuery> = AnswerTo<Q['parameters']>;

/** The measure a question names, or `string` when it names one only at run time. */
export type MeasureOf<P> = P extends { measure: infer M extends string } ? M : string;

type AnswerTo<P> = P extends unknown
	? string extends keyof P
		? RecordAnswer
		: P extends { kind: string }
			? RankingFor<P>
			: MeasureFor<P>
	: never;
type RankingFor<P> = P extends { kind: 'departure' }
	? DepartureRanking
	: P extends { kind: 'line' | 'stop' }
		? RankingAnswer
		: RankingAnswer | DepartureRanking;
type MeasureFor<P> = P extends { measure: 'delay_distribution' }
	? DelayDistribution
	: P extends { group: string }
		? RecordSeries<MeasureOf<P>>
		: 'group' extends keyof P
			? RecordSeries<MeasureOf<P>> | RecordMeasure<MeasureOf<P>>
			: RecordMeasure<MeasureOf<P>>;

// The schemas check every name a figure carries is a number or null; the names themselves are
// what the measure's family declares in the Engine's Answer contract, which answerContract.test.ts
// keeps equal to measureFamilies.ts. These are the only places the keyed types are asserted.

/** The schema of one figure for each measure asked, keyed by what `M` declares. */
export function measureSchema<M extends string>() {
	return recordMeasure as unknown as ZodType<RecordMeasure<M>>;
}

/** The schema of a series of `M`, its cells keyed by what `M` declares. */
export function seriesSchema<M extends string>() {
	return recordSeries as unknown as ZodType<RecordSeries<M>>;
}

/** A vehicle's days in service, with its whole-period figure when the Engine bundles it. */
export function vehicleDaysSchema() {
	return vehicleDayBundle as unknown as ZodType<
		RecordSeries<'vehicles'> & { overall?: RecordMeasure<'vehicles'> }
	>;
}

/** The schema that reads what a Record question answers. */
export function answerSchema<const Q extends RecordQuery>({ path, parameters }: Q) {
	const schema: ZodType<RecordAnswer> =
		path === '/ranking'
			? parameters.kind === 'departure'
				? departureRanking
				: rankingAnswer
			: parameters.measure === 'delay_distribution'
				? delayDistribution
				: parameters.group
					? recordSeries
					: recordMeasure;
	return schema as ZodType<AnswerFor<Q>>;
}
