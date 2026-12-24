import { pathLocale } from '#lib/i18n/index.ts';
import { citySwitchPath, frameLink } from '#lib/site/frameRoutes.ts';
import { isInsideBounds } from '#lib/geocode/types.ts';
import { foldSearchText } from '#lib/search/normalize.ts';
import { regionOf } from '#lib/site/cityChoices.ts';
import type { ApproximateLocation } from './requestLocation';
import type { PublicCity, PublicProvider } from '#lib/schemas/providers.ts';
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
				(routeId != null && rule.route_ids.some((id) => id === routeId)),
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
	const path = citySwitchPath(url.pathname);
	const kept = new URLSearchParams();
	if (path !== '/map' && path !== '/receipt') {
		for (const key of ['date', 'mode']) {
			const value = url.searchParams.get(key);
			if (value !== null) kept.set(key, value);
		}
	}
	const targetPath = kept.size ? `${path}?${kept}` : path;
	return frameLink(targetPath, {
		locale: lang,
		city: provider,
		source: url,
		params: { route_type: null, vehicleType: null },
	});
}

function normalizeProviderUrl(url: URL, provider: string): URL {
	const next = new URL(url);
	next.searchParams.set('provider', provider);
	return next;
}

const EARTH_RADIUS_KM = 6_371;

// Regional and corridor overlays span across or nest inside primary municipal networks,
// while exo suburban bus sectors extend their bounding boxes into downtown terminals.
const REGIONAL_OVERLAY_IDS: ReadonlySet<string> = new Set([
	'exo',
	'gotransit',
	'ontarionorthland',
	'upexpress',
]);

function networkTier(id: string): number {
	if (REGIONAL_OVERLAY_IDS.has(id)) return 2;
	if (id.startsWith('exo_')) return 1;
	return 0;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
	const toRad = Math.PI / 180;
	const dLat = (lat2 - lat1) * toRad;
	const dLon = (lon2 - lon1) * toRad;
	const sinLat = Math.sin(dLat / 2);
	const sinLon = Math.sin(dLon / 2);
	const a = sinLat * sinLat + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * sinLon * sinLon;
	return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

function boundsCenter(bounds: readonly [number, number, number, number]): [number, number] {
	const [west, south, east, north] = bounds;
	return [(south + north) / 2, (west + east) / 2];
}

function boundsArea(bounds: readonly [number, number, number, number]): number {
	const [west, south, east, north] = bounds;
	return (east - west) * (north - south);
}

function cityTokensForProvider(
	provider: Pick<PublicProvider, 'id' | 'labels' | 'geocode_context'>,
): string[] {
	const tokens = new Set<string>();
	for (const raw of [provider.labels.en.city, provider.labels.fr.city]) {
		const folded = foldSearchText(raw);
		if (folded) tokens.add(folded);
		// Multi-municipality exo sector names such as "Terrebonne-Mascouche" or "Chambly-Richelieu-Carignan".
		if (
			provider.id.startsWith('exo_') &&
			raw.includes('-') &&
			!/\b(?:du|de|sainte|saint|sud)\b/iu.test(raw)
		) {
			for (const part of raw.split('-')) {
				const foldedPart = foldSearchText(part);
				if (foldedPart) tokens.add(foldedPart);
			}
		}
	}
	if (provider.geocode_context) {
		const place = provider.geocode_context.split(',')[0];
		const foldedPlace = foldSearchText(place);
		if (foldedPlace) tokens.add(foldedPlace);
	}
	return [...tokens];
}

function pickClosestProvider<T extends PublicProvider>(
	candidates: readonly (T & { fit_bounds: readonly [number, number, number, number] })[],
	lat: number,
	lon: number,
	defaultProvider: string,
): T {
	return [...candidates].sort((left, right) => {
		const [leftLat, leftLon] = boundsCenter(left.fit_bounds);
		const [rightLat, rightLon] = boundsCenter(right.fit_bounds);
		const distDiff =
			haversineKm(lat, lon, leftLat, leftLon) - haversineKm(lat, lon, rightLat, rightLon);
		if (Math.abs(distDiff) > 1e-6) return distDiff;
		const areaDiff = boundsArea(left.fit_bounds) - boundsArea(right.fit_bounds);
		if (Math.abs(areaDiff) > 1e-9) return areaDiff;
		if (left.id === defaultProvider) return -1;
		if (right.id === defaultProvider) return 1;
		return left.id.localeCompare(right.id);
	})[0]!;
}

function resolveLocationProvider<T extends PublicProvider>(
	catalog: { default_provider: string; providers: T[] },
	location: ApproximateLocation,
): string {
	if (location.country !== undefined && location.country !== 'CA') {
		return catalog.default_provider;
	}
	const withBounds = catalog.providers.filter(
		(entry): entry is T & { fit_bounds: readonly [number, number, number, number] } =>
			entry.fit_bounds != null,
	);
	if (withBounds.length === 0) return catalog.default_provider;

	const inBounds = withBounds.filter(({ fit_bounds }) =>
		isInsideBounds(location.lat, location.lon, fit_bounds),
	);
	if (inBounds.length === 1 && location.country === undefined) {
		return inBounds[0]!.id;
	}
	if (inBounds.length > 0) {
		let candidates = inBounds;
		if (location.regionCode) {
			const regionKey = location.regionCode.toLowerCase();
			const sameRegion = candidates.filter(
				({ geocode_context }) => regionOf(geocode_context)?.key === regionKey,
			);
			if (sameRegion.length > 0) {
				candidates = sameRegion;
			} else if (location.country === 'CA') {
				// Only cross-province bounding boxes matched (e.g. Ontario Northland spilling into Québec);
				// fall through to the closest local Canadian network instead.
				candidates = [];
			}
		}
		if (candidates.length > 0) {
			if (location.city) {
				const foldedCity = foldSearchText(location.city);
				if (foldedCity) {
					const sameCity = candidates.filter((entry) =>
						cityTokensForProvider(entry).includes(foldedCity),
					);
					if (sameCity.length > 0) candidates = sameCity;
				}
			}
			const minTier = Math.min(...candidates.map(({ id }) => networkTier(id)));
			const localCatalogExists = withBounds.some(({ id }) => networkTier(id) < 2);
			// When only wide regional overlays match a Canadian visitor (e.g. Napanee inside
			// Ontario Northland), fall through so they connect to the closest municipal network.
			if (!(location.country === 'CA' && minTier === 2 && localCatalogExists)) {
				candidates = candidates.filter(({ id }) => networkTier(id) === minTier);
				return pickClosestProvider(
					candidates,
					location.lat,
					location.lon,
					catalog.default_provider,
				).id;
			}
		}
	}

	if (location.country === 'CA') {
		const nonRegional = withBounds.filter(({ id }) => networkTier(id) < 2);
		const candidates = nonRegional.length > 0 ? nonRegional : withBounds;
		return pickClosestProvider(candidates, location.lat, location.lon, catalog.default_provider).id;
	}
	return catalog.default_provider;
}

export function resolveProvider<T extends PublicProvider>(
	url: URL,
	catalog: { default_provider: string; providers: T[] },
	location?: ApproximateLocation | null,
) {
	const values = url.searchParams.getAll('provider');
	const requested =
		values.length === 1
			? values[0]
			: values.length === 0 && location
				? resolveLocationProvider(catalog, location)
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
