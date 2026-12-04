import { FOOTER_INFO_NAV } from '#lib/content/nav.ts';
import { isRankingPath } from '#lib/features/rankings/rankingSelection.ts';
import { delocalizePath } from '#lib/i18n/routing.ts';

const LOCAL_ROUTE = '/[[lang=locale]]';

/** Reading documents, methodology pages, and search read no historical record frame. */
export const READING_PATHS: readonly string[] = [
	'/roadmap',
	'/privacy',
	'/terms',
	'/accessibility',
	'/metrics',
	'/metrics/archive',
	'/search',
];

const SCHEDULE_EXEMPT_ROUTE_SUFFIXES: readonly string[] = [
	'/search',
	'/download',
	'/fleet-supply',
	'/trip/[id]',
	'/privacy',
	'/terms',
	'/accessibility',
	'/roadmap',
	'/metrics',
	'/metrics/archive',
	'/status',
];

const REPORT_PRINT_PATHS = new Set(['/', '/network', '/alerts', '/status']);

export function normalizeRoutePath(pathname: string): string {
	return delocalizePath(pathname).replace(/\/$/, '') || '/';
}

export function isDataIndependentRoute(pathname: string): boolean {
	return pathname === '/download' || FOOTER_INFO_NAV.some((item) => item.href === pathname);
}

/** The Roadmap sits with the legal pages in the footer but keeps the product source credit. */
export function isLegalRoute(pathname: string): boolean {
	return pathname !== '/roadmap' && FOOTER_INFO_NAV.some((item) => item.href === pathname);
}

export function isReadingRoute(path: string): boolean {
	return READING_PATHS.includes(path);
}

export function isReportPrintPath(pathname: string): boolean {
	return REPORT_PRINT_PATHS.has(normalizeRoutePath(pathname));
}

export function routeNeedsSchedule(routeId: string | null): boolean {
	return !SCHEDULE_EXEMPT_ROUTE_SUFFIXES.some((suffix) => routeId === LOCAL_ROUTE + suffix);
}

export function routeNeedsRecordSourceDate(routeId: string | null): boolean {
	return routeNeedsSchedule(routeId) || routeId === `${LOCAL_ROUTE}/status`;
}

export function routeUsesLiveSnapshots(routeId: string | null, url: URL): boolean {
	switch (routeId) {
		case `${LOCAL_ROUTE}/map`:
			return true;
		case LOCAL_ROUTE:
		case `${LOCAL_ROUTE}/vehicles`:
		case `${LOCAL_ROUTE}/vehicle/[id]`:
		case `${LOCAL_ROUTE}/departure/[key]`:
			return url.searchParams.get('frameMode') === 'live';
		default:
			return false;
	}
}

export function classifyFrameRoute(pathname: string) {
	const path = normalizeRoutePath(pathname);
	const recordOnly =
		isRankingPath(path) ||
		[
			'/lines',
			'/stops',
			'/receipt',
			'/download',
			'/blocks',
			'/fleet-supply',
			'/schedule-changes',
		].includes(path);
	const line = /^\/lines\/[^/]+$/.test(path);
	const stop = /^\/stop\/[^/]+$/.test(path);
	const vehicle = path === '/vehicles' || path.startsWith('/vehicle/');
	const departure = path.startsWith('/departure/');
	const map = path === '/map';
	const liveOnly = path.startsWith('/trip/');
	const reading = isReadingRoute(path);
	const multiDayCutPath =
		isRankingPath(path) || line || stop || ['/', '/network', '/lines', '/stops'].includes(path);
	const usesFrameRecord =
		(recordOnly &&
			path !== '/blocks' &&
			path !== '/fleet-supply' &&
			path !== '/schedule-changes') ||
		line ||
		stop ||
		departure ||
		vehicle ||
		['/', '/alerts', '/network', '/status'].includes(path);
	return {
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
	} as const;
}
