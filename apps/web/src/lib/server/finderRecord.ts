import type { CityId } from '../../../../../contracts/v2.ts';
import { type FrameClock, parseAnswerFrameState } from '#lib/site/frameState.ts';
import { finderQuestions, type EnginePeriod } from './engineQuestion.ts';
import { getFinderSeries } from './engine.ts';
import { readingFilter } from './readingFilter.ts';

/** The Lines list's readings; with `only`, just the named readings, asked again. */
export function readLinesRecord(scope: EnginePeriod, only?: ReadonlySet<string>) {
	const include = readingFilter(only);
	return {
		punctuality: include('punctuality')
			? getFinderSeries(finderQuestions.lines.punctuality, scope)
			: undefined,
		trips: include('trips') ? getFinderSeries(finderQuestions.lines.trips, scope) : undefined,
	};
}

export function loadLinesRecord(
	url: URL,
	city: CityId,
	request: Request,
	clock: FrameClock,
	routeTypes?: readonly number[],
) {
	const { period, day_type, time_band, route_type } = parseAnswerFrameState(
		url.searchParams,
		clock,
		routeTypes,
	);
	const visitorIp = request.headers.get('cf-connecting-ip');
	// A city with no full day yet has no Record to read: the page lists its timetable's lines alone.
	if (!period || clock.noPublishedRecord) return null;
	const { punctuality, trips } = readLinesRecord({
		...period,
		city,
		visitorIp,
		day_type,
		time_band,
		route_type,
	});
	return { period, city, punctuality: punctuality!, trips: trips! };
}

export function loadStopsRecord(
	url: URL,
	city: CityId,
	request: Request,
	clock: FrameClock,
	routeTypes?: readonly number[],
) {
	const { period, day_type, time_band, route_type } = parseAnswerFrameState(
		url.searchParams,
		clock,
		routeTypes,
	);
	const visitorIp = request.headers.get('cf-connecting-ip');
	// As on /lines: a city with no full day has no Record to read, so no figures or actions.
	return period && !clock.noPublishedRecord
		? {
				period,
				city,
				punctuality: getFinderSeries(
					finderQuestions.stops.punctuality,
					{ ...period, city, visitorIp, day_type, time_band, route_type },
					request.signal,
				),
			}
		: null;
}

export type LinesRecord = NonNullable<ReturnType<typeof loadLinesRecord>>;
export type StopsRecord = NonNullable<ReturnType<typeof loadStopsRecord>>;
