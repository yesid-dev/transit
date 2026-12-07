export type Coord = readonly [number, number];

const M_PER_DEG_LAT = 111_320;
const DEFAULT_REF_LAT = 45.5;

function metersPerDegLon(refLat: number): number {
	return M_PER_DEG_LAT * Math.cos((refLat * Math.PI) / 180);
}

function bearingFromDelta(dLon: number, dLat: number, mPerDegLon: number): number {
	const x = dLon * mPerDegLon;
	const y = dLat * M_PER_DEG_LAT;
	if (x === 0 && y === 0) return 0;
	const deg = (Math.atan2(x, y) * 180) / Math.PI;
	return ((deg % 360) + 360) % 360;
}

const _lengthsCache = new WeakMap<readonly Coord[], { refLat: number; lengths: number[] }>();

export function cumulativeLengths(coords: readonly Coord[], refLat = DEFAULT_REF_LAT): number[] {
	const cached = _lengthsCache.get(coords);
	if (cached !== undefined && cached.refLat === refLat) return cached.lengths;
	const out: number[] = [];
	if (coords.length === 0) {
		return out;
	}
	const mPerDegLon = metersPerDegLon(refLat);
	out.push(0);
	// `out` gains one entry per point, so both neighbours of a loop index exist.
	for (let i = 1; i < coords.length; i++) {
		const [aLon, aLat] = coords[i - 1]!;
		const [bLon, bLat] = coords[i]!;
		out.push(out[i - 1]! + Math.hypot((bLon - aLon) * mPerDegLon, (bLat - aLat) * M_PER_DEG_LAT));
	}
	_lengthsCache.set(coords, { refLat, lengths: out });
	return out;
}

export interface PolylineProjection {
	s: number;
	point: Coord;
	distance: number;
}

export function projectToPolyline(
	coords: readonly Coord[],
	point: Coord,
	lengths?: readonly number[],
	refLat = DEFAULT_REF_LAT,
): PolylineProjection | null {
	if (coords.length < 2) return null;
	const cum = lengths ?? cumulativeLengths(coords, refLat);
	const mPerDegLon = metersPerDegLon(refLat);
	const [pLon, pLat] = point;
	const px = pLon * mPerDegLon;
	const py = pLat * M_PER_DEG_LAT;

	let best: PolylineProjection | null = null;
	// `cum` has one entry per point (cumulativeLengths of the same shape), as `coords` does.
	for (let i = 1; i < coords.length; i++) {
		const [aLon, aLat] = coords[i - 1]!;
		const [bLon, bLat] = coords[i]!;
		const ax = aLon * mPerDegLon;
		const ay = aLat * M_PER_DEG_LAT;
		const abx = bLon * mPerDegLon - ax;
		const aby = bLat * M_PER_DEG_LAT - ay;
		const segLenSq = abx * abx + aby * aby;
		let t = 0;
		if (segLenSq > 0) {
			t = ((px - ax) * abx + (py - ay) * aby) / segLenSq;
			t = t < 0 ? 0 : t > 1 ? 1 : t;
		}
		const distance = Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
		if (best === null || distance < best.distance) {
			const segLen = cum[i]! - cum[i - 1]!;
			best = {
				s: cum[i - 1]! + segLen * t,
				point: [aLon + (bLon - aLon) * t, aLat + (bLat - aLat) * t],
				distance,
			};
		}
	}
	return best;
}

export interface PathSample {
	coord: Coord;
	bearing: number;
}

export function walkAlong(
	coords: readonly Coord[],
	s: number,
	lengths?: readonly number[],
	refLat = DEFAULT_REF_LAT,
): PathSample | null {
	const [first] = coords;
	if (!first) return null;
	if (coords.length === 1) return { coord: first, bearing: 0 };
	const cum = lengths ?? cumulativeLengths(coords, refLat);
	const total = cum.at(-1) ?? 0;
	if (total <= 0) return { coord: first, bearing: 0 };
	const clamped = s <= 0 ? 0 : s >= total ? total : s;

	// `cum` has one entry per point, and the search keeps 1 <= low <= high < cum.length.
	let low = 1;
	let high = cum.length - 1;
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (cum[mid]! < clamped) low = mid + 1;
		else high = mid;
	}
	const i = low;
	const [aLon, aLat] = coords[i - 1]!;
	const [bLon, bLat] = coords[i]!;
	const segLen = cum[i]! - cum[i - 1]!;
	const t = segLen > 0 ? (clamped - cum[i - 1]!) / segLen : 0;
	return {
		coord: [aLon + (bLon - aLon) * t, aLat + (bLat - aLat) * t],
		bearing: bearingFromDelta(bLon - aLon, bLat - aLat, metersPerDegLon(refLat)),
	};
}
