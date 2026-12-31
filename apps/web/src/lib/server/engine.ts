import type { CityId, LineId, VehicleId } from '../../../../../contracts/v2.ts';
import type { FleetSupplyStep } from '#lib/engine/questionCatalogue.ts';
import type { CaptureScope } from '#lib/live/captureSnapshot.ts';
import {
	FeedValidationResponseSchema,
	type FeedValidationReport,
} from '#lib/schemas/feed_validation.ts';
import { scheduleMapSchema, searchIndexSchema } from '#lib/search/searchIndex.ts';
import {
	blocksQuestion,
	cityQuestion,
	dataHealthQuestion,
	finderQuestion,
	fleetSupplyQuestion,
	gpsIntegrityQuestion,
	measureQuestion,
	methodQuestion,
	missingDataQuestion,
	overviewRankingQuestion,
	periodQuestion,
	scheduleDiffQuestion,
	type BlocksSelector,
	type EnginePeriod,
	type FinderQuestionParameters,
	type RecordQuery,
	searchIndexQuestion,
} from './engineQuestion.ts';
import {
	blockShifts,
	dataHealth,
	delayDistribution,
	finderSeries,
	fleetSupply,
	gpsIntegrity,
	healthResponseSchema,
	measureAnswer,
	methodCatalog,
	missingData,
	rankingAnswer,
	rankingsRecord,
	scheduleDiff,
	scorecardAnswer,
	vehicleIndexSchema,
	type BlockShifts,
	type DataHealthAnswer,
	type DelayDistribution,
	type DepartureRanking,
	type FinderCell,
	type FinderSeries,
	type FleetSupply,
	type GpsIntegrityAnswer,
	type GpsIntegrityExample,
	type HoursCovered,
	type MeasureAnswer,
	type MethodEntry,
	type MissingDataAnswer,
	type RankingAnswer,
	type RankingsRecord,
	type RecordAnswer,
	type RecordCell,
	type RecordEvidence,
	type RecordForm,
	type RecordMeasure,
	type RecordSeries,
	type ScheduleDiff,
	type ScorecardAnswer,
	type TableHealth,
} from './engineSchemas.ts';
import {
	answerSchema,
	measureSchema,
	seriesSchema,
	vehicleDaysSchema,
	type MeasureOf,
} from './recordAnswer.ts';
import {
	ENGINE_TIMEOUT_MS,
	engineFetch,
	periodQuery,
	query,
	recordQuery,
	type EngineResult,
	type RecordOrder,
} from './engineTransport.ts';
import { cachedCityCatalog, cachedScheduleEdition } from './timetable.ts';

export type { BlocksSelector, EnginePeriod, RecordQuery } from './engineQuestion.ts';
export type {
	BlockShifts,
	DataHealthAnswer,
	DelayDistribution,
	DepartureRanking,
	FinderCell,
	FinderSeries,
	FleetSupply,
	GpsIntegrityAnswer,
	GpsIntegrityExample,
	HoursCovered,
	MeasureAnswer,
	MethodEntry,
	MissingDataAnswer,
	RankingAnswer,
	RankingsRecord,
	RecordAnswer,
	RecordCell,
	RecordEvidence,
	RecordForm,
	RecordMeasure,
	RecordSeries,
	ScheduleDiff,
	ScorecardAnswer,
	TableHealth,
};
export type { AnswerFor, MeasureOf } from './recordAnswer.ts';
export { ENGINE_TIMEOUT_MS, query, type EngineResult, type RecordOrder };

export async function getEngineHealth() {
	const unavailable = { proxy: 'unavailable', engine: 'unknown' } as const;
	const signal = AbortSignal.timeout(3_000);
	try {
		const response = await engineFetch({ path: '/health', parameters: {} }, signal);
		if (!response) return { proxy: 'unconfigured', engine: 'unknown' } as const;
		if (response.status !== 200 && response.status !== 503) return unavailable;
		const result = healthResponseSchema.safeParse(await response.json());
		if (!result.success || (result.data.engine === 'ok') !== response.ok) return unavailable;
		return { proxy: 'ok', engine: result.data.engine } as const;
	} catch {
		return unavailable;
	}
}

export async function getCaptureResponse(
	city: CityId,
	requestSignal: AbortSignal,
	visitorIp?: string | null,
	scope?: CaptureScope,
) {
	const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(ENGINE_TIMEOUT_MS)]);
	const question = cityQuestion(city, scope ? '/live-trips' : '/live');
	if (scope) question.parameters[scope.kind] = scope.id;
	return engineFetch(question, signal, visitorIp);
}

export function getMeasure(measure: MeasureAnswer['measure'], period: EnginePeriod) {
	return recordQuery(measureQuestion(measure, period), measureAnswer, period.visitorIp);
}

export function getRanking(kind: RankingAnswer['kind'], period: EnginePeriod) {
	return recordQuery(overviewRankingQuestion(kind, period), rankingAnswer, period.visitorIp);
}

export function getRankingsRecord(parameters: Record<string, string>, period: EnginePeriod) {
	return periodQuery('/ranking', period, parameters, rankingsRecord);
}

/** Asks a Record question; the answer's type follows from the question's parameters. */
export function getRecordAnswer<const Q extends RecordQuery>(
	query: Q,
	period: EnginePeriod,
	order?: RecordOrder,
	signal?: AbortSignal,
) {
	return periodQuery(query.path, period, query.parameters, answerSchema(query), signal, order);
}

/** One /measure answer without a group, with its counts by name. */
export function getRecordMeasure<const P extends Record<string, string>>(
	parameters: P,
	period: EnginePeriod,
) {
	return periodQuery('/measure', period, parameters, measureSchema<MeasureOf<P>>());
}

/** One grouped /measure answer: a cell for each key. */
export function getRecordSeries<const P extends Record<string, string>>(
	parameters: P,
	period: EnginePeriod,
) {
	return periodQuery('/measure', period, parameters, seriesSchema<MeasureOf<P>>());
}

type DelayDistributionCuts = Partial<
	Record<'line' | 'direction' | 'stop' | 'hour' | 'day_type' | 'departure', string>
>;

export function getDelayDistribution(period: EnginePeriod, cuts: DelayDistributionCuts = {}) {
	return periodQuery(
		'/measure',
		period,
		{ ...cuts, measure: 'delay_distribution' },
		delayDistribution,
	);
}

export function getVehicleDayAnswers(vehicle: VehicleId, period: EnginePeriod) {
	const parameters = { measure: 'vehicles', vehicle } as const;
	const grouped = { ...parameters, group: 'day' } as const;
	const bundle = periodQuery(
		'/measure',
		period,
		{ ...grouped, include_overall: '1' },
		vehicleDaysSchema(),
	);
	// An Engine that does not bundle the whole period's figure is asked for each part on its own.
	const service = bundle.then((result) => {
		if (result.kind === 'answer' && result.answer.overall)
			return { ...result, answer: result.answer.overall };
		if (result.kind === 'answer' || (result.kind === 'unreachable' && result.status === 400))
			return getRecordAnswer({ path: '/measure', parameters }, period);
		return result;
	});
	const days = bundle.then((result) => {
		if (result.kind === 'answer' && result.answer.overall) {
			const { overall: _, ...days } = result.answer;
			return { ...result, answer: days };
		}
		if (result.kind === 'answer' || (result.kind === 'unreachable' && result.status === 400))
			return getRecordAnswer({ path: '/measure', parameters: grouped }, period);
		return result;
	});
	return { service, days };
}

export function getScorecardAnswer({ path, parameters }: RecordQuery, period: EnginePeriod) {
	return periodQuery(path, period, parameters, scorecardAnswer);
}

export function getFinderSeries(
	parameters: FinderQuestionParameters,
	period: EnginePeriod,
	signal?: AbortSignal,
) {
	return recordQuery(finderQuestion(parameters, period), finderSeries, period.visitorIp, signal);
}

export async function getRecordCsv(
	{ path, parameters }: RecordQuery,
	period: EnginePeriod,
	lang: 'en' | 'fr',
	requestSignal?: AbortSignal,
) {
	const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
	return engineFetch(
		periodQuestion(period, path, { ...parameters, format: 'csv', lang }),
		requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout,
		period.visitorIp,
	);
}

export function getMethodCatalog(visitorIp?: string | null) {
	return query(methodQuestion, methodCatalog, visitorIp);
}

export function getRecordDataHealth(period: EnginePeriod) {
	return recordQuery(dataHealthQuestion(period), dataHealth, period.visitorIp);
}

/**
 * A city's published feed audit. It is null until one is published, and also whenever the engine
 * cannot answer (an engine that does not know the question yet, a busy one, an unreadable audit):
 * the audit is an extra card, so its absence never fails the page that asks for it.
 */
export async function getFeedValidation(
	city: CityId,
	visitorIp?: string | null,
	signal?: AbortSignal,
): Promise<FeedValidationReport | null> {
	const result = await query(
		cityQuestion(city, '/feed-validation'),
		FeedValidationResponseSchema,
		visitorIp,
		false,
		signal,
	);
	if (result.kind !== 'answer' || result.answer.city !== city) return null;
	return result.answer.validation;
}

export function getMissingData(period: EnginePeriod) {
	return recordQuery(missingDataQuestion(period), missingData, period.visitorIp);
}

export function getGpsIntegrity(period: EnginePeriod) {
	return recordQuery(gpsIntegrityQuestion(period), gpsIntegrity, period.visitorIp);
}

export function getScheduleDiff(
	city: CityId,
	before: string,
	after: string,
	options: { line?: LineId; direction?: '0' | '1'; visitorIp?: string | null } = {},
	signal?: AbortSignal,
) {
	return recordQuery(
		scheduleDiffQuestion(city, before, after, {
			line: options.line,
			direction: options.direction,
		}),
		scheduleDiff,
		options.visitorIp,
		signal,
	);
}

export async function getScheduleDiffCsv(
	city: CityId,
	before: string,
	after: string,
	lang: 'en' | 'fr',
	options: { line?: LineId; direction?: '0' | '1'; visitorIp?: string | null } = {},
	requestSignal?: AbortSignal,
) {
	const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
	return engineFetch(
		scheduleDiffQuestion(city, before, after, {
			line: options.line,
			direction: options.direction,
			format: 'csv',
			lang,
		}),
		requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout,
		options.visitorIp,
	);
}

export function getSearchIndex(city: CityId, visitorIp?: string | null, signal?: AbortSignal) {
	return query(searchIndexQuestion(city), searchIndexSchema, visitorIp, false, signal);
}

export function getCachedVehicleIndex(
	city: CityId,
	visitorIp?: string | null,
	signal?: AbortSignal,
) {
	const question = searchIndexQuestion(city);
	question.parameters.cache = 'only';
	return query(question, vehicleIndexSchema, visitorIp, false, signal);
}

export function getBlockShifts(
	city: CityId,
	date: string,
	selector: BlocksSelector & { visitorIp?: string | null },
	signal?: AbortSignal,
) {
	return recordQuery(blocksQuestion(city, date, selector), blockShifts, selector.visitorIp, signal);
}

export async function getBlockShiftsCsv(
	city: CityId,
	date: string,
	lang: 'en' | 'fr',
	selector: BlocksSelector & { visitorIp?: string | null },
	signal?: AbortSignal,
) {
	const question = blocksQuestion(city, date, selector);
	const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
	return engineFetch(
		{ ...question, parameters: { ...question.parameters, format: 'csv', lang } },
		signal ? AbortSignal.any([timeout, signal]) : timeout,
		selector.visitorIp,
	);
}

export function getFleetSupply(
	city: CityId,
	date: string,
	options: { step?: FleetSupplyStep; visitorIp?: string | null } = {},
	signal?: AbortSignal,
) {
	return recordQuery(
		fleetSupplyQuestion(city, date, options.step),
		fleetSupply,
		options.visitorIp,
		signal,
	);
}

export async function getFleetSupplyCsv(
	city: CityId,
	date: string,
	lang: 'en' | 'fr',
	options: { step?: FleetSupplyStep; visitorIp?: string | null } = {},
	signal?: AbortSignal,
) {
	const question = fleetSupplyQuestion(city, date, options.step);
	const timeout = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
	return engineFetch(
		{ ...question, parameters: { ...question.parameters, format: 'csv', lang } },
		signal ? AbortSignal.any([timeout, signal]) : timeout,
		options.visitorIp,
	);
}

export function getCityCatalog(visitorIp?: string | null) {
	return cachedCityCatalog(visitorIp);
}

export function getScheduleEdition(city: CityId, visitorIp?: string | null, signal?: AbortSignal) {
	return cachedScheduleEdition(city, visitorIp, signal);
}

export async function getScheduleMap(
	city: CityId,
	lines: readonly LineId[],
	visitorIp?: string | null,
) {
	const question = cityQuestion(city, '/schedule-map');
	const signal = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
	try {
		// The proxy asks an Engine without the line cut for every shape, so keep only those asked.
		const response = await engineFetch(
			{ ...question, parameters: { lines: JSON.stringify(lines) } },
			signal,
			visitorIp,
		);
		if (!response?.ok) return null;
		const { schedule } = (await response.json()) as {
			schedule?: { date: unknown; route_shapes: Record<string, unknown> };
		};
		if (!schedule?.route_shapes) return null;
		const route_shapes = Object.fromEntries(
			lines
				.filter((line) => Object.hasOwn(schedule.route_shapes, line))
				.map((line) => [line, schedule.route_shapes[line]]),
		);
		const result = scheduleMapSchema.safeParse({ schedule: { date: schedule.date, route_shapes } });
		return result.success ? result.data.schedule : null;
	} catch {
		return null;
	}
}
