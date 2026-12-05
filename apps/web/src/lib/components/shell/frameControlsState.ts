import type { Locale } from '#lib/i18n/index.ts';
import { readMapRecordCuts } from '#lib/filters/mapReadings.ts';
import { dateRange, longDate, recordNoticeDates } from '#lib/site/presenter.ts';
import {
	RECORD_START,
	distinctRouteTypes,
	frameDateLimit,
	lineFrameView,
	mapLayerFor,
	networkRecordView,
	parseFrameDayType,
	parseFrameRouteType,
	parseFrameState,
	periodError,
	receiptFrameParams,
	recordAnswerPeriod,
	resolveCityRouteType,
	stopFrameView,
	unpublishedRecordDates,
	type FrameClock,
} from '#lib/site/frameState.ts';
import { classifyFrameRoute } from '#lib/site/routes.ts';
import { frameCopy } from './frameCopy.ts';

export { frameCopy };

export function frameControlsState(
	url: URL,
	clock: FrameClock,
	errorPage = false,
	availableRouteTypes: readonly number[] = [],
) {
	const {
		path,
		recordOnly,
		line,
		stop,
		vehicle,
		departure,
		map,
		liveOnly,
		reading,
		multiDayCutPath,
		usesFrameRecord,
	} = classifyFrameRoute(url.pathname);
	const showRail = !errorPage && !reading;
	const params =
		path === '/receipt' ? receiptFrameParams(url.searchParams, clock) : url.searchParams;
	const parsed = parseFrameState(params, clock);
	let mode = parsed.mode;
	if (recordOnly) mode = 'record';
	else if (liveOnly) mode = 'live';
	else if (line) mode = lineFrameView(url) === 'live' ? 'live' : 'record';
	else if (stop) mode = stopFrameView(url);
	else if (map) mode = mapLayerFor(url.searchParams) === 'live' ? 'live' : 'record';
	else if (path === '/network') mode = networkRecordView(url) ? 'record' : 'live';
	const usesAboutRail =
		!errorPage &&
		(multiDayCutPath ||
			vehicle ||
			path === '/alerts' ||
			path === '/status' ||
			path === '/schedule-changes' ||
			path === '/fleet-supply' ||
			path === '/blocks' ||
			(mode === 'record' && departure));
	const routeTypes = distinctRouteTypes(availableRouteTypes.map((type) => ({ type })));
	const showDayCut = !errorPage && mode === 'record' && (multiDayCutPath || vehicle || map);
	const showHourCut = !errorPage && mode === 'record' && (multiDayCutPath || map);
	const modeCutPath = multiDayCutPath && !line && !stop;
	// Live and Record both slice by vehicle type on the Overview, Network, Vehicles and Map.
	const showModeCut =
		!errorPage && routeTypes.length >= 2 && (modeCutPath || path === '/vehicles' || map);
	const mapCuts = map ? readMapRecordCuts(url.searchParams) : undefined;
	const day_type =
		parsed.day_type ?? (map ? parseFrameDayType(mapCuts?.dayType ?? null) : undefined);
	const time_band = parsed.time_band ?? mapCuts?.timeBand;
	const rawRouteType =
		parsed.route_type ??
		(map ? parseFrameRouteType(url.searchParams.get('vehicleType')) : undefined);
	const route_type = resolveCityRouteType(rawRouteType, routeTypes);
	const customHours = map && !time_band ? mapCuts?.customHours : undefined;
	const legacyMapDayType =
		map && !day_type && (mapCuts?.dayType === 'saturday' || mapCuts?.dayType === 'sunday')
			? mapCuts.dayType
			: undefined;
	const period =
		mode === 'record' && path !== '/download' && (usesFrameRecord || map)
			? recordAnswerPeriod(parsed.period, clock)
			: parsed.period;
	const start = clock.recordStart ?? RECORD_START;
	const askedFrom = url.searchParams.get('recordFrom');
	const askedTo = url.searchParams.get('recordTo');
	const askedBeforeRecord =
		askedFrom !== null &&
		askedTo !== null &&
		periodError({ from: askedFrom, to: askedTo }, frameDateLimit(clock), start) === 'beforeRecord';
	const askedAfterRecord = unpublishedRecordDates(params, clock);
	return {
		...parsed,
		day_type,
		time_band,
		route_type,
		routeTypes,
		customHours,
		legacyMapDayType,
		period,
		mode,
		showRail,
		usesAboutRail,
		showModeCut,
		showDayCut,
		showHourCut,
		// The map explains each mode itself: Record names what its layer draws. A second line
		// would push the legend down.
		showViewHint: showRail && !recordOnly && !liveOnly && !map,
		recordOnly,
		liveOnly,
		detail: line || stop,
		map,
		usesFrameRecord,
		// A link whose dates fall before the city's record is answered with other dates: say so once.
		beforeRecord:
			!errorPage && askedBeforeRecord && mode === 'record' && usesFrameRecord && parsed.period
				? { start, period: parsed.period }
				: null,
		afterRecord:
			!errorPage &&
			mode === 'record' &&
			(usesFrameRecord || map) &&
			askedAfterRecord &&
			period &&
			askedAfterRecord.from > period.to
				? { requested: askedAfterRecord, period }
				: null,
	} as const;
}

export function recordEndNotice(
	afterRecord: ReturnType<typeof frameControlsState>['afterRecord'],
	locale: Locale,
): string | null {
	if (!afterRecord) return null;
	const { requested, period } = afterRecord;
	const copy = frameCopy[locale];
	const year = period.from.slice(0, 4) !== requested.to.slice(0, 4);
	const asked = recordNoticeDates(requested, locale, year);
	const shown = recordNoticeDates(period, locale, year);
	const missing =
		requested.from === requested.to ? copy.waitingForDay(asked) : copy.waitingForDates(asked);
	const showing =
		locale === 'en'
			? frameCopy.en.showing(shown)
			: period.from === period.to
				? frameCopy.fr.showingDay(shown)
				: frameCopy.fr.showingDates(shown);
	return `${missing} ${showing}`;
}

/** The one sentence a screen shows when its link's dates fell before the record. */
export function recordStartNotice(
	beforeRecord: ReturnType<typeof frameControlsState>['beforeRecord'],
	locale: Locale,
): string | null {
	if (!beforeRecord) return null;
	const copy = frameCopy[locale];
	const { start, period } = beforeRecord;
	return [
		copy.recordStarts(longDate(start, locale)),
		period.preset === '7-days' ? copy.showingLast7 : copy.showing(dateRange(period, locale)),
	].join(' ');
}

export function framePeriodSummary(
	period: ReturnType<typeof parseFrameState>['period'],
	locale: Locale,
) {
	if (!period) return null;
	const copy = frameCopy[locale];
	const days = (Date.parse(period.to) - Date.parse(period.from)) / 86_400_000 + 1;
	// The selected preset is already highlighted above the summary, so it names no title: the rail
	// then fits a 1280x720 laptop.
	return {
		dates: dateRange(period, locale),
		duration: copy.dayCount(days),
	};
}
