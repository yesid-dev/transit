import { longestPatternsFirst } from '#lib/features/lines/directions.ts';
import { withFeedLanguages } from '#lib/site/providerDisplay.ts';
import type { LayoutServerLoad } from './$types';
import { waitUntil } from 'cloudflare:workers';
import { redirect } from '@sveltejs/kit';
import { DEFAULT_LOCALE, type Locale } from '#lib/i18n/index.ts';
import { bootProvider } from '#lib/live/boot.ts';
import { captureContext } from '#lib/live/captureContext.ts';
import { getRecordDataHealth } from '#lib/server/engine.ts';
import {
	distinctRouteTypes,
	frameClock,
	lineFrameView,
	networkRecordView,
	parseAnswerFrameState,
	stopFrameView,
} from '#lib/site/frameState.ts';
import {
	routeNeedsRecordSourceDate,
	routeNeedsSchedule,
	routeUsesLiveSnapshots,
} from '#lib/site/frameRoutes.ts';
import { departureFromKey } from '#lib/features/record/departureIdentity.ts';
import { dayOneLiveRedirect } from '#lib/site/dayOneRecord.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { readTimetable } from '#lib/server/timetable.ts';
import { linePatterns } from '#lib/site/linePatterns.ts';

const localRoute = '/[[lang=locale]]';

function scheduleForPage(
	schedule: ScheduleEdition,
	{ route, params, url }: Parameters<LayoutServerLoad>[0],
): ScheduleEdition {
	const { date, routes, stops } = schedule;
	// A copy that drops each pattern's stops can no longer tell them apart, so the longest comes
	// first: it names the direction.
	const route_directions =
		schedule.route_directions && longestPatternsFirst(schedule.route_directions);
	switch (route.id) {
		case localRoute + '/network':
			return {
				date,
				routes,
				stops: [],
				...(!networkRecordView(url) && route_directions
					? {
							route_directions: Object.fromEntries(
								Object.entries(route_directions).map(([id, directions]) => [
									id,
									directions.map(({ dir, headsign }) => ({ dir, headsign })),
								]),
							),
						}
					: {}),
			};
		case localRoute + '/stops':
			return { date, routes: [], stops: [] };
		case localRoute + '/stop/[id]': {
			const id = params.id?.trim() || params.id;
			const stop = stops.find((entry) => entry.id === id);
			const related = stopFrameView(url) === 'live' ? (stop?.routes ?? []) : [];
			return {
				date,
				routes,
				stops: stop ? [stop] : [],
				...(related.length && route_directions
					? {
							route_directions: Object.fromEntries(
								related.map((line) => [
									line,
									(route_directions[line] ?? [])
										.filter((direction) => direction.stops?.some((entry) => entry.id === id))
										.map(({ dir, headsign }) => ({ dir, headsign })),
								]),
							),
						}
					: {}),
			};
		}
		case localRoute + '/lines/[id]':
		case localRoute + '/departure/[key]': {
			const id =
				route.id === localRoute + '/lines/[id]'
					? params.id?.trim() || params.id
					: departureFromKey(params.key ?? '')?.line;
			const directions = id ? route_directions?.[id] : undefined;
			return {
				date,
				routes,
				stops: id ? stops.filter((stop) => stop.routes?.includes(id)) : [],
				...(id && directions
					? {
							route_directions: {
								[id]: directions.map(({ dir, headsign, stops }) => ({
									dir,
									headsign,
									...(route.id === localRoute + '/lines/[id]' && lineFrameView(url) === 'live'
										? { stops }
										: {}),
								})),
							},
						}
					: {}),
			};
		}
		case localRoute + '/schedule-changes': {
			const line = url.searchParams.get('line')?.trim() || null;
			const directions = line ? route_directions?.[line] : undefined;
			return {
				date,
				routes,
				stops: line ? stops.filter((stop) => stop.routes?.includes(line)) : [],
				...(line && directions
					? {
							route_directions: {
								[line]: directions.map(({ dir, headsign }) => ({ dir, headsign })),
							},
						}
					: {}),
			};
		}
		default:
			return { date, routes, stops: [] };
	}
}

/**
 * The lines whose termini a page needs, so every screen that names a direction can write it as
 * the terminus ("Toward Station Laurier (Est)"). Computed from the whole timetable, before the
 * page's trimmed copy drops each direction's stops.
 */
function patternLines(
	route: string | null,
	params: Partial<Record<string, string>>,
	url: URL,
	schedule: ScheduleEdition,
): 'all' | ReadonlySet<string> | null {
	switch (route) {
		case localRoute + '/lines':
		case localRoute + '/vehicles':
		case localRoute + '/vehicle/[id]':
		case localRoute + '/rankings':
		case localRoute + '/map':
			return 'all';
		case localRoute + '/network':
			return networkRecordView(url) ? null : 'all';
		case localRoute + '/lines/[id]': {
			const id = params.id?.trim() || params.id;
			return id ? new Set([id]) : null;
		}
		case localRoute + '/departure/[key]': {
			const line = departureFromKey(params.key ?? '')?.line;
			return line ? new Set([line]) : null;
		}
		case localRoute + '/stop/[id]': {
			const id = params.id?.trim() || params.id;
			const lines = schedule.stops.find((stop) => stop.id === id)?.routes ?? [];
			return lines.length ? new Set(lines) : null;
		}
		case localRoute + '/schedule-changes':
		case localRoute + '/blocks': {
			const line = url.searchParams.get('line')?.trim() || null;
			return line ? new Set([line]) : null;
		}
		default:
			return null;
	}
}

export const load: LayoutServerLoad = async (event) => {
	const { params, locals } = event;
	const lang = (params.lang as Locale | undefined) ?? locals.locale ?? DEFAULT_LOCALE;

	const route = event.route.id;
	const needsSchedule = routeNeedsSchedule(route);
	const loadSnapshots = routeUsesLiveSnapshots(route, event.url);
	const visitorIp = event.request.headers.get('cf-connecting-ip');
	const timetable = readTimetable({
		url: event.url,
		location: locals.approximateLocation,
		visitorIp,
		needsSchedule,
		waitUntil,
	});
	const selection = await bootProvider(
		event.url,
		timetable.loadCatalog,
		locals.approximateLocation,
		timetable.lastCatalog,
	);
	if (selection.redirectHref) redirect(307, selection.redirectHref);
	// A city on its first capture day has no Record yet: a link that names no view opens Live now.
	// Redirecting before any HTML keeps the server render and hydration on the same view.
	const dayOneLive = route !== null ? dayOneLiveRedirect(event.url, selection.provider) : null;
	if (dayOneLive) redirect(307, dayOneLive);
	if (selection.discoveryError) event.setHeaders({ 'cache-control': 'no-store' });
	const schedule =
		needsSchedule && selection.provider ? await timetable.loadEdition(selection.providerId) : null;
	// Overview combines schedule totals with a small set of ranked stop names.
	// Keep the untrimmed schedule on the server for its page loader.
	if (route === localRoute) locals.overviewSchedule = schedule;
	if (route === localRoute + '/rankings') locals.rankingsSchedule = schedule;
	if (route === localRoute + '/stops') locals.stopsSchedule = schedule;
	const v1 =
		loadSnapshots && selection.provider ? captureContext(selection.provider, lang, schedule) : null;
	const provider = withFeedLanguages(selection.provider);
	const lines = schedule ? patternLines(route, params, event.url, schedule) : null;
	const patterns = schedule && lines ? linePatterns(schedule, lines) : undefined;
	const sourceFrame =
		!loadSnapshots &&
		routeNeedsRecordSourceDate(route) &&
		provider?.download_licence?.source_date_required
			? parseAnswerFrameState(event.url.searchParams, frameClock(provider))
			: null;
	const period = sourceFrame?.mode === 'record' ? sourceFrame.period : null;
	const recordSourceDate = period
		? getRecordDataHealth({ ...period, city: selection.providerId, visitorIp }).then((result) =>
				result.kind === 'answer'
					? (result.answer.days
							.flatMap((day) => day.source_date ?? [])
							.sort()
							.at(-1) ?? null)
					: null,
			)
		: null;
	const routeTypes = schedule ? distinctRouteTypes(schedule.routes) : [];
	return {
		schedule: schedule ? scheduleForPage(schedule, event) : null,
		routeTypes,
		...(patterns ? { patterns } : {}),
		lang,
		...selection,
		provider,
		v1,
		...(recordSourceDate ? { recordSourceDate } : {}),
		loadSnapshots,
		serverBoot: v1 ? ('succeeded' as const) : ('failed' as const),
	};
};
