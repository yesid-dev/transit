import type { CityId, LineId } from '../../../../../contracts/v2.ts';
import {
	rankingKinds,
	rankingMeasures,
	rankingPath,
	rankingSelection,
	canRankVehicles,
} from '#lib/features/rankings/rankingUrls.ts';
import {
	type FrameClock,
	parseFrameState,
	presetPeriod,
	recordAnswerPeriod,
} from '#lib/site/frameState.ts';
import { lineIsScheduleOnly, providerHasAlerts } from '#lib/site/providerCapabilities.ts';
import type { DateWindow } from '#lib/record/window.ts';
import {
	dataHealthQuestion,
	finderQuestion,
	finderQuestions,
	gpsIntegrityQuestion,
	mapRecordQuestion,
	measureQuestion,
	methodQuestion,
	missingDataQuestion,
	overviewRankingQuestion,
	periodQuestion,
	questionUrl,
	scheduleQuestion,
	searchIndexQuestion,
	type EngineQuestion,
} from './engineQuestion.ts';
import {
	lineDirectionalFrequency,
	lineRecordQueries,
	lineScheduleQueries,
	lineScreenQuery,
	type LineSection,
} from './lineQuestions.ts';
import {
	alertQuestions,
	dailyQuestions,
	agencyHealthQuestions,
	fleetQuestion,
	networkRecordQuestions,
	overviewSelection,
	rankingsQuery,
} from './screenQuestions.ts';

export type WarmCity = {
	id: CityId;
	timezone: string;
	inputs: Record<string, boolean>;
	record_from?: string | null;
	record_through?: string | null;
	lines_without_live_data?: NonNullable<
		Parameters<typeof lineIsScheduleOnly>[0]
	>['lines_without_live_data'];
};

export type WarmLine = { id: LineId; type?: number | null };

export function defaultPeriod(clock: FrameClock) {
	return parseFrameState(new URLSearchParams(), clock).period;
}

export function defaultCityQuestions(
	city: WarmCity,
	period: NonNullable<ReturnType<typeof defaultPeriod>>,
	dailyPeriod: DateWindow = { from: period.to, to: period.to },
) {
	const scope = { ...period, city: city.id };
	const dailyScope = { ...dailyPeriod, city: city.id };
	const tracked = providerHasAlerts(city);
	const overview = overviewSelection(scope);
	const [trend, trendPeriod] = overview.trend;
	const questions = [
		measureQuestion(...overview.punctuality),
		periodQuestion(scope, '/measure', { measure: 'delay_distribution' }),
		measureQuestion(...overview.baseline),
		measureQuestion(...overview.delivery),
		periodQuestion(trendPeriod, trend.path, trend.parameters),
		overviewRankingQuestion(...overview.lines),
		overviewRankingQuestion(...overview.stops),
		...Object.values(finderQuestions).flatMap((finder) =>
			Object.values(finder).map((parameters) => finderQuestion(parameters, scope)),
		),
		...rankingKinds
			.filter((kind) => kind !== 'vehicle' || canRankVehicles(city.inputs))
			.flatMap((kind) => {
				const selection = rankingSelection(rankingPath, new URLSearchParams({ kind }));
				const { path, parameters } = rankingsQuery(selection);
				return [
					periodQuestion(scope, path, parameters),
					...(kind === 'vehicle'
						? []
						: [periodQuestion(scope, '/measure', { measure: selection.measure })]),
				];
			}),
		...dailyQuestions(dailyScope)
			.questions.filter(({ section }) => tracked || section !== 'messages')
			.map(({ query: { path, parameters } }) => periodQuestion(dailyScope, path, parameters)),
		...(tracked ? alertQuestions(scope) : []).map(({ query: { path, parameters } }) =>
			periodQuestion(scope, path, parameters),
		),
		...Object.values(networkRecordQuestions).map((parameters) =>
			periodQuestion(scope, '/measure', parameters),
		),
		...agencyHealthQuestions().scorecard.map(({ query: { path, parameters } }) =>
			periodQuestion(scope, path, parameters),
		),
		periodQuestion(scope, '/measure', agencyHealthQuestions().accessibility),
		...(tracked ? [periodQuestion(scope, '/measure', agencyHealthQuestions().alertEffects)] : []),
		dataHealthQuestion(scope),
		missingDataQuestion(scope),
		gpsIntegrityQuestion(scope),
		periodQuestion(scope, '/measure', fleetQuestion),
		mapRecordQuestion(scope),
		mapRecordQuestion(scope, undefined, undefined, 'corridors'),
		scheduleQuestion(city.id),
		// Vehicle pages only read the saved copy of this list, so the warm-up has to keep one.
		searchIndexQuestion(city.id),
	];
	return [...new Set(questions.map(canonicalUrl))];
}

function canonicalUrl(question: EngineQuestion) {
	const url = questionUrl(question);
	url.searchParams.sort();
	return url.href;
}

const warmPresets = ['7-days', 'yesterday', '28-days', 'this-month', 'last-month'] as const;

export function extendedCityQuestions(city: WarmCity, clock: FrameClock, routes: WarmLine[]) {
	const screens = new Set<string>();
	const lines = new Set<string>();
	const periods = warmPresets.flatMap((preset) => {
		const period = recordAnswerPeriod(presetPeriod(preset, clock), clock);
		return period && clock.recordThrough && period.to <= clock.recordThrough
			? [{ preset, scope: { ...period, city: city.id } }]
			: [];
	});
	for (const { scope } of periods) {
		for (const layer of ['waits', 'clear-run', 'speed'] as const) {
			screens.add(canonicalUrl(mapRecordQuestion(scope, undefined, undefined, layer)));
		}
		for (const url of defaultCityQuestions(city, scope, scope)) screens.add(url);
		for (const kind of rankingKinds) {
			if (kind === 'vehicle' && !canRankVehicles(city.inputs)) continue;
			for (const measure of rankingMeasures[kind]) {
				const params = new URLSearchParams({ kind, measure });
				const { path, parameters } = rankingsQuery(rankingSelection(rankingPath, params));
				screens.add(canonicalUrl(periodQuestion(scope, path, parameters)));
				if (kind !== 'vehicle') {
					screens.add(canonicalUrl(periodQuestion(scope, '/measure', { measure })));
				}
			}
		}
	}
	const linePeriods = periods.filter(({ preset }) => preset === '7-days' || preset === 'yesterday');
	// Keep a line's overlapping ranges together while its daily results are still in memory.
	for (const { id, type } of routes) {
		const scheduleOnly = lineIsScheduleOnly(
			{ lines_without_live_data: city.lines_without_live_data ?? [] },
			id,
			type ?? null,
		);
		const sections = Object.keys(
			scheduleOnly ? lineScheduleQueries : lineRecordQueries,
		) as LineSection[];
		for (const { scope } of linePeriods) {
			for (const { path, parameters } of [
				...sections.map((section) => lineScreenQuery(section, id, null, scope)),
				lineDirectionalFrequency(id),
			]) {
				lines.add(canonicalUrl(periodQuestion(scope, path, parameters)));
			}
		}
	}
	return { screens: [...screens], lines: [...lines] };
}

// The Data health and How we measure screens share this city-independent request.
export const sharedDefaultQuestion = questionUrl(methodQuestion).href;
