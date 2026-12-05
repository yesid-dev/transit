import { delocalizePath, localizeHref, pathLocale } from '#lib/i18n/index.ts';
import { carryFrameState } from '#lib/site/frameState.ts';
import { isInsideBounds } from '#lib/geocode/types.ts';
import type { ApproximateLocation } from './requestLocation';
import type { PublicCity } from '#lib/schemas/providers.ts';
export { PublicProviderSchema, PublicProviderCatalogSchema } from '#lib/schemas/providers.ts';
export type { PublicProvider, PublicProviderCatalog } from '#lib/schemas/providers.ts';

// Fallback for callers that only have a provider ID string instead of the catalog entry.
const FALLBACK_LINES_WITHOUT_LIVE_DATA: Record<
	string,
	{ routeTypes: readonly number[]; gap: string }
> = {
	stm: { routeTypes: [1], gap: 'metro_realtime' },
	octranspo: { routeTypes: [0], gap: 'otrain_realtime' },
};

export function routeHasNoLiveData(
	providerOrId: Pick<PublicCity, 'id' | 'lines_without_live_data'> | string | undefined,
	routeType: number | null | undefined,
	gaps?: readonly string[] | null,
	routeId?: string | null,
): boolean {
	if (typeof providerOrId === 'object' && providerOrId !== null) {
		return providerOrId.lines_without_live_data.some(
			(rule) =>
				(routeType != null && rule.route_types.includes(routeType)) ||
				(routeId != null && rule.route_ids.includes(routeId)),
		);
	}
	const declaration =
		providerOrId && Object.hasOwn(FALLBACK_LINES_WITHOUT_LIVE_DATA, providerOrId)
			? FALLBACK_LINES_WITHOUT_LIVE_DATA[providerOrId]
			: undefined;
	return (
		!!declaration &&
		routeType != null &&
		declaration.routeTypes.includes(routeType) &&
		(gaps == null || gaps.includes(declaration.gap))
	);
}

export { providerHasAlerts } from '#lib/site/providerCapabilities.ts';

export function providerHref(url: URL, provider: string, lang = pathLocale(url.pathname)): string {
	let path = delocalizePath(url.pathname);
	if (path.startsWith('/lines/')) path = '/lines';
	if (path.startsWith('/vehicle/')) path = '/vehicles';
	if (path.startsWith('/departure/')) path = '/network';
	if (/^\/(stop|trip)\//.test(path)) path = '/map';
	const next = new URL(localizeHref(path, lang), url);
	if (path !== '/map' && path !== '/receipt') {
		for (const key of ['date', 'mode']) {
			const value = url.searchParams.get(key);
			if (value !== null) next.searchParams.set(key, value);
		}
	}
	next.searchParams.set('provider', provider);
	const carried = new URL(carryFrameState(next.pathname + next.search, url), url);
	carried.searchParams.delete('route_type');
	carried.searchParams.delete('vehicleType');
	return carried.pathname + carried.search + carried.hash;
}

function normalizeProviderUrl(url: URL, provider: string): URL {
	const next = new URL(url);
	next.searchParams.set('provider', provider);
	return next;
}

export function resolveProvider<T extends import('#lib/schemas/providers.ts').PublicProvider>(
	url: URL,
	catalog: { default_provider: string; providers: T[] },
	location?: ApproximateLocation | null,
) {
	const values = url.searchParams.getAll('provider');
	const matches =
		values.length === 0 && location
			? catalog.providers.filter(
					({ fit_bounds }) => fit_bounds && isInsideBounds(location.lat, location.lon, fit_bounds),
				)
			: [];
	const requested =
		values.length === 1
			? values[0]
			: matches.length === 1
				? matches[0].id
				: catalog.default_provider;
	const provider =
		catalog.providers.find(({ id }) => id === requested) ??
		catalog.providers.find(({ id }) => id === catalog.default_provider)!;
	const normalized =
		values.length > 1 ||
		(values.length === 1 && values[0] !== provider.id) ||
		(values.length === 0 && provider.id !== catalog.default_provider)
			? normalizeProviderUrl(url, provider.id)
			: url;
	return { provider, url: normalized };
}
