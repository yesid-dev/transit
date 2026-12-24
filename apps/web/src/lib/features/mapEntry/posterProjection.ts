/**
 * Where things are on a city's phone basemap picture (390 by 844 pixels), and which part of it to
 * show. The picture was taken with the phone map's opening camera: the city's bounds fitted inside
 * the picture, clear of the controls (deriveMapFitPadding and mapViewportOptions).
 */
export const POSTER = { width: 390, height: 844 } as const;
const PADDING = { top: 160, bottom: 112, left: 16, right: 16 } as const;

type Bounds = readonly [west: number, south: number, east: number, north: number];
interface Place {
	readonly lon: number;
	readonly lat: number;
}
export type PosterPoint = readonly [x: number, y: number];

const mercatorX = (lon: number) => (lon + 180) / 360;
const mercatorY = (lat: number) => (1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2;

/** Longitude and latitude to pixels of the picture; a place outside it falls outside 390 by 844. */
export function posterProjection([west, south, east, north]: Bounds) {
	const [left, right] = [mercatorX(west), mercatorX(east)];
	const [top, bottom] = [mercatorY(north), mercatorY(south)];
	const scale = Math.min(
		(POSTER.width - PADDING.left - PADDING.right) / (right - left),
		(POSTER.height - PADDING.top - PADDING.bottom) / (bottom - top),
	);
	const centreX = (PADDING.left + POSTER.width - PADDING.right) / 2;
	const centreY = (PADDING.top + POSTER.height - PADDING.bottom) / 2;
	return (lon: number, lat: number): PosterPoint => [
		centreX + (mercatorX(lon) - (left + right) / 2) * scale,
		centreY + (mercatorY(lat) - (top + bottom) / 2) * scale,
	];
}

/** The same for a city as the catalogue declares it, or null while its bounds are unknown. */
export function cityProjection(
	provider:
		| { readonly fit_bounds?: Bounds | null; readonly bounds?: Bounds | null }
		| null
		| undefined,
) {
	const bounds = provider?.fit_bounds ?? provider?.bounds;
	if (!bounds) return null;
	const project = posterProjection(bounds);
	return ({ lon, lat }: Place) => project(lon, lat);
}

/**
 * The part of the picture to show, as the crop's CSS reads it (MapEntryPicture): the focus as a
 * fraction of the picture, and how far each side may be enlarged to fit.
 */
export interface PosterFrame {
	readonly fx: number;
	readonly fy: number;
	readonly a: number;
	readonly b: number;
}

/** The whole picture, centred on the city. */
export const WHOLE_POSTER: PosterFrame = { fx: 0.5, fy: 0.5284, a: 0, b: 0 };
const FEWEST_POINTS = 20;
/** How much of the window a subject may fill: the rest is air around it. */
const SUBJECT_SHARE = 0.72;

const round = (value: number) => Math.round(value * 10_000) / 10_000;

/** The value a given share of the way through the ordered list. */
const at = (ordered: readonly number[], share: number) =>
	ordered[Math.floor((ordered.length - 1) * share)] ?? 0;

const onPoster = ([x, y]: PosterPoint) =>
	x >= 0 && x <= POSTER.width && y >= 0 && y <= POSTER.height;

/** The frame of a box, given by its two ends on each side. */
function frameOf(
	x: readonly [number, number],
	y: readonly [number, number],
	share = 1,
): PosterFrame {
	const centre = ([start, end]: readonly [number, number]) => (start + end) / 2;
	const size = ([start, end]: readonly [number, number]) => Math.max(end - start, 1);
	return {
		fx: round(centre(x) / POSTER.width),
		fy: round(centre(y) / POSTER.height),
		a: round((share * POSTER.width) / size(x)),
		b: round((share * POSTER.width) / size(y)),
	};
}

/** The frame of a stop or a line, or null when over half of its points are off the picture. */
export function frameOfSubject(points: readonly PosterPoint[]): PosterFrame | null {
	const shown = points.filter(onPoster);
	if (!shown.length || shown.length * 2 < points.length) return null;
	const ends = (axis: 0 | 1) => {
		const values = shown.map((point) => point[axis]);
		return [Math.min(...values), Math.max(...values)] as const;
	};
	return frameOf(ends(0), ends(1), SUBJECT_SHARE);
}

/** The point a frame is centred on: for one stop, the stop itself. */
export function frameCentre({ fx, fy }: PosterFrame): PosterPoint {
	return [fx * POSTER.width, fy * POSTER.height];
}

/** The frame of the middle 80% of the points on the picture: a city's core, without its far ends. */
export function frameOfPoints(points: readonly PosterPoint[]): PosterFrame {
	const shown = points.filter(onPoster);
	if (shown.length < FEWEST_POINTS) return WHOLE_POSTER;
	const middle = (axis: 0 | 1) => {
		const ordered = shown.map((point) => point[axis]).sort((one, other) => one - other);
		return [at(ordered, 0.1), at(ordered, 0.9)] as const;
	};
	return frameOf(middle(0), middle(1));
}
