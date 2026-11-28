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
const radians = Math.PI / 180;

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

function crossSection(point: Point, height: number, before: Point, after: Point): Station {
	const x = before[0] + after[0],
		y = before[1] + after[1];
	const length = Math.hypot(x, y);
	const [nx, ny] = length > 0.001 ? [x / length, y / length] : after;
	const miter = 1 / Math.max(0.5, nx * after[0] + ny * after[1]);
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

function stopKey(stop: string, [x, y]: Point) {
	return `${stop}:${x.toFixed(9)}:${y.toFixed(9)}`;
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

// Each measurement anchors the middle of its own GTFS section. Compatible pairs
// share a cross-section at the stop. Branches and gaps retain independent profiles.
export function corridorProfiles(marks: readonly RecordMark[]): CorridorProfile[] {
	const corridors: Corridor[] = [];
	const starts = new Map<string, Corridor[]>();
	const ends = new Map<string, Corridor[]>();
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
		const corridor = {
			id,
			from,
			to,
			direction,
			lines: mark.lines,
			value: Math.max(0, mark.value),
			points,
		};
		corridors.push(corridor);
		for (const [index, key] of [
			[starts, stopKey(from, points[0]!)],
			[ends, stopKey(to, points.at(-1)!)],
		] as const) {
			const existing = index.get(key);
			if (existing) existing.push(corridor);
			else index.set(key, [corridor]);
		}
	}
	const next = new Map<Corridor, Corridor>();
	const previous = new Map<Corridor, Corridor>();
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
	}
	const profiles: CorridorProfile[] = [];
	for (const corridor of corridors) {
		const { id, points, value } = corridor;
		const from = previous.get(corridor),
			to = next.get(corridor);
		const start = from ? (from.value + value) / 2 : value;
		const end = to ? (value + to.value) / 2 : value;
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
		const stations: Station[] = [];
		const sectionSteps = 8;
		for (let i = 0, step = 1; i < points.length; i++) {
			const point = points[i]!;
			const before = normals[i - 1] ?? (from ? normal(from.points.at(-2)!, point) : normals[0]!);
			const after = normals[i] ?? (to ? normal(point, to.points[1]!) : before);
			const fraction = distances[i]! / total;
			const heightAt = (t: number) =>
				t <= 0.5 ? smooth(start, value, t * 2) : smooth(value, end, t * 2 - 1);
			while (step / sectionSteps < fraction - 1e-8) {
				const t = step++ / sectionSteps;
				const along = (t * total - distances[i - 1]!) / (distances[i]! - distances[i - 1]!);
				const a = points[i - 1]!;
				const knot: Point = [a[0] + along * (point[0] - a[0]), a[1] + along * (point[1] - a[1])];
				stations.push(crossSection(knot, heightAt(t), before, before));
			}
			if (Math.abs(step / sectionSteps - fraction) < 1e-8) step++;
			stations.push(crossSection(point, heightAt(fraction), before, after));
		}
		profiles.push({ id, stations, startJoined: Boolean(from), endJoined: Boolean(to) });
	}
	return profiles;
}

export function corridorHeightReference(marks: readonly RecordMark[]): number | null {
	const losses = marks
		.flatMap(({ approximate, state, value }) =>
			!approximate && state === 3 && value != null && value > 0 ? [value] : [],
		)
		.sort((a, b) => a - b);
	return losses[Math.ceil(losses.length * 0.95) - 1] ?? null;
}
