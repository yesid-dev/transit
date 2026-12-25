import type { CityId, LineId } from '../../../../../contracts/v2.ts';
import type { FrameCuts } from '#lib/site/frameState.ts';
import {
	getDelayDistribution,
	getRecordAnswer,
	type EnginePeriod,
	type RecordOrder,
	type RecordQuery,
} from './engine.ts';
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
	/** Settles true once this page may draw the line; until then no question reaches the engine. */
	confirmed?: Promise<boolean>,
) {
	const scope = { ...period, ...cuts, city, ...(visitorIp ? { visitorIp } : {}) };
	const sections = (
		scheduleOnly ? Object.keys(lineScheduleQueries) : Object.keys(lineRecordQueries)
	) as LineSection[];
	const include = readingFilter(only);
	const read = <const Q extends RecordQuery>(query: Q, order?: RecordOrder) => {
		const now = () =>
			order ? getRecordAnswer(query, scope, order) : getRecordAnswer(query, scope);
		return confirmed
			? confirmed.then((shown) => (shown ? now() : ({ kind: 'unreachable' } as const)))
			: now();
	};
	const ask = (section: LineSection) => read(lineScreenQuery(section, line, direction, period));
	// The answer at the top of the screen reaches the engine first.
	const punctuality =
		sections.includes('punctuality') && include('punctuality')
			? read(lineRecordQuery('punctuality', line, direction), { lead: true })
			: null;
	const network =
		!scheduleOnly && include('network')
			? read({ path: '/measure', parameters: { measure: 'on_time' } }, { lead: true })
			: null;
	return {
		period,
		city,
		line,
		direction,
		directionalFrequency:
			!direction && include('directionalFrequency') ? read(lineDirectionalFrequency(line)) : null,
		network,
		networkDaily:
			!scheduleOnly && include('networkDaily')
				? read({ path: '/measure', parameters: { measure: 'on_time', group: 'day' } })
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
