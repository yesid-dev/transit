/** Homogeneous screen projection before perspective divide; w <= 0 lies behind the camera. */
export interface HomogeneousScreenPoint {
	readonly x: number;
	readonly y: number;
	readonly w: number;
}

/** The captured camera a report snapshot belongs to. */
export interface MapReportCamera {
	readonly center: readonly [number, number];
	readonly zoom: number;
	readonly bearing: number;
	readonly pitch: number;
	/** CSS pixels of the actual canvas, never a guessed viewport. */
	readonly width: number;
	readonly height: number;
	/** The rotated/pitched envelope, for disclosure and CSV only, never for inclusion. */
	readonly bbox: {
		readonly west: number;
		readonly south: number;
		readonly east: number;
		readonly north: number;
	};
	/** The live map's own projection at capture time. */
	readonly project: (coord: readonly [number, number]) => {
		readonly x: number;
		readonly y: number;
	};
	/** Optional homogeneous projection preserving w so behind-camera coordinates are rejected. */
	readonly clip?: (coord: readonly [number, number]) => HomogeneousScreenPoint;
}

interface ClonedTransform {
	locationToScreenPoint(coord: { readonly lng: number; readonly lat: number }): {
		readonly x: number;
		readonly y: number;
	};
	readonly _pixelMatrix?: ArrayLike<number>;
	readonly worldSize?: number;
	readonly currentTransform?: {
		readonly _pixelMatrix?: ArrayLike<number>;
		readonly worldSize?: number;
	};
}

/** The map facts a report capture needs, structurally satisfied by MapLibre's Map. */
export interface MapReportCameraSource {
	project(coord: [number, number]): { readonly x: number; readonly y: number };
	/** Pinned MapLibre renderer access is isolated here, never retained as a live projection. */
	readonly _camera?: {
		readonly transform: {
			clone(): ClonedTransform;
		};
	};
	getCenter(): { readonly lng: number; readonly lat: number };
	getZoom(): number;
	getBearing(): number;
	getPitch(): number;
	getCanvas(): { readonly clientWidth: number; readonly clientHeight: number } | null;
	getBounds(): {
		readonly getWest: () => number;
		readonly getSouth: () => number;
		readonly getEast: () => number;
		readonly getNorth: () => number;
	};
}

const NEAR_CLIP_W = 1e-6;
const DEG_TO_RAD = Math.PI / 180;

function mercatorXY(lng: number, lat: number): readonly [number, number] {
	const y = Math.log(Math.tan(Math.PI / 4 + (lat * DEG_TO_RAD) / 2));
	return [(lng + 180) / 360, (1 - y / Math.PI) / 2];
}

function buildHomogeneousClip(
	projection: ClonedTransform,
): ((coord: readonly [number, number]) => HomogeneousScreenPoint) | undefined {
	const active = projection.currentTransform ?? projection;
	const raw = active._pixelMatrix;
	const worldSize = active.worldSize;
	if (!raw || raw.length < 16 || !isPositive(worldSize)) return undefined;
	const m = Float64Array.from(raw);
	return (coord) => {
		const [mcx, mcy] = mercatorXY(coord[0], coord[1]);
		const mx = mcx * worldSize;
		const my = mcy * worldSize;
		// `m` copies a pixel matrix of at least 16 entries, checked above.
		return {
			x: m[0]! * mx + m[4]! * my + m[12]!,
			y: m[1]! * mx + m[5]! * my + m[13]!,
			w: m[3]! * mx + m[7]! * my + m[15]!,
		};
	};
}

/**
 * Copies the settled camera once. Null means no truthful report scope: before the map exists,
 * while it has no box, or after a recovery replaced its canvas.
 */
export function captureMapReportCamera(map: MapReportCameraSource | null): MapReportCamera | null {
	if (!map) return null;
	const canvas = map.getCanvas();
	const width = canvas?.clientWidth;
	const height = canvas?.clientHeight;
	if (!isPositive(width) || !isPositive(height)) return null;
	const center = map.getCenter();
	const zoom = map.getZoom();
	const bearing = map.getBearing();
	const pitch = map.getPitch();
	if (![center.lng, center.lat, zoom, bearing, pitch].every(Number.isFinite)) return null;
	const bounds = map.getBounds();
	const bbox = {
		west: bounds.getWest(),
		south: bounds.getSouth(),
		east: bounds.getEast(),
		north: bounds.getNorth(),
	};
	if (![bbox.west, bbox.south, bbox.east, bbox.north].every(Number.isFinite)) return null;
	// MapLibre 6.4's project() delegates to this renderer transform. Its clone retains
	// padding, rotation and pitch without consulting a subsequently moving camera.
	// Fail closed if an upgraded renderer no longer supplies the required capability.
	const projection = map._camera?.transform.clone();
	if (!projection) return null;
	const clip = buildHomogeneousClip(projection);
	return {
		center: [center.lng, center.lat],
		zoom,
		bearing,
		pitch,
		width,
		height,
		bbox,
		project: (coord) => {
			const point = projection.locationToScreenPoint({ lng: coord[0], lat: coord[1] });
			return { x: point.x, y: point.y };
		},
		...(clip ? { clip } : {}),
	};
}

function isPositive(value: number | undefined): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function pointInRect(x: number, y: number, width: number, height: number): boolean {
	return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= width && y >= 0 && y <= height;
}

function segmentInRect(
	ax: number,
	ay: number,
	bx: number,
	by: number,
	width: number,
	height: number,
): boolean {
	if (pointInRect(ax, ay, width, height) || pointInRect(bx, by, width, height)) return true;
	if (![ax, ay, bx, by].every(Number.isFinite)) return false;
	const dx = bx - ax;
	const dy = by - ay;
	if (dx !== 0) {
		for (const boundary of [0, width]) {
			const t = (boundary - ax) / dx;
			const y = ay + t * dy;
			if (t >= 0 && t <= 1 && y >= 0 && y <= height) return true;
		}
	}
	if (dy !== 0) {
		for (const boundary of [0, height]) {
			const t = (boundary - ay) / dy;
			const x = ax + t * dx;
			if (t >= 0 && t <= 1 && x >= 0 && x <= width) return true;
		}
	}
	return false;
}

/**
 * The included rectangle is the actual captured canvas: rotation and pitch already determine the
 * projection, so corners admitted by the envelope alone stay out, and coordinates behind a pitched
 * camera (w <= 0) are rejected before perspective division can flip them back onto the canvas.
 */
export function isCoordinateInCapturedView(
	camera: MapReportCamera,
	coord: readonly [number, number],
): boolean {
	if (![coord[0], coord[1]].every(Number.isFinite)) return false;
	if (camera.clip) {
		const { x, y, w } = camera.clip(coord);
		if (!Number.isFinite(w) || w <= NEAR_CLIP_W) return false;
		return pointInRect(x / w, y / w, camera.width, camera.height);
	}
	if (
		camera.pitch > 0 &&
		(coord[0] < camera.bbox.west ||
			coord[0] > camera.bbox.east ||
			coord[1] < camera.bbox.south ||
			coord[1] > camera.bbox.north)
	)
		return false;
	const point = camera.project(coord);
	return pointInRect(point.x, point.y, camera.width, camera.height);
}

/** A corridor can cross the view even when both ends are outside it. */
export function isLineInCapturedView(
	camera: MapReportCamera,
	coordinates: readonly (readonly [number, number])[],
): boolean {
	if (!coordinates.length) return false;
	if (camera.clip) {
		const clipped = coordinates.map(camera.clip);
		const [only] = clipped;
		if (clipped.length === 1 && only) {
			const { x, y, w } = only;
			return (
				Number.isFinite(w) &&
				w > NEAR_CLIP_W &&
				pointInRect(x / w, y / w, camera.width, camera.height)
			);
		}
		// Both neighbours of a loop index inside `clipped` exist.
		for (let i = 1; i < clipped.length; i++) {
			let { x: ax, y: ay, w: aw } = clipped[i - 1]!;
			let { x: bx, y: by, w: bw } = clipped[i]!;
			if (![ax, ay, aw, bx, by, bw].every(Number.isFinite)) continue;
			if (aw <= NEAR_CLIP_W && bw <= NEAR_CLIP_W) continue;
			if (aw <= NEAR_CLIP_W) {
				const t = (NEAR_CLIP_W - aw) / (bw - aw);
				ax += t * (bx - ax);
				ay += t * (by - ay);
				aw = NEAR_CLIP_W;
			} else if (bw <= NEAR_CLIP_W) {
				const t = (NEAR_CLIP_W - aw) / (bw - aw);
				bx = ax + t * (bx - ax);
				by = ay + t * (by - ay);
				bw = NEAR_CLIP_W;
			}
			if (segmentInRect(ax / aw, ay / aw, bx / bw, by / bw, camera.width, camera.height))
				return true;
		}
		return false;
	}
	const points = coordinates.map(camera.project);
	const [only] = points;
	if (points.length === 1 && only) return pointInRect(only.x, only.y, camera.width, camera.height);
	// Both neighbours of a loop index inside `points` exist.
	for (let i = 1; i < points.length; i++) {
		const previous = points[i - 1]!;
		const point = points[i]!;
		if (segmentInRect(previous.x, previous.y, point.x, point.y, camera.width, camera.height))
			return true;
	}
	return false;
}

/** Stable camera identity for snapshot comparison, without any animation state. */
export function mapReportCameraKey(camera: MapReportCamera | null): string {
	if (!camera) return 'no-view';
	return [
		camera.center[0],
		camera.center[1],
		camera.zoom,
		camera.bearing,
		camera.pitch,
		camera.width,
		camera.height,
	].join(',');
}
