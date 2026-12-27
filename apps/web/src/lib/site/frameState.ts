import { providerLocalDateKey } from '#lib/utils/serviceDate.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { DateWindow } from '#lib/record/window.ts';

export const RECORD_START = '2026-10-13';
export const MAX_RECORD_DAYS = 400;
export const PRESETS = [
	'yesterday',
	'7-days',
	'28-days',
	'this-month',
	'last-month',
	'12-months',
] as const;
export type Preset = (typeof PRESETS)[number];
export type FrameMode = 'live' | 'record';
export type PeriodError = 'invalidDate' | 'reversed' | 'beforeRecord' | 'future' | 'tooLong';
export const FRAME_DAY_TYPES = ['weekday', 'weekend'] as const;
export type FrameDayType = (typeof FRAME_DAY_TYPES)[number];
export const FRAME_TIME_BANDS = ['morning', 'midday', 'afternoon', 'evening', 'overnight'] as const;
export type FrameTimeBand = (typeof FRAME_TIME_BANDS)[number];
export const FRAME_ROUTE_TYPES = [0, 1, 2, 3, 4, 5, 6, 7, 11, 12, 1501] as const;
export type FrameRouteType = (typeof FRAME_ROUTE_TYPES)[number];
export const CANONICAL_ROUTE_TYPE_ORDER = [3, 1, 0, 2, 4, 11, 5, 6, 7, 12, 1501] as const;

export interface FrameCuts {
	day_type?: FrameDayType;
	time_band?: FrameTimeBand;
	route_type?: number;
}

interface FramePeriod extends DateWindow {
	preset: Preset | null;
}

interface FrameState extends FrameCuts {
	mode: FrameMode;
	period: FramePeriod | null;
}

const KEYS = [
	'frameMode',
	'period',
	'recordFrom',
	'recordTo',
	'day_type',
	'time_band',
	'route_type',
] as const;
const HOUR_BAND_ALIASES: Record<string, FrameTimeBand> = {
	'06-09': 'morning',
	'09-15': 'midday',
	'15-19': 'afternoon',
	'19-24': 'evening',
	'00-06': 'overnight',
};

/** Name the view an address opens, leaving the rest of its query as it is. */
export function setFrameMode(params: URLSearchParams, mode: FrameMode): void {
	params.set('frameMode', mode);
}

/** True only when the address asks for Live now. Screens decide what any other address shows. */
export function asksForLive(params: Pick<URLSearchParams, 'get'>): boolean {
	return params.get('frameMode') === 'live';
}

/** True when the address names a view at all, even one Transit does not know. */
export function namesFrameMode(params: Pick<URLSearchParams, 'has'>): boolean {
	return params.has('frameMode');
}

export function parseFrameDayType(value: string | null): FrameDayType | undefined {
	return FRAME_DAY_TYPES.find((option) => option === value);
}

export function parseFrameTimeBand(params: URLSearchParams): FrameTimeBand | undefined {
	for (const key of ['time_band', 'time', 'hour'] as const) {
		const raw = params.get(key);
		if (!raw) continue;
		const exact = FRAME_TIME_BANDS.find((band) => band === raw);
		if (exact) return exact;
		const alias = Object.hasOwn(HOUR_BAND_ALIASES, raw) ? HOUR_BAND_ALIASES[raw] : undefined;
		if (alias) return alias;
	}
	return undefined;
}

export function parseFrameRouteType(value: string | null): number | undefined {
	if (value === null || !/^\d{1,4}$/u.test(value)) return undefined;
	const parsed = Number(value);
	return FRAME_ROUTE_TYPES.includes(parsed as FrameRouteType) ? parsed : undefined;
}

export function distinctRouteTypes(
	routes: readonly { type?: number | null }[] | null | undefined,
): number[] {
	if (!routes?.length) return [];
	const seen = new Set<number>();
	for (const route of routes) {
		const type = route.type;
		if (typeof type === 'number' && FRAME_ROUTE_TYPES.includes(type as FrameRouteType)) {
			seen.add(type);
		}
	}
	return [...seen].sort((a, b) => {
		const ai = CANONICAL_ROUTE_TYPE_ORDER.indexOf(a as FrameRouteType);
		const bi = CANONICAL_ROUTE_TYPE_ORDER.indexOf(b as FrameRouteType);
		if (ai !== -1 && bi !== -1) return ai - bi;
		if (ai !== -1) return -1;
		if (bi !== -1) return 1;
		return a - b;
	});
}

export function resolveCityRouteType(
	routeType: number | undefined,
	routeTypes: readonly number[] | null | undefined,
): number | undefined {
	if (routeType === undefined || !routeTypes || routeTypes.length < 2) return undefined;
	return routeTypes.includes(routeType) ? routeType : undefined;
}

export function parseFrameCuts(
	params: URLSearchParams,
	routeTypes?: readonly number[] | null,
): FrameCuts {
	const day_type = parseFrameDayType(params.get('day_type'));
	const time_band = parseFrameTimeBand(params);
	const parsedRouteType = parseFrameRouteType(params.get('route_type'));
	const route_type =
		routeTypes === undefined ? parsedRouteType : resolveCityRouteType(parsedRouteType, routeTypes);
	return {
		...(day_type ? { day_type } : {}),
		...(time_band ? { time_band } : {}),
		...(route_type !== undefined ? { route_type } : {}),
	};
}
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const chosenPreset = (params: URLSearchParams) =>
	PRESETS.find((option) => option === params.get('period'));

type FrameProvider =
	| Pick<PublicCity, 'timezone' | 'record_through' | 'record_from'>
	| null
	| undefined;

export interface FrameClock {
	today: string;
	recordThrough: string | null;
	/** First day of this city's record; RECORD_START when it declares none. */
	recordStart?: string;
	/** True only when the catalog explicitly reports `record_through: null` (no closed day yet). */
	noPublishedRecord?: boolean;
}

/** A city's record starts on its declared first day, never before the site's record. */
export function recordStart(provider?: Pick<PublicCity, 'record_from'> | null): string {
	const declared = provider?.record_from;
	return declared && isDay(declared) && declared > RECORD_START ? declared : RECORD_START;
}

export function frameClock(provider: FrameProvider, now = new Date()): FrameClock {
	return {
		today: providerLocalDateKey(now.toISOString(), provider?.timezone)!,
		recordThrough: provider?.record_through ?? null,
		recordStart: recordStart(provider),
		noPublishedRecord: provider?.record_through === null,
	};
}

/**
 * The clock's time after a new look at the screen: `next` only when the city's local day has
 * changed. Within the same day the frame stays as it is, so a focus never rebuilds it.
 */
export function clockOnFocus(provider: FrameProvider, current: Date, next = new Date()): Date {
	return frameClock(provider, next).today === frameClock(provider, current).today ? current : next;
}

const shiftDay = (day: string, offset: number) =>
	isoDay(new Date(Date.parse(day) + offset * 86_400_000));
const minDay = (a: string, b: string) => (a < b ? a : b);

function lastBuiltDay({ today, recordThrough }: FrameClock) {
	return recordThrough && isDay(recordThrough) ? minDay(recordThrough, shiftDay(today, -1)) : null;
}

export function frameDateLimit({ today, recordThrough }: FrameClock) {
	return recordThrough ? shiftDay(today, -1) : today;
}

export function recordPickerDateLimit(clock: FrameClock) {
	return lastBuiltDay(clock) ?? frameDateLimit(clock);
}

function isDay(key: string): boolean {
	const date = new Date(key + 'T00:00:00Z');
	return Number.isFinite(date.getTime()) && isoDay(date) === key;
}

export function periodError(
	{ from, to }: DateWindow,
	today: string,
	start: string = RECORD_START,
): PeriodError | null {
	if (!isDay(from) || !isDay(to)) return 'invalidDate';
	if (from > to) return 'reversed';
	if (from < start) return 'beforeRecord';
	if (to > today) return 'future';
	if (Date.parse(to) - Date.parse(from) >= MAX_RECORD_DAYS * 86_400_000) return 'tooLong';
	return null;
}

export function presetPeriod(preset: Preset, clock: FrameClock): FramePeriod | null {
	const { today, recordStart: start = RECORD_START } = clock;
	const date = new Date(today + 'T00:00:00Z');
	const yesterday = shiftDay(today, -1);
	const through = lastBuiltDay(clock);
	const end = through ?? yesterday;
	const yearEnd = through ? new Date(shiftDay(through, 1) + 'T00:00:00Z') : date;
	const monthStart = (offset: number) =>
		isoDay(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1)));
	const lastDayOfPreviousMonth = isoDay(
		new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 0)),
	);
	const year = yearEnd.getUTCFullYear() - 1;
	const month = yearEnd.getUTCMonth();
	const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
	const lastYear = isoDay(
		new Date(Date.UTC(year, month, Math.min(yearEnd.getUTCDate(), daysInMonth))),
	);
	const periods = {
		yesterday: { from: yesterday, to: yesterday },
		'7-days': { from: shiftDay(end, -6), to: end },
		'28-days': { from: shiftDay(end, -27), to: end },
		'this-month': { from: monthStart(0), to: through ?? today },
		'last-month': {
			from: monthStart(-1),
			to: through ? minDay(lastDayOfPreviousMonth, through) : lastDayOfPreviousMonth,
		},
		'12-months': { from: lastYear, to: end },
	};
	const period = { ...periods[preset], preset };
	// Calendar presets start at the city's first day; a rolling one must fit inside its record.
	if (
		(preset === 'this-month' || preset === 'last-month' || preset === '12-months') &&
		period.from < start
	)
		period.from = start;
	return periodError(period, today, start) ? null : period;
}

/**
 * The first day a link asks for, moved to the city's first day when the link starts before it and
 * ends inside the record: the days both share are shown. A link that ends before the record, or in
 * a city without a complete day yet, keeps its dates, so `periodError` still turns it away.
 */
function firstRecordedDay({ from, to }: DateWindow, clock: FrameClock): string {
	const { recordStart: start = RECORD_START, noPublishedRecord } = clock;
	const shared = !noPublishedRecord && isDay(from) && isDay(to) && from < start && start <= to;
	return shared ? start : from;
}

export function parseFrameState(params: URLSearchParams, clock: FrameClock): FrameState {
	const mode = params.get('frameMode') === 'live' ? 'live' : 'record';
	const cuts = parseFrameCuts(params);
	const requested = chosenPreset(params);
	const to = params.get('recordTo') ?? '';
	const asked = params.get('recordFrom') ?? '';
	const from = firstRecordedDay({ from: asked, to }, clock);
	const covers = (option: Preset) => {
		const choice = presetPeriod(option, clock);
		return choice?.from === from && choice.to === to;
	};
	// Moved dates keep the link's preset only when they are exactly that preset in this city.
	const preset =
		requested && (from === asked || covers(requested)) ? requested : PRESETS.find(covers);
	const period = { preset: preset ?? null, from, to };
	if (
		!periodError(period, frameDateLimit(clock), clock.recordStart) &&
		(!unpublishedRecordDates(params, clock) || unpublishedYesterday(period, clock))
	)
		return { mode, period, ...cuts };
	return {
		mode,
		period:
			(!from && !to && requested ? presetPeriod(requested, clock) : null) ??
			presetPeriod('7-days', clock) ??
			presetPeriod(clock.recordThrough ? '12-months' : 'yesterday', clock),
		...cuts,
	};
}

export function unpublishedRecordDates(
	params: URLSearchParams,
	clock: FrameClock,
): DateWindow | null {
	const through = lastBuiltDay(clock);
	const period = { from: params.get('recordFrom') ?? '', to: params.get('recordTo') ?? '' };
	return through && period.from > through && !periodError(period, '9999-12-31', clock.recordStart)
		? period
		: null;
}

function unpublishedYesterday(period: FrameState['period'], { recordThrough }: FrameClock) {
	return recordThrough &&
		period?.preset === 'yesterday' &&
		period.from === period.to &&
		period.to > recordThrough
		? period.to
		: null;
}

/** Record readings keep Yesterday selected while showing the latest available day. */
export function recordAnswerPeriod(period: FrameState['period'], clock: FrameClock) {
	const through = lastBuiltDay(clock);
	return period && through && unpublishedYesterday(period, clock)
		? { ...period, from: through, to: through }
		: period;
}

/**
 * The menu's Daily report opens one day, never a week: the day already in view, or else
 * Yesterday. Until Yesterday is built, the report answers with the last built day and says so.
 */
export function dailyReportPeriod(
	period: FrameState['period'],
	clock: FrameClock,
): FramePeriod | null {
	if (period && period.from === period.to) return period;
	const yesterday = presetPeriod('yesterday', clock);
	if (yesterday) return yesterday;
	const through = lastBuiltDay(clock);
	return through ? { from: through, to: through, preset: null } : null;
}

export function receiptFrameParams(params: URLSearchParams, clock: FrameClock) {
	const date = params.get('date');
	if (!date || params.has('recordFrom')) return params;
	const legacy = new URLSearchParams({ recordFrom: date, recordTo: date });
	return unpublishedRecordDates(legacy, clock) ? legacy : params;
}

export function parseAnswerFrameState(
	params: URLSearchParams,
	clock: FrameClock,
	routeTypes?: readonly number[] | null,
): FrameState {
	const frame = parseFrameState(params, clock);
	const route_type =
		routeTypes === undefined
			? frame.route_type
			: resolveCityRouteType(frame.route_type, routeTypes);
	return {
		...frame,
		...(route_type !== undefined ? { route_type } : { route_type: undefined }),
		period: recordAnswerPeriod(frame.period, clock),
	};
}

/** Keep the frame separate from the date, mode and range filters on existing pages. */
export function carryFrameState(href: string, source: URL): string {
	const target = new URL(href, source);
	for (const key of KEYS) {
		const value = source.searchParams.get(key);
		if (value !== null) target.searchParams.set(key, value);
	}
	if (!target.searchParams.has('time_band')) {
		const normalized = parseFrameTimeBand(source.searchParams);
		if (normalized) target.searchParams.set('time_band', normalized);
	}
	if (!target.searchParams.has('route_type')) {
		const normalized = parseFrameRouteType(source.searchParams.get('vehicleType'));
		if (normalized !== undefined) target.searchParams.set('route_type', String(normalized));
	}
	return target.pathname + target.search + target.hash;
}

export function frameHref(
	url: URL,
	state: Omit<FrameState, 'day_type' | 'time_band' | 'route_type'> & {
		day_type?: FrameDayType | '';
		time_band?: FrameTimeBand | '';
		route_type?: number | '';
	},
): string {
	const { mode, period } = state;
	const target = new URL(url);
	const sameDates =
		period?.from === target.searchParams.get('recordFrom') &&
		period?.to === target.searchParams.get('recordTo');
	const preset = period?.preset ?? (sameDates ? chosenPreset(target.searchParams) : undefined);
	target.searchParams.set('frameMode', mode);
	for (const key of ['period', 'recordFrom', 'recordTo'] as const) target.searchParams.delete(key);
	if (period) {
		if (preset) target.searchParams.set('period', preset);
		target.searchParams.set('recordFrom', period.from);
		target.searchParams.set('recordTo', period.to);
	}
	if ('day_type' in state) {
		if (state.day_type) target.searchParams.set('day_type', state.day_type);
		else target.searchParams.delete('day_type');
	}
	if ('time_band' in state) {
		target.searchParams.delete('time');
		target.searchParams.delete('hour');
		if (state.time_band) target.searchParams.set('time_band', state.time_band);
		else target.searchParams.delete('time_band');
	}
	if ('route_type' in state) {
		if (state.route_type !== undefined && state.route_type !== '') {
			target.searchParams.set('route_type', String(state.route_type));
		} else {
			target.searchParams.delete('route_type');
		}
	}
	return target.pathname + target.search + target.hash;
}

export type DetailTab = 'reliability' | 'detail' | 'schedule';

/** The `tab` query value of a view; the record (`reliability`) is the bare URL's view and has none. */
export function detailTabQueryValue(tab: DetailTab): string | null {
	return tab === 'reliability' ? null : tab;
}

export function detailTabFromSearchParams(searchParams: Pick<URLSearchParams, 'get'>): DetailTab {
	const value = searchParams.get('tab');
	return value === 'detail' || value === 'schedule' ? value : 'reliability';
}

export function canonicalDetailTabLocation(url: URL): string | null {
	const values = url.searchParams.getAll('tab');
	if (
		values.length === 0 ||
		(values.length === 1 && (values[0] === 'detail' || values[0] === 'schedule'))
	) {
		return null;
	}

	const canonical = new URL(url);
	const selected = detailTabQueryValue(detailTabFromSearchParams(canonical.searchParams));
	canonical.searchParams.delete('tab');
	if (selected !== null) canonical.searchParams.set('tab', selected);

	return `${canonical.pathname}${canonical.search}`;
}

export function lineFrameView(url: URL): 'record' | 'schedule' | 'live' {
	const { searchParams } = url;
	const tab = detailTabFromSearchParams(searchParams);
	if (searchParams.get('frameMode') === 'live' || tab === 'detail') return 'live';
	return tab === 'schedule' ? 'schedule' : 'record';
}

export function stopFrameView({ searchParams }: URL): 'record' | 'live' {
	const tab = detailTabFromSearchParams(searchParams);
	return searchParams.get('frameMode') === 'live' || tab === 'detail' ? 'live' : 'record';
}

export function stopViewHref(url: URL, view: 'record' | 'live'): URL {
	const target = new URL(url);
	target.hash = '';
	target.searchParams.set('frameMode', view);
	target.searchParams.delete('tab');
	return target;
}

export function networkRecordView({ searchParams }: URL): boolean {
	return searchParams.get('frameMode') !== 'live';
}

export type RecordMapLayer = 'live' | 'stops' | 'corridors' | 'clear-run' | 'speed' | 'waits';

export function isStretchLayer(layer: string | null): layer is 'clear-run' | 'speed' {
	return layer === 'clear-run' || layer === 'speed';
}

export function isReadingsLayer(layer: string | null): layer is 'clear-run' | 'speed' | 'waits' {
	return layer === 'clear-run' || layer === 'speed' || layer === 'waits';
}

export function mapLayerFor(params: Pick<URLSearchParams, 'get'>): RecordMapLayer {
	const layer = params.get('mapLayer');
	if (
		layer === 'stops' ||
		layer === 'corridors' ||
		layer === 'clear-run' ||
		layer === 'speed' ||
		layer === 'waits'
	)
		return layer;
	if (layer === null && params.get('frameMode') === 'record') return 'stops';
	return 'live';
}
