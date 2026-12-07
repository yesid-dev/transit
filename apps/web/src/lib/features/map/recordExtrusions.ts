import { recordRampStep, type RecordMark, type RecordRampMode } from './recordMap';
import { MAP_RECORD_STATE } from './recordMapAnswer';
import { recordCorridorHeightFraction } from './recordMarkSizes';

type Point = readonly [number, number];

export interface PointColumn {
	id: string;
	center: Point;
	step: 0 | 1 | 2 | 3 | 4;
	height: number;
	fraction: number;
}

interface Corridor {
	id: string;
	from: string;
	to: string;
	lines: readonly string[] | undefined;
	direction: number | null | undefined;
	step: 0 | 1 | 2 | 3 | 4;
	value: number;
	points: Point[];
}

export interface CorridorStation {
	center: Point;
	lateral: Point;
	physicalHalfWidth: number;
	left: Point;
	right: Point;
	height: number;
}

export interface CorridorProfile {
	id: string;
	step: 0 | 1 | 2 | 3 | 4;
	maxHeight: number;
	stations: CorridorStation[];
	startJoined: boolean;
	endJoined: boolean;
}

const EARTH_CIRCUMFERENCE_METRES = 40_075_017;
const HALF_WIDTH_METRES = 5.5;
// Keep two-way readings side by side even where GTFS uses the same centre line.
const DIRECTION_OFFSET_METRES = 6;
// Clamp acute bends and bevel sharper corners so turns never splay wide triangles.
const MAX_MITER = 1.35;
const MIN_MITER_COS = 1 / MAX_MITER;
// Gently taper unconnected terminal caps over the outer 16% so isolated stretches avoid cliff slabs.
const DEAD_END_TAPER_FRACTION = 0.16;
const DEAD_END_TIP_SCALE = 0.25;
const radians = Math.PI / 180;

export function speedExtrusionHeight(speedKmh: number): number {
	return Math.max(4, (45 - speedKmh) * 4);
}

function mercator([longitude, latitude]: Point): Point {
	const y = Math.log(Math.tan(Math.PI / 4 + (latitude * radians) / 2));
	return [(longitude + 180) / 360, (1 - y / Math.PI) / 2];
}

function normal(a: Point, b: Point): Point {
	const x = b[0] - a[0],
		y = b[1] - a[1];
	const length = Math.hypot(x, y);
	return [-y / length, x / length];
}

function miterCosine(before: Point, after: Point): number {
	const x = before[0] + after[0],
		y = before[1] + after[1];
	const length = Math.hypot(x, y);
	return length > 0.001 ? (x * after[0] + y * after[1]) / length : 0;
}

function crossSection(point: Point, height: number, before: Point, after: Point): CorridorStation {
	const x = before[0] + after[0],
		y = before[1] + after[1];
	const length = Math.hypot(x, y);
	const [nx, ny] = length > 0.001 ? [x / length, y / length] : after;
	const cosHalf = nx * after[0] + ny * after[1];
	const miter = Math.min(MAX_MITER, 1 / Math.max(MIN_MITER_COS, cosHalf));
	const metres = Math.cosh(Math.PI * (1 - 2 * point[1])) / EARTH_CIRCUMFERENCE_METRES;
	const lateral: Point = [nx * miter, ny * miter];
	const physicalHalfWidth = HALF_WIDTH_METRES * metres;
	const center: Point = [
		point[0] + lateral[0] * DIRECTION_OFFSET_METRES * metres,
		point[1] + lateral[1] * DIRECTION_OFFSET_METRES * metres,
	];
	return {
		center,
		lateral,
		physicalHalfWidth,
		left: [center[0] - lateral[0] * physicalHalfWidth, center[1] - lateral[1] * physicalHalfWidth],
		right: [center[0] + lateral[0] * physicalHalfWidth, center[1] + lateral[1] * physicalHalfWidth],
		height,
	};
}

function endpointKey([x, y]: Point) {
	return `${x.toFixed(8)}:${y.toFixed(8)}`;
}

function continuation(before: Corridor, after: Corridor): boolean {
	return (
		before.from !== after.to &&
		before.direction === after.direction &&
		(!before.lines || !after.lines || before.lines.some((line) => after.lines?.includes(line)))
	);
}

function smooth(a: number, b: number, t: number): number {
	return a + (b - a) * t * t * (3 - 2 * t);
}

// Each measurement anchors the middle of its own GTFS section. Compatible pairs share a
// cross-section at the stop or piece boundary; multi-branch arterial stops blend to a shared
// junction elevation; unconnected dead-end caps taper smoothly instead of dropping off a cliff.
export function corridorProfiles(
	marks: readonly RecordMark[],
	options?: {
		heightValue?: (mark: RecordMark) => number;
		rampMode?: RecordRampMode;
	},
): CorridorProfile[] {
	const corridors: Corridor[] = [];
	const starts = new Map<string, Corridor[]>();
	const ends = new Map<string, Corridor[]>();
	const heightOf = options?.heightValue ?? ((mark: RecordMark) => Math.max(0, mark.value!));
	const rampMode: RecordRampMode = options?.rampMode ?? false;
	for (const mark of marks) {
		const { id, fromStop: from, toStop: to, direction, geometry } = mark;
		if (
			geometry.type !== 'LineString' ||
			mark.approximate ||
			mark.state !== MAP_RECORD_STATE.measured ||
			mark.value == null ||
			!Number.isFinite(mark.value) ||
			!from ||
			!to
		)
			continue;
		const points = geometry.coordinates
			.filter(([x, y], i, path) => {
				const previous = path[i - 1];
				return !previous || x !== previous[0] || y !== previous[1];
			})
			.map(mercator);
		const first = points[0];
		const last = points.at(-1);
		if (points.length < 2 || !first || !last) continue;
		const rawHeight = heightOf(mark);
		if (!Number.isFinite(rawHeight)) continue;
		const step = (recordRampStep(MAP_RECORD_STATE.measured, mark.value, rampMode) ?? 0) as
			| 0
			| 1
			| 2
			| 3
			| 4;
		const corridor = {
			id,
			from,
			to,
			direction,
			lines: mark.lines,
			step,
			value: Math.max(0, rawHeight),
			points,
		};
		corridors.push(corridor);
		for (const [index, key] of [
			[starts, endpointKey(first)],
			[ends, endpointKey(last)],
		] as const) {
			const existing = index.get(key);
			if (existing) existing.push(corridor);
			else index.set(key, [corridor]);
		}
	}
	const next = new Map<Corridor, Corridor>();
	const previous = new Map<Corridor, Corridor>();
	const startHeight = new Map<Corridor, number>();
	const endHeight = new Map<Corridor, number>();
	for (const [key, incoming] of ends) {
		const outgoing = starts.get(key);
		if (!outgoing) continue;
		for (const before of incoming) {
			const candidates = outgoing.filter((after) => continuation(before, after));
			const after = candidates[0];
			if (
				candidates.length !== 1 ||
				!after ||
				incoming.filter((other) => continuation(other, after)).length !== 1
			)
				continue;
			next.set(before, after);
			previous.set(after, before);
		}
		// Group compatible incoming and outgoing segments into connected junction components so
		// multi-line arterial stops meet at one shared elevation instead of cliff step-offs.
		const seenIn = new Set<Corridor>();
		const seenOut = new Set<Corridor>();
		for (const seed of incoming) {
			if (seenIn.has(seed)) continue;
			const compIn: Corridor[] = [];
			const compOut: Corridor[] = [];
			const queue: Array<{ side: 'in' | 'out'; corridor: Corridor }> = [
				{ side: 'in', corridor: seed },
			];
			seenIn.add(seed);
			while (queue.length) {
				const item = queue.shift()!;
				if (item.side === 'in') {
					compIn.push(item.corridor);
					for (const out of outgoing) {
						if (!seenOut.has(out) && continuation(item.corridor, out)) {
							seenOut.add(out);
							queue.push({ side: 'out', corridor: out });
						}
					}
				} else {
					compOut.push(item.corridor);
					for (const inc of incoming) {
						if (!seenIn.has(inc) && continuation(inc, item.corridor)) {
							seenIn.add(inc);
							queue.push({ side: 'in', corridor: inc });
						}
					}
				}
			}
			if (!compOut.length) continue;
			const totalValue =
				compIn.reduce((sum, c) => sum + c.value, 0) + compOut.reduce((sum, c) => sum + c.value, 0);
			const junction = totalValue / (compIn.length + compOut.length);
			for (const c of compIn) endHeight.set(c, junction);
			for (const c of compOut) startHeight.set(c, junction);
		}
	}
	const profiles: CorridorProfile[] = [];
	for (const corridor of corridors) {
		const { id, points, value } = corridor;
		const from = previous.get(corridor),
			to = next.get(corridor);
		const hasStart = startHeight.has(corridor);
		const hasEnd = endHeight.has(corridor);
		const start = startHeight.get(corridor) ?? value * DEAD_END_TIP_SCALE;
		const end = endHeight.get(corridor) ?? value * DEAD_END_TIP_SCALE;
		const distances = [0];
		const normals: Point[] = [];
		// `distances` gains one entry per point, so both neighbours of a loop index exist.
		for (let i = 1; i < points.length; i++) {
			const a = points[i - 1]!,
				b = points[i]!;
			distances.push(distances[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
			normals.push(normal(a, b));
		}
		const total = distances.at(-1) ?? 0;
		if (total <= 0) continue;
		const heightAt = (t: number) => {
			if (t <= 0.5) {
				if (hasStart) return smooth(start, value, t * 2);
				return t < DEAD_END_TAPER_FRACTION
					? smooth(start, value, t / DEAD_END_TAPER_FRACTION)
					: value;
			}
			if (hasEnd) return smooth(value, end, t * 2 - 1);
			return t > 1 - DEAD_END_TAPER_FRACTION
				? smooth(value, end, (t - (1 - DEAD_END_TAPER_FRACTION)) / DEAD_END_TAPER_FRACTION)
				: value;
		};
		const stations: CorridorStation[] = [];
		const sectionSteps = 10;
		// `distances` has one entry per point, every corridor keeps at least two points (checked when
		// it was built), and `i - 1` is read only once the first section has passed (i > 0).
		for (let i = 0, step = 1; i < points.length; i++) {
			const point = points[i]!;
			const before = normals[i - 1] ?? (from ? normal(from.points.at(-2)!, point) : normals[0]!);
			const after = normals[i] ?? (to ? normal(point, to.points[1]!) : before);
			const fraction = distances[i]! / total;
			while (step / sectionSteps < fraction - 1e-8) {
				const t = step++ / sectionSteps;
				const along = (t * total - distances[i - 1]!) / (distances[i]! - distances[i - 1]!);
				const a = points[i - 1]!;
				const knot: Point = [a[0] + along * (point[0] - a[0]), a[1] + along * (point[1] - a[1])];
				stations.push(crossSection(knot, heightAt(t), before, before));
			}
			if (Math.abs(step / sectionSteps - fraction) < 1e-8) step++;
			const h = heightAt(fraction);
			if (i > 0 && i < points.length - 1 && miterCosine(before, after) < MIN_MITER_COS) {
				stations.push(crossSection(point, h, before, before));
				stations.push(crossSection(point, h, after, after));
			} else {
				stations.push(crossSection(point, h, before, after));
			}
		}
		const maxHeight = stations.reduce((highest, station) => Math.max(highest, station.height), 0);
		profiles.push({
			id,
			step: corridor.step,
			maxHeight,
			stations,
			startJoined: Boolean(from),
			endJoined: Boolean(to),
		});
	}
	return profiles;
}

/**
 * Build unified 2D/3D cylinder descriptors for every measured stop or extra-wait point.
 * Sorted ascending by severity step then height so worst dots sit cleanly on top when flat.
 */
export function pointColumns(
	marks: readonly RecordMark[],
	kind: 'stops' | 'waits',
	rampMode: RecordRampMode = kind === 'stops',
): PointColumn[] {
	const columns: PointColumn[] = [];
	for (const mark of marks) {
		if (
			mark.geometry.type !== 'Point' ||
			mark.state !== MAP_RECORD_STATE.measured ||
			mark.value == null ||
			!Number.isFinite(mark.value)
		)
			continue;
		const step = (recordRampStep(MAP_RECORD_STATE.measured, mark.value, rampMode) ?? 0) as
			| 0
			| 1
			| 2
			| 3
			| 4;
		const height = kind === 'stops' ? Math.max(0, mark.value) * 0.48 : Math.max(0, mark.value);
		columns.push({
			id: mark.id,
			center: mercator(mark.geometry.coordinates),
			step,
			height,
			fraction: recordCorridorHeightFraction(height),
		});
	}
	return columns.sort((a, b) => a.step - b.step || a.height - b.height);
}
