import {
	isCoordinateInCapturedView,
	isLineInCapturedView,
	type MapReportCamera,
} from './mapReportCamera';

type Coordinate = readonly [number, number];
type Geometry =
	| { type: 'Point'; coordinates: Coordinate }
	| { type: 'LineString'; coordinates: readonly Coordinate[] };

/**
 * Whether a Record mark shows on the captured canvas. A camera with no rotation or tilt shows
 * exactly its bounds, so thousands of readings are checked without projecting each one; a
 * rotated or tilted camera projects them.
 */
export function isMarkInCapturedView(camera: MapReportCamera, geometry: Geometry): boolean {
	const flat = camera.bearing === 0 && camera.pitch === 0;
	const { west, south, east, north } = camera.bbox;
	const inside = ([lon, lat]: Coordinate) =>
		lon >= west && lon <= east && lat >= south && lat <= north;
	if (geometry.type === 'Point')
		return flat
			? inside(geometry.coordinates)
			: isCoordinateInCapturedView(camera, geometry.coordinates);
	// Reject corridors completely outside the captured view's geographic envelope before projecting.
	const coords = geometry.coordinates;
	if (!coords.length) return false;
	let minLon = Infinity;
	let maxLon = -Infinity;
	let minLat = Infinity;
	let maxLat = -Infinity;
	for (let i = 0; i < coords.length; i++) {
		const [lon, lat] = coords[i]!;
		if (lon < minLon) minLon = lon;
		if (lon > maxLon) maxLon = lon;
		if (lat < minLat) minLat = lat;
		if (lat > maxLat) maxLat = lat;
	}
	if (maxLon < west || minLon > east || maxLat < south || minLat > north) return false;
	if (!flat) return isLineInCapturedView(camera, geometry.coordinates);
	if (geometry.coordinates.some(inside)) return true;
	return isLineInCapturedView(camera, geometry.coordinates);
}
