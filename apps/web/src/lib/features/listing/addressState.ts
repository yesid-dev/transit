import { fromSearchParams } from '#lib/filters/url.ts';

const LISTING_QUERY_MAX_LENGTH = 80;

export const fleetPageSize = 20;
export const stopPageSize = 20;

export function readListingQuery(
	params: Pick<URLSearchParams, 'get'>,
	options?: { collapseWhitespace?: boolean },
): string {
	const raw = params.get('q') ?? '';
	const normalized = options?.collapseWhitespace ? raw.replace(/[\p{Cc}\s]+/gu, ' ') : raw;
	return normalized.trim().slice(0, LISTING_QUERY_MAX_LENGTH);
}

export function readListingShown(params: Pick<URLSearchParams, 'get'>, pageSize: number): number {
	const raw = params.get('shown') ?? '';
	return /^\d{1,6}$/u.test(raw) ? Math.max(pageSize, Number(raw)) : pageSize;
}

type UrlLike = Pick<URL, 'href'>;

function writeListingUrl(
	base: UrlLike,
	config: {
		resetKeys?: readonly string[];
		entries: ReadonlyArray<readonly [string, string | null | undefined]>;
	},
): URL {
	const next = new URL(base.href);
	if (config.resetKeys) {
		for (const key of config.resetKeys) next.searchParams.delete(key);
		for (const [key, value] of config.entries) {
			if (value) next.searchParams.set(key, value);
		}
		return next;
	}
	for (const [key, value] of config.entries) {
		if (value) next.searchParams.set(key, value);
		else next.searchParams.delete(key);
	}
	return next;
}

export function listingHref(url: URL): string {
	return `${url.pathname}${url.search}`;
}

export function fleetView(params: Pick<URLSearchParams, 'get'>) {
	const reporting = params.get('reporting');
	return {
		query: readListingQuery(params),
		line: params.get('route') ?? '',
		reporting: reporting === 'reported' || reporting === 'silent' ? reporting : null,
		shown: readListingShown(params, fleetPageSize),
	};
}

export type FleetView = ReturnType<typeof fleetView>;

export function writeFleetUrl(
	base: UrlLike,
	state: { query: string; filter: string | null; shown?: number },
	liveMode: boolean,
): URL {
	const shown = state.shown ?? fleetPageSize;
	return writeListingUrl(base, {
		resetKeys: ['q', 'route', 'reporting', 'shown'],
		entries: [
			['q', state.query.trim()],
			[liveMode ? 'route' : 'reporting', state.filter],
			['shown', shown > fleetPageSize ? String(shown) : null],
		],
	});
}

export function clearFleetHref(base: UrlLike, liveMode: boolean): string {
	return listingHref(writeFleetUrl(base, { query: '', filter: null }, liveMode));
}

export function stopListingView(params: URLSearchParams) {
	return {
		query: readListingQuery(params, { collapseWhitespace: true }),
		route: [...fromSearchParams(params).routes][0] ?? null,
		shown: readListingShown(params, stopPageSize),
	};
}

export type StopListingView = ReturnType<typeof stopListingView>;

export function writeStopsUrl(
	base: UrlLike,
	state: { query: string; route: string | null; shown?: number },
): URL {
	const shown = state.shown ?? stopPageSize;
	return writeListingUrl(base, {
		resetKeys: ['q', 'route', 'shown', 'stop', 'sort'],
		entries: [
			['q', state.query.trim()],
			['route', state.route],
			['shown', shown > stopPageSize ? String(shown) : null],
		],
	});
}

export function clearStopsHref(base: UrlLike): string {
	return listingHref(writeStopsUrl(base, { query: '', route: null }));
}

export function readLineQuery(params: Pick<URLSearchParams, 'get'>): string {
	return readListingQuery(params);
}

export function writeLinesQueryUrl(base: UrlLike, query: string): URL {
	return writeListingUrl(base, {
		entries: [['q', query.trim()]],
	});
}

export function clearLinesQueryHref(base: UrlLike): string {
	return listingHref(writeLinesQueryUrl(base, ''));
}

export function writeLinesSortUrl(
	base: UrlLike,
	sort: { key: string; direction: 'asc' | 'desc' },
): URL {
	return writeListingUrl(base, {
		entries: [
			['sort', sort.key],
			['direction', sort.direction],
		],
	});
}
