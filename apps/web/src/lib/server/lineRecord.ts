import type { CityId, LineId } from '../../../../../contracts/v2.ts';
import type { FrameCuts } from '#lib/site/frameState.ts';
import { getDelayDistribution, getRecordAnswer, type EnginePeriod } from './engine.ts';
import type { DateWindow } from '#lib/record/window.ts';
import { readingFilter } from './readingFilter.ts';
import {
	lineDirectionalFrequency,
	lineRecordQueries,
	lineRecordQuery,
	lineScheduleQueries,
	lineScreenQuery,
	type LineDirection,
	type LineSection,
} from './lineQuestions.ts';

export { lineRecordQueries, lineRecordQuery, type LineDirection, type LineSection };

export function lineDirection(params: URLSearchParams): LineDirection {
	const direction = params.get('direction');
	return direction === '0' || direction === '1' ? direction : null;
}

export function loadLineRecord(
	period: DateWindow,
	city: CityId,
	line: LineId,
	direction: LineDirection,
	visitorIp?: EnginePeriod['visitorIp'],
	scheduleOnly = false,
	only?: ReadonlySet<string>,
	cuts?: FrameCuts,
) {
	const scope = { ...period, ...cuts, city, ...(visitorIp ? { visitorIp } : {}) };
	const sections = (
		scheduleOnly ? Object.keys(lineScheduleQueries) : Object.keys(lineRecordQueries)
	) as LineSection[];
	const include = readingFilter(only);
	const ask = (section: LineSection) =>
		getRecordAnswer(lineScreenQuery(section, line, direction, period), scope);
	// The answer at the top of the screen reaches the engine first.
	const punctuality =
		sections.includes('punctuality') && include('punctuality')
			? getRecordAnswer(lineRecordQuery('punctuality', line, direction), scope, { lead: true })
			: null;
	const network =
		!scheduleOnly && include('network')
			? getRecordAnswer({ path: '/measure', parameters: { measure: 'on_time' } }, scope, {
					lead: true,
				})
			: null;
	return {
		period,
		city,
		line,
		direction,
		directionalFrequency:
			!direction && include('directionalFrequency')
				? getRecordAnswer(lineDirectionalFrequency(line), scope)
				: null,
		network,
		networkDaily:
			!scheduleOnly && include('networkDaily')
				? getRecordAnswer(
						{ path: '/measure', parameters: { measure: 'on_time', group: 'day' } },
						scope,
					)
				: null,
		// Never with the page: asked only when a visitor opens the threshold explorer.
		...(!scheduleOnly && only?.has('delayDistribution')
			? {
					delayDistribution: getDelayDistribution(scope, {
						line,
						...(direction ? { direction } : {}),
					}),
				}
			: {}),
		sections: sections.filter(include).map((section) => ({
			section,
			answer: section === 'punctuality' && punctuality ? punctuality : ask(section),
		})),
	};
}
