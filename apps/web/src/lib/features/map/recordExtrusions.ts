import type { RecordMark } from './recordMap';

type Point = readonly [number, number];

interface Corridor {
	id: string;
	from: string;
	to: string;
	lines: readonly string[] | undefined;
	direction: number | null | undefined;
	value: number;
	points: Point[];
}

interface Station {
	left: Point;
	right: Point;
	height: number;
}

export interface CorridorProfile {
	id: string;
	stations: Station[];
	startJoined: boolean;
	endJoined: boolean;
}

const EARTH_CIRCUMFERENCE_METRES = 40_075_017;
const HALF_WIDTH_METRES = 5.5;
// Keep two-way readings side by side even where GTFS uses the same centre line.
const DIRECTION_OFFSET_METRES = 6;
// Crisp 8-sided prism radius for 3D stop and extra-wait columns.
const POINT_RADIUS_METRES = 20;
const OCTAGON_MAJOR = Math.cos(Math.PI / 8);
const OCTAGON_MINOR = Math.sin(Math.PI / 8);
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

function crossSection(point: Point, height: number, before: Point, after: Point): Station {
	const x = before[0] + after[0],
		y = before[1] + after[1];
	const length = Math.hypot(x, y);
	const [nx, ny] = length > 0.001 ? [x / length, y / length] : after;
	const cosHalf = nx * after[0] + ny * after[1];
	const miter = Math.min(MAX_MITER, 1 / Math.max(MIN_MITER_COS, cosHalf));
	const metres = Math.cosh(Math.PI * (1 - 2 * point[1])) / EARTH_CIRCUMFERENCE_METRES;
	const offset = (width: number): Point => [
		point[0] + nx * width * metres * miter,
		point[1] + ny * width * metres * miter,
	];
	return {
		left: offset(DIRECTION_OFFSET_METRES - HALF_WIDTH_METRES),
		right: offset(DIRECTION_OFFSET_METRES + HALF_WIDTH_METRES),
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
	options?: { heightValue?: (mark: RecordMark) => number },
): CorridorProfile[] {
	const corridors: Corridor[] = [];
	const starts = new Map<string, Corridor[]>();
	const ends = new Map<string, Corridor[]>();
	const heightOf = options?.heightValue ?? ((mark: RecordMark) => Math.max(0, mark.value!));
	for (const mark of marks) {
		const { id, fromStop: from, toStop: to, direction, geometry } = mark;
		if (
			geometry.type !== 'LineString' ||
			mark.approximate ||
			mark.state !== 3 ||
			mark.value == null ||
			!Number.isFinite(mark.value) ||
			!from ||
			!to
		)
			continue;
		const points = geometry.coordinates
			.filter(([x, y], i, path) => i === 0 || x !== path[i - 1]![0] || y !== path[i - 1]![1])
			.map(mercator);
		if (points.length < 2) continue;
		const rawHeight = heightOf(mark);
		if (!Number.isFinite(rawHeight)) continue;
		const corridor = {
			id,
			from,
			to,
			direction,
			lines: mark.lines,
			value: Math.max(0, rawHeight),
			points,
		};
		corridors.push(corridor);
		for (const [index, key] of [
			[starts, endpointKey(points[0]!)],
			[ends, endpointKey(points.at(-1)!)],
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
		if (start === 0 && value === 0 && end === 0) continue;
		const distances = [0];
		const normals: Point[] = [];
		for (let i = 1; i < points.length; i++) {
			const a = points[i - 1]!,
				b = points[i]!;
			distances.push(distances[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
			normals.push(normal(a, b));
		}
		const total = distances.at(-1)!;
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
		const stations: Station[] = [];
		const sectionSteps = 10;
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
		profiles.push({ id, stations, startJoined: Boolean(from), endJoined: Boolean(to) });
	}
	return profiles;
}

/**
 * Build a crisp 8-sided 3D prism around each measured stop or extra-wait point.
 * Four parallel cross-sections form all 8 walls and a closed octagonal roof in the corridor mesh.
 */
export function pointProfiles(
	marks: readonly RecordMark[],
	kind: 'stops' | 'waits',
): CorridorProfile[] {
	const profiles: CorridorProfile[] = [];
	for (const mark of marks) {
		if (
			mark.geometry.type !== 'Point' ||
			mark.state !== 3 ||
			mark.value == null ||
			!Number.isFinite(mark.value)
		)
			continue;
		const height = kind === 'stops' ? Math.max(0, mark.value) * 0.48 : Math.max(0, mark.value);
		if (height <= 0) continue;
		const [cx, cy] = mercator(mark.geometry.coordinates);
		const metres = Math.cosh(Math.PI * (1 - 2 * cy)) / EARTH_CIRCUMFERENCE_METRES;
		const radius = POINT_RADIUS_METRES * metres;
		const major = radius * OCTAGON_MAJOR;
		const minor = radius * OCTAGON_MINOR;
		profiles.push({
			id: mark.id,
			stations: [
				{ left: [cx - minor, cy - major], right: [cx + minor, cy - major], height },
				{ left: [cx - major, cy - minor], right: [cx + major, cy - minor], height },
				{ left: [cx - major, cy + minor], right: [cx + major, cy + minor], height },
				{ left: [cx - minor, cy + major], right: [cx + minor, cy + major], height },
			],
			startJoined: false,
			endJoined: false,
		});
	}
	return profiles;
}
