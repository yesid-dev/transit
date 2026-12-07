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
		// The index is clamped into the sorted list, which holds at least the minimum vehicles.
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
