import { centerFromProviderBbox, type MapFitPadding } from '../../components/map/viewport';
import type { Manifest } from '#lib/v1/schemas/index.ts';
import type { PublicProvider } from '#lib/v1/providers.ts';
import type { RouteDirection, StopIndexEntry } from '#lib/v1/schemas/index.ts';

/** First valid published candidate, in priority order. */
function published(...candidates: Array<readonly number[] | null | undefined>) {
	return candidates.find((candidate) => centerFromProviderBbox(candidate) !== null);
}

function servedStopBounds(
	stops: readonly StopIndexEntry[],
	routeIdsByStop: ReadonlyMap<string, readonly string[]>,
	hasLiveLine?: (id: string) => boolean,
) {
	let west = Infinity;
	let south = Infinity;
	let east = -Infinity;
	let north = -Infinity;
	for (const { id, lon, lat, routes: publishedRoutes } of stops) {
		const routes = publishedRoutes?.length ? publishedRoutes : routeIdsByStop.get(id);
		if (!routes?.some((id) => !hasLiveLine || hasLiveLine(id))) continue;
		if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
		west = Math.min(west, lon);
		south = Math.min(south, lat);
		east = Math.max(east, lon);
		north = Math.max(north, lat);
	}
	return [west, south, east, north];
}

/** Prefer the declared service framing, then the network's served stops. */
export function mapCameraFraming({
	manifest,
	provider,
	stops = [],
	hasLiveLine,
	routeDirections,
}: {
	manifest: Pick<Manifest, 'bbox'>;
	provider?: Pick<PublicProvider, 'fit_bounds' | 'max_bounds'> | null;
	stops?: readonly StopIndexEntry[];
	hasLiveLine?: (id: string) => boolean;
	routeDirections?: Readonly<Record<string, readonly Pick<RouteDirection, 'stops'>[]>>;
}) {
	let bounds = published(provider?.fit_bounds);
	if (!bounds) {
		const routeIdsByStop = new Map<string, string[]>();
		for (const [id, directions] of Object.entries(routeDirections ?? {})) {
			for (const direction of directions) {
				for (const stop of direction.stops ?? []) {
					const routes = routeIdsByStop.get(stop.id);
					if (routes) routes.push(id);
					else routeIdsByStop.set(stop.id, [id]);
				}
			}
		}
		bounds = published(
			servedStopBounds(stops, routeIdsByStop, hasLiveLine),
			servedStopBounds(stops, routeIdsByStop),
			manifest.bbox,
		);
	}
	const center = centerFromProviderBbox(bounds);
	if (!bounds || !center) return null;
	return {
		bounds,
		maxBounds: published(provider?.max_bounds, manifest.bbox) ?? bounds,
		center,
	};
}

/** Hydration/poster fallback; the live camera uses measured chrome insets. */
export function deriveMapFitPadding(isDesktopLayout: boolean, _mapWidthPx: number): MapFitPadding {
	return isDesktopLayout
		? { top: 160, bottom: 72, left: 280, right: 16 }
		: { top: 160, bottom: 112, left: 16, right: 16 };
}

/** Fewer vehicles than this say little about where service is; the service area frames them. */
export const VEHICLE_FRAME_MIN_VEHICLES = 20;
/** A vehicle frame never shrinks below this share of the service area's span on either axis. */
export const VEHICLE_FRAME_MIN_SPAN = 0.3;

/**
 * The first live view frames where the vehicles are, not the agency's whole service area: the
 * 2nd to 98th percentile of their positions (a stray vehicle at a far garage does not widen it),
 * kept inside the service limits and never tighter than a third of the area. Null keeps the
 * service area: too few vehicles, or a frame that would cover most of the area anyway.
 */
export function vehicleFrame(
	vehicles: readonly { lon: number; lat: number }[],
	serviceBounds: readonly number[],
): [number, number, number, number] | null {
	const [west, south, east, north] = serviceBounds as [number, number, number, number];
	if (![west, south, east, north].every(Number.isFinite) || east <= west || north <= south)
		return null;
	const inside = vehicles.filter(
		({ lon, lat }) =>
			Number.isFinite(lon) &&
			Number.isFinite(lat) &&
			lon >= west &&
			lon <= east &&
			lat >= south &&
			lat <= north,
	);
	if (inside.length < VEHICLE_FRAME_MIN_VEHICLES) return null;
	const pick = (values: number[], share: number) => {
		const sorted = [...values].sort((a, b) => a - b);
		return sorted[
			Math.min(sorted.length - 1, Math.max(0, Math.round(share * (sorted.length - 1))))
		]!;
	};
	const lons = inside.map(({ lon }) => lon);
	const lats = inside.map(({ lat }) => lat);
	const span = (low: number, high: number, min: number, max: number) => {
		const need = (max - min) * VEHICLE_FRAME_MIN_SPAN;
		if (high - low >= need) return [low, high] as const;
		const middle = (low + high) / 2;
		const from = Math.min(Math.max(min, middle - need / 2), max - need);
		return [from, from + need] as const;
	};
	const [w, e] = span(pick(lons, 0.02), pick(lons, 0.98), west, east);
	const [s, n] = span(pick(lats, 0.02), pick(lats, 0.98), south, north);
	if ((e - w) * (n - s) >= 0.85 * (east - west) * (north - south)) return null;
	return [w, s, e, n];
}
