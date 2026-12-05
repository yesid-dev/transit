import type { ZodType } from 'zod';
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
	type EnginePeriod,
	type FinderQuestionParameters,
	type RecordQuery,
} from './engineQuestion.ts';
import {
	blockShifts,
	dataHealth,
	delayDistribution,
	departureRanking,
	finderSeries,
	fleetSupply,
	gpsIntegrity,
	healthResponseSchema,
	measureAnswer,
	methodCatalog,
	missingData,
	rankingAnswer,
	rankingsRecord,
	recordMeasure,
	recordSeries,
	scheduleDiff,
	scorecardAnswer,
	vehicleDayBundle,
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
	type RecordMeasure,
	type RecordSeries,
	type ScheduleDiff,
	type ScorecardAnswer,
	type TableHealth,
} from './engineSchemas.ts';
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

export type { EnginePeriod, RecordQuery } from './engineQuestion.ts';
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
	RecordMeasure,
	RecordSeries,
	ScheduleDiff,
	ScorecardAnswer,
	TableHealth,
};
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
	city: string,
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

export function getRecordAnswer(
	{ path, parameters }: RecordQuery,
	period: EnginePeriod,
	order?: RecordOrder,
) {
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
	return periodQuery(path, period, parameters, schema, undefined, order);
}

/** One /measure answer without a group, with its counts by name. */
export function getRecordMeasure(parameters: Record<string, string>, period: EnginePeriod) {
	return periodQuery('/measure', period, parameters, recordMeasure);
}

/** One grouped /measure answer: a cell for each key. */
export function getRecordSeries(parameters: Record<string, string>, period: EnginePeriod) {
	return periodQuery('/measure', period, parameters, recordSeries);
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

export function getVehicleDayAnswers(vehicle: string, period: EnginePeriod) {
	const parameters = { measure: 'vehicles', vehicle };
	const grouped = { ...parameters, group: 'day' };
	const bundle = periodQuery(
		'/measure',
		period,
		{ ...grouped, include_overall: '1' },
		vehicleDayBundle,
	);
	const split = (daily: boolean): Promise<EngineResult<RecordAnswer>> =>
		bundle.then((result) => {
			if (result.kind === 'answer' && result.answer.overall) {
				const { overall, ...days } = result.answer;
				return { ...result, answer: daily ? days : overall };
			}
			if (result.kind === 'answer' || (result.kind === 'unreachable' && result.status === 400))
				return getRecordAnswer(
					{ path: '/measure', parameters: daily ? grouped : parameters },
					period,
				);
			return result;
		});
	return { service: split(false), days: split(true) };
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
	city: string,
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
	city: string,
	before: string,
	after: string,
	options: { line?: string; direction?: '0' | '1'; visitorIp?: string | null } = {},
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
	city: string,
	before: string,
	after: string,
	lang: 'en' | 'fr',
	options: { line?: string; direction?: '0' | '1'; visitorIp?: string | null } = {},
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

export function getSearchIndex(city: string, visitorIp?: string | null, signal?: AbortSignal) {
	return query(cityQuestion(city, '/search-index'), searchIndexSchema, visitorIp, false, signal);
}

export function getCachedVehicleIndex(
	city: string,
	visitorIp?: string | null,
	signal?: AbortSignal,
) {
	const question = cityQuestion(city, '/search-index');
	question.parameters.cache = 'only';
	return query(question, vehicleIndexSchema, visitorIp, false, signal);
}

export function getBlockShifts(
	city: string,
	date: string,
	selector: { block?: string; vehicle?: string; line?: string; visitorIp?: string | null },
	signal?: AbortSignal,
) {
	return recordQuery(blocksQuestion(city, date, selector), blockShifts, selector.visitorIp, signal);
}

export async function getBlockShiftsCsv(
	city: string,
	date: string,
	lang: 'en' | 'fr',
	selector: { block?: string; vehicle?: string; line?: string; visitorIp?: string | null },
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
	city: string,
	date: string,
	options: { step?: 15 | 60; visitorIp?: string | null } = {},
	signal?: AbortSignal,
) {
	return recordQuery(
		fleetSupplyQuestion(city, date, options.step ?? 60),
		fleetSupply,
		options.visitorIp,
		signal,
	);
}

export async function getFleetSupplyCsv(
	city: string,
	date: string,
	lang: 'en' | 'fr',
	options: { step?: 15 | 60; visitorIp?: string | null } = {},
	signal?: AbortSignal,
) {
	const question = fleetSupplyQuestion(city, date, options.step ?? 60);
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

export function getScheduleEdition(city: string, visitorIp?: string | null, signal?: AbortSignal) {
	return cachedScheduleEdition(city, visitorIp, signal);
}

export async function getScheduleMap(
	city: string,
	lines: readonly string[],
	visitorIp?: string | null,
) {
	const question = cityQuestion(city, '/schedule-map');
	const signal = AbortSignal.timeout(ENGINE_TIMEOUT_MS);
	try {
		let response = await engineFetch(
			{ ...question, parameters: { lines: JSON.stringify(lines) } },
			signal,
			visitorIp,
		);
		// Older engines may reject or ignore the line cut during rollout.
		if (response?.status === 400) response = await engineFetch(question, signal, visitorIp);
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
