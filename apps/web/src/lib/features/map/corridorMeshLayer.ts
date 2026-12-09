import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import type { CorridorProfile } from './recordExtrusions';
import {
	clearCorridorColourUpdater,
	clearCorridorSurface,
	getCorridorSurface,
	setCorridorColourUpdater,
	setCorridorSurface,
	updateRegisteredCorridorColours,
	type RecordCorridorSurface,
} from './recordLayerIds';
import {
	recordColumnPitchFactor,
	recordCorridorHeightFraction,
	recordCorridorHeightPixels,
	recordCorridorMinHalfWidthPixels,
	recordCorridorSideShadeRange,
} from './recordMarkSizes';
import {
	acquireProgram,
	applyLocalOriginMatrix,
	solveHorizontalRay,
	type RGB,
	type ScreenPoint,
} from './recordWebgl';

const layerId = 'record-map-corridor-mesh';
const stride = 11;
const CORRIDOR_RANK_WORLD_LIFT = 0.008;
const CORRIDOR_RANK_DEPTH_BIAS = 0.002;
const CORRIDOR_GRID_DIM = 32;
const CORRIDOR_GRID_THRESHOLD = 32;

export const CORRIDOR_MESH_VERTEX_SOURCE = `#version 300 es
	layout(location = 0) in vec3 centerZ;
	layout(location = 1) in vec3 lateralPhys;
	layout(location = 2) in vec3 colour;
	layout(location = 3) in vec2 meta;
	uniform mat4 matrix;
	uniform float heightScale;
	uniform float worldScale;
	uniform float minHalfWidths[5];
	out vec3 surface;
	out vec3 pigment;
	void main() {
		int stepIndex = clamp(int(meta.x + 0.5), 0, 4);
		float halfWidth = max(lateralPhys.z, minHalfWidths[stepIndex]);
		vec2 xy = centerZ.xy + lateralPhys.xy * halfWidth;
		float rankLift = meta.y * heightScale * ${CORRIDOR_RANK_WORLD_LIFT};
		vec3 world = vec3(xy, centerZ.z * heightScale + rankLift);
		surface = world * worldScale;
		pigment = colour;
		vec4 clip = matrix * vec4(world, 1.0);
		clip.z = max(-clip.w * 0.9999, clip.z - meta.y * ${CORRIDOR_RANK_DEPTH_BIAS} * clip.w);
		gl_Position = clip;
	}`;

export const CORRIDOR_MESH_FRAGMENT_SOURCE = `#version 300 es
	precision highp float;
	in vec3 surface;
	in vec3 pigment;
	out vec4 fragment;
	void main() {
		vec3 rawNormal = cross(dFdx(surface), dFdy(surface));
		float normalLen = length(rawNormal);
		vec3 n = normalLen > 1e-12 ? rawNormal / normalLen : vec3(0.0, 0.0, 1.0);
		float topness = abs(n.z);
		vec2 horiz = length(n.xy) > 1e-6 ? normalize(n.xy) : vec2(0.0, -1.0);
		float sun = 0.5 + 0.5 * dot(horiz, normalize(vec2(-0.55, -0.83)));
		float sideShade = mix(${recordCorridorSideShadeRange.shadow}, ${recordCorridorSideShadeRange.sunlit}, sun);
		fragment = vec4(pigment * mix(sideShade, 1.0, topness), 1.0);
	}`;

interface DrawData {
	program: WebGLProgram;
	vao: WebGLVertexArrayObject;
	vertexBuffer: WebGLBuffer;
	elementBuffer: WebGLBuffer;
	matrix: WebGLUniformLocation | null;
	heightScale: WebGLUniformLocation | null;
	worldScale: WebGLUniformLocation | null;
	minHalfWidths: WebGLUniformLocation | null;
}

export interface CorridorMeshRange {
	id: string;
	step: 0 | 1 | 2 | 3 | 4;
	rank: number;
	from: number;
	to: number;
	minCx: number;
	maxCx: number;
	minCy: number;
	maxCy: number;
	maxPhysHalf: number;
	maxLateral: number;
}

export interface CorridorSpatialGrid {
	readonly minX: number;
	readonly maxX: number;
	readonly minY: number;
	readonly maxY: number;
	readonly invCellW: number;
	readonly invCellH: number;
	readonly maxLateral: number;
	readonly cells: readonly (readonly number[] | undefined)[];
}

export interface CorridorPickStamp {
	marks: Uint32Array;
	generation: number;
}

export interface CorridorMeshData {
	origin: readonly [number, number];
	ordered: readonly CorridorProfile[];
	vertices: Float32Array;
	indices: Uint32Array;
	ranges: CorridorMeshRange[];
	grid?: CorridorSpatialGrid;
}

export interface CorridorPickState {
	vertices: Float32Array;
	indices: Uint32Array;
	ranges: readonly CorridorMeshRange[];
	matrix: ArrayLike<number>;
	width: number;
	height: number;
	heightScale: number;
	worldScale: number;
	minHalfWidths: ArrayLike<number>;
	grid?: CorridorSpatialGrid;
	stamp?: CorridorPickStamp;
}

function clampCell(value: number): number {
	return value <= 0 ? 0 : value >= CORRIDOR_GRID_DIM ? CORRIDOR_GRID_DIM - 1 : value | 0;
}

function buildCorridorGrid(ranges: readonly CorridorMeshRange[]): CorridorSpatialGrid | undefined {
	if (ranges.length <= CORRIDOR_GRID_THRESHOLD) return undefined;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	let maxLateral = 0;
	for (let i = 0; i < ranges.length; i++) {
		const r = ranges[i]!;
		const pad = r.maxPhysHalf * r.maxLateral;
		if (r.minCx - pad < minX) minX = r.minCx - pad;
		if (r.maxCx + pad > maxX) maxX = r.maxCx + pad;
		if (r.minCy - pad < minY) minY = r.minCy - pad;
		if (r.maxCy + pad > maxY) maxY = r.maxCy + pad;
		if (r.maxLateral > maxLateral) maxLateral = r.maxLateral;
	}
	if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
	const spanX = maxX - minX;
	const spanY = maxY - minY;
	const invCellW = spanX > 0 ? CORRIDOR_GRID_DIM / spanX : 0;
	const invCellH = spanY > 0 ? CORRIDOR_GRID_DIM / spanY : 0;
	const cells: (number[] | undefined)[] = new Array(CORRIDOR_GRID_DIM * CORRIDOR_GRID_DIM);
	for (let i = 0; i < ranges.length; i++) {
		const r = ranges[i]!;
		const pad = r.maxPhysHalf * r.maxLateral;
		const cx0 = clampCell((r.minCx - pad - minX) * invCellW);
		const cx1 = clampCell((r.maxCx + pad - minX) * invCellW);
		const cy0 = clampCell((r.minCy - pad - minY) * invCellH);
		const cy1 = clampCell((r.maxCy + pad - minY) * invCellH);
		for (let cy = cy0; cy <= cy1; cy++) {
			const rowOffset = cy * CORRIDOR_GRID_DIM;
			for (let cx = cx0; cx <= cx1; cx++) {
				const cellIndex = rowOffset + cx;
				const bucket = cells[cellIndex];
				if (bucket) bucket.push(i);
				else cells[cellIndex] = [i];
			}
		}
	}
	return { minX, maxX, minY, maxY, invCellW, invCellH, maxLateral, cells };
}

function writeCorridorColours(
	ordered: readonly CorridorProfile[],
	vertices: Float32Array,
	colours: ReadonlyMap<string, RGB>,
): void {
	let vertex = 0;
	for (let p = 0; p < ordered.length; p++) {
		const profile = ordered[p]!;
		const colour = colours.get(profile.id);
		const red = colour ? colour[0] : 0;
		const green = colour ? colour[1] : 0;
		const blue = colour ? colour[2] : 0;
		const count = profile.stations.length * 4;
		for (let i = 0; i < count; i++, vertex++) {
			const base = vertex * stride;
			vertices[base + 6] = red;
			vertices[base + 7] = green;
			vertices[base + 8] = blue;
		}
	}
}

/**
 * Build screen-space-expandable 3D corridor ribbon geometry for all measured profiles,
 * sorted ascending by severity step and height so worst corridors sit cleanly on top.
 */
export function buildCorridorMesh(
	profiles: readonly CorridorProfile[],
	colours: ReadonlyMap<string, RGB>,
): CorridorMeshData {
	const ordered = [...profiles].sort((a, b) => a.step - b.step || a.maxHeight - b.maxHeight);
	const origin = ordered[0]?.stations[0]?.center ?? [0, 0];
	const rows = ordered.reduce((total, profile) => total + profile.stations.length, 0);
	const vertices = new Float32Array(rows * 4 * stride);
	const indices = new Uint32Array(rows * 18);
	const ranges: CorridorMeshRange[] = [];
	const total = Math.max(1, ordered.length);
	let row = 0,
		index = 0;
	const face = (a: number, b: number, c: number, d: number) => {
		indices[index] = a;
		indices[index + 1] = b;
		indices[index + 2] = c;
		indices[index + 3] = c;
		indices[index + 4] = b;
		indices[index + 5] = d;
		index += 6;
	};
	for (let profileIndex = 0; profileIndex < ordered.length; profileIndex++) {
		const { id, step, stations } = ordered[profileIndex]!;
		const colour = colours.get(id);
		const red = colour ? colour[0] : 0;
		const green = colour ? colour[1] : 0;
		const blue = colour ? colour[2] : 0;
		const rank = profileIndex / total;
		const from = index;
		let minCx = Infinity,
			maxCx = -Infinity,
			minCy = Infinity,
			maxCy = -Infinity,
			maxPhysHalf = 0,
			maxLateral = 0;
		const originX = origin[0];
		const originY = origin[1];
		const stationCount = stations.length;
		for (let i = 0; i < stationCount; i++) {
			const station = stations[i]!;
			const base = row++ * 4;
			// Anchor extrusion height to real time-lost seconds so equal delays keep equal height.
			const raised = recordCorridorHeightFraction(station.height);
			const cx = station.center[0] - originX;
			const cy = station.center[1] - originY;
			const lx = station.lateral[0];
			const ly = station.lateral[1];
			const phys = station.physicalHalfWidth;
			if (cx < minCx) minCx = cx;
			if (cx > maxCx) maxCx = cx;
			if (cy < minCy) minCy = cy;
			if (cy > maxCy) maxCy = cy;
			if (phys > maxPhysHalf) maxPhysHalf = phys;
			const lateralMag = Math.hypot(lx, ly);
			if (lateralMag > maxLateral) maxLateral = lateralMag;
			let o = base * stride;
			vertices[o] = cx;
			vertices[o + 1] = cy;
			vertices[o + 2] = raised;
			vertices[o + 3] = -lx;
			vertices[o + 4] = -ly;
			vertices[o + 5] = phys;
			vertices[o + 6] = red;
			vertices[o + 7] = green;
			vertices[o + 8] = blue;
			vertices[o + 9] = step;
			vertices[o + 10] = rank;
			o += stride;
			vertices[o] = cx;
			vertices[o + 1] = cy;
			vertices[o + 2] = raised;
			vertices[o + 3] = lx;
			vertices[o + 4] = ly;
			vertices[o + 5] = phys;
			vertices[o + 6] = red;
			vertices[o + 7] = green;
			vertices[o + 8] = blue;
			vertices[o + 9] = step;
			vertices[o + 10] = rank;
			o += stride;
			vertices[o] = cx;
			vertices[o + 1] = cy;
			vertices[o + 2] = 0;
			vertices[o + 3] = -lx;
			vertices[o + 4] = -ly;
			vertices[o + 5] = phys;
			vertices[o + 6] = red;
			vertices[o + 7] = green;
			vertices[o + 8] = blue;
			vertices[o + 9] = step;
			vertices[o + 10] = rank;
			o += stride;
			vertices[o] = cx;
			vertices[o + 1] = cy;
			vertices[o + 2] = 0;
			vertices[o + 3] = lx;
			vertices[o + 4] = ly;
			vertices[o + 5] = phys;
			vertices[o + 6] = red;
			vertices[o + 7] = green;
			vertices[o + 8] = blue;
			vertices[o + 9] = step;
			vertices[o + 10] = rank;
			if (i > 0) {
				face(base - 4, base - 3, base, base + 1);
				face(base - 4, base, base - 2, base + 2);
				face(base - 3, base - 1, base + 1, base + 3);
			}
			if (i === 0 || i === stationCount - 1) face(base, base + 1, base + 2, base + 3);
		}
		ranges.push({
			id,
			step,
			rank,
			from,
			to: index,
			minCx,
			maxCx,
			minCy,
			maxCy,
			maxPhysHalf,
			maxLateral,
		});
	}
	return {
		origin,
		ordered,
		vertices,
		indices: indices.subarray(0, index),
		ranges,
		grid: buildCorridorGrid(ranges),
	};
}

/**
 * Pure 3D corridor picker matching the vertex shader's screen-space minimum ribbon half-width.
 * Prefers direct hits on the rendered ribbon geometry, falling back to an optional comfort radius.
 */
export function pickCorridorAt(
	state: CorridorPickState,
	point: ScreenPoint,
	minHitRadiusPx = 0,
): string | undefined {
	const {
		vertices,
		indices,
		ranges,
		matrix,
		width,
		height,
		heightScale,
		worldScale,
		minHalfWidths,
	} = state;
	if (!ranges.length || matrix.length < 16 || width <= 0 || height <= 0) return undefined;
	const px = (2 * point.x) / width - 1;
	const py = 1 - (2 * point.y) / height;
	// Intersect the screen ray with the ground and its highest possible roof.
	// Corridors outside that horizontal interval cannot be hit.
	const ray = solveHorizontalRay(matrix, px, py);
	if (!ray) return undefined;
	const { groundX, groundY, dxPerZ, dyPerZ } = ray;
	const roofX = groundX + dxPerZ * heightScale;
	const roofY = groundY + dyPerZ * heightScale;
	const left = Math.min(groundX, roofX),
		right = Math.max(groundX, roofX);
	const top = Math.min(groundY, roofY),
		bottom = Math.max(groundY, roofY);
	const comfortFloor = minHitRadiusPx > 0 && worldScale > 0 ? minHitRadiusPx / worldScale : 0;

	// The matrix has 16 entries: checked on entry.
	const m0 = matrix[0]!,
		m1 = matrix[1]!,
		m2 = matrix[2]!,
		m3 = matrix[3]!;
	const m4 = matrix[4]!,
		m5 = matrix[5]!,
		m6 = matrix[6]!,
		m7 = matrix[7]!;
	const m8 = matrix[8]!,
		m9 = matrix[9]!,
		m10 = matrix[10]!,
		m11 = matrix[11]!;
	const m12 = matrix[12]!,
		m13 = matrix[13]!,
		m14 = matrix[14]!,
		m15 = matrix[15]!;

	const testRange = (range: CorridorMeshRange, minHalf: number): number | undefined => {
		let best = Infinity;
		const rankLift = range.rank * heightScale * CORRIDOR_RANK_WORLD_LIFT;
		const rankBias = range.rank * CORRIDOR_RANK_DEPTH_BIAS;
		// buildCorridorMesh writes every vertex a range's indices name, three indices per triangle.
		for (let i = range.from; i < range.to; i += 3) {
			const oa = indices[i]! * stride;
			const ha = Math.max(vertices[oa + 5]!, minHalf);
			const xa = vertices[oa]! + vertices[oa + 3]! * ha;
			const ya = vertices[oa + 1]! + vertices[oa + 4]! * ha;
			const za = vertices[oa + 2]! * heightScale + rankLift;
			const aw = m3 * xa + m7 * ya + m11 * za + m15;
			if (aw <= 0) continue;

			const ob = indices[i + 1]! * stride;
			const hb = Math.max(vertices[ob + 5]!, minHalf);
			const xb = vertices[ob]! + vertices[ob + 3]! * hb;
			const yb = vertices[ob + 1]! + vertices[ob + 4]! * hb;
			const zb = vertices[ob + 2]! * heightScale + rankLift;
			const bw = m3 * xb + m7 * yb + m11 * zb + m15;
			if (bw <= 0) continue;

			const oc = indices[i + 2]! * stride;
			const hc = Math.max(vertices[oc + 5]!, minHalf);
			const xc = vertices[oc]! + vertices[oc + 3]! * hc;
			const yc = vertices[oc + 1]! + vertices[oc + 4]! * hc;
			const zc = vertices[oc + 2]! * heightScale + rankLift;
			const cw = m3 * xc + m7 * yc + m11 * zc + m15;
			if (cw <= 0) continue;

			const ax = (m0 * xa + m4 * ya + m8 * za + m12) / aw;
			const bx = (m0 * xb + m4 * yb + m8 * zb + m12) / bw;
			const cx = (m0 * xc + m4 * yc + m8 * zc + m12) / cw;
			if (px < Math.min(ax, bx, cx) || px > Math.max(ax, bx, cx)) continue;

			const ay = (m1 * xa + m5 * ya + m9 * za + m13) / aw;
			const by = (m1 * xb + m5 * yb + m9 * zb + m13) / bw;
			const cy = (m1 * xc + m5 * yc + m9 * zc + m13) / cw;
			if (py < Math.min(ay, by, cy) || py > Math.max(ay, by, cy)) continue;

			const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
			if (!area) continue;
			const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / area;
			const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / area;
			if (u < 0 || v < 0 || u + v > 1) continue;

			const az = (m2 * xa + m6 * ya + m10 * za + m14) / aw;
			const bz = (m2 * xb + m6 * yb + m10 * zb + m14) / bw;
			const cz = (m2 * xc + m6 * yc + m10 * zc + m14) / cw;
			const z = az * u + bz * v + cz * (1 - u - v) - rankBias;
			if (z >= -1 && z < best) best = z;
		}
		return best < Infinity ? best : undefined;
	};

	let exactId: string | undefined;
	let exactDepth = 1;
	let exactRank = -1;
	let comfortId: string | undefined;
	let comfortDepth = 1;
	let comfortRank = -1;

	const visitRange = (range: CorridorMeshRange) => {
		const exactMin = minHalfWidths[range.step] ?? 0;
		const comfortMin = Math.max(exactMin, comfortFloor);
		const pad = Math.max(range.maxPhysHalf, comfortMin) * range.maxLateral;
		if (
			right < range.minCx - pad ||
			left > range.maxCx + pad ||
			bottom < range.minCy - pad ||
			top > range.maxCy + pad
		)
			return;
		const exactHit = testRange(range, exactMin);
		if (
			exactHit !== undefined &&
			(exactHit < exactDepth || (exactHit === exactDepth && range.rank > exactRank))
		) {
			exactDepth = exactHit;
			exactRank = range.rank;
			exactId = range.id;
		} else if (exactId === undefined && comfortMin > exactMin) {
			const comfortHit = testRange(range, comfortMin);
			if (
				comfortHit !== undefined &&
				(comfortHit < comfortDepth || (comfortHit === comfortDepth && range.rank > comfortRank))
			) {
				comfortDepth = comfortHit;
				comfortRank = range.rank;
				comfortId = range.id;
			}
		}
	};

	const grid = state.grid;
	if (grid) {
		const maxExactMin = Math.max(
			minHalfWidths[0] ?? 0,
			minHalfWidths[1] ?? 0,
			minHalfWidths[2] ?? 0,
			minHalfWidths[3] ?? 0,
			minHalfWidths[4] ?? 0,
		);
		const dynamicPad = Math.max(maxExactMin, comfortFloor) * grid.maxLateral;
		const qLeft = left - dynamicPad;
		const qRight = right + dynamicPad;
		const qTop = top - dynamicPad;
		const qBottom = bottom + dynamicPad;
		if (qRight < grid.minX || qLeft > grid.maxX || qBottom < grid.minY || qTop > grid.maxY) {
			return undefined;
		}
		const cx0 = clampCell((qLeft - grid.minX) * grid.invCellW);
		const cx1 = clampCell((qRight - grid.minX) * grid.invCellW);
		const cy0 = clampCell((qTop - grid.minY) * grid.invCellH);
		const cy1 = clampCell((qBottom - grid.minY) * grid.invCellH);
		let stampMarks: Uint32Array;
		let gen: number;
		if (state.stamp && state.stamp.marks.length >= ranges.length) {
			gen = (state.stamp.generation + 1) >>> 0;
			if (gen === 0) {
				state.stamp.marks.fill(0);
				gen = 1;
			}
			state.stamp.generation = gen;
			stampMarks = state.stamp.marks;
		} else {
			stampMarks = new Uint32Array(ranges.length);
			gen = 1;
		}
		for (let cy = cy0; cy <= cy1; cy++) {
			const rowOffset = cy * CORRIDOR_GRID_DIM;
			for (let cx = cx0; cx <= cx1; cx++) {
				const bucket = grid.cells[rowOffset + cx];
				if (!bucket) continue;
				for (let b = 0; b < bucket.length; b++) {
					const idx = bucket[b]!;
					if (stampMarks[idx] === gen) continue;
					stampMarks[idx] = gen;
					visitRange(ranges[idx]!);
				}
			}
		}
		return exactId ?? comfortId;
	}

	for (const range of ranges) visitRange(range);
	return exactId ?? comfortId;
}

const meshDataCache = new WeakMap<readonly CorridorProfile[], CorridorMeshData>();

/** Update corridor RGB vertex slots in-place without recompiling WebGL2 shaders. */
export function updateCorridorMeshColours(
	map: MapLibreMap,
	colours: ReadonlyMap<string, RGB>,
): boolean {
	return updateRegisteredCorridorColours(map, colours);
}

export function attachCorridorMesh(
	map: MapLibreMap,
	profiles: readonly CorridorProfile[],
	colours: ReadonlyMap<string, RGB>,
	options?: { readonly onFirstFrame?: () => void },
) {
	if (!profiles.length) return () => {};
	let meshData = meshDataCache.get(profiles);
	if (meshData) {
		writeCorridorColours(meshData.ordered, meshData.vertices, colours);
	} else {
		meshData = buildCorridorMesh(profiles, colours);
		meshDataCache.set(profiles, meshData);
	}
	const { origin, ordered, vertices, indices, ranges, grid } = meshData;
	const stamp: CorridorPickStamp | undefined = grid
		? { marks: new Uint32Array(ranges.length), generation: 0 }
		: undefined;
	const matrix = new Float32Array(16);
	const minHalfWidths = new Float32Array(5);
	let gpu: DrawData | undefined;
	let coloursDirty = false;
	let firstFrameReported = false;
	let heightScale = 0;
	let worldScale = 512 * 2 ** 11;

	function updateColours(nextColours: ReadonlyMap<string, RGB>) {
		writeCorridorColours(ordered, vertices, nextColours);
		coloursDirty = true;
		map.triggerRepaint?.();
	}
	setCorridorColourUpdater(map, updateColours);

	const surface: RecordCorridorSurface = {
		heights: () =>
			heightScale <= 0
				? []
				: ordered.map(({ maxHeight }) => ({
						height: maxHeight,
						fraction: recordCorridorHeightFraction(maxHeight),
					})),
		pick: (point, minHitRadiusPx = 0) => {
			const canvas = map.getCanvas();
			return pickCorridorAt(
				{
					vertices,
					indices,
					ranges,
					matrix,
					width: canvas.clientWidth,
					height: canvas.clientHeight,
					heightScale,
					worldScale,
					minHalfWidths,
					grid,
					stamp,
				},
				point,
				minHitRadiusPx,
			);
		},
	};
	const layer: CustomLayerInterface = {
		id: layerId,
		type: 'custom',
		renderingMode: '3d',
		onAdd(_instance, gl) {
			const program = acquireProgram(
				gl,
				'record-corridor-mesh',
				CORRIDOR_MESH_VERTEX_SOURCE,
				CORRIDOR_MESH_FRAGMENT_SOURCE,
			);
			const vao = gl.createVertexArray();
			const vertex = gl.createBuffer(),
				element = gl.createBuffer();
			if (!program || !vao || !vertex || !element) {
				gl.deleteVertexArray(vao);
				gl.deleteBuffer(vertex);
				gl.deleteBuffer(element);
				return;
			}
			gl.bindVertexArray(vao);
			gl.bindBuffer(gl.ARRAY_BUFFER, vertex);
			gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
			for (const [location, size, offset] of [
				[0, 3, 0],
				[1, 3, 3],
				[2, 3, 6],
				[3, 2, 9],
			] as const) {
				gl.enableVertexAttribArray(location);
				gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride * 4, offset * 4);
			}
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, element);
			gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
			gl.bindVertexArray(null);
			coloursDirty = false;
			gpu = {
				program,
				vao,
				vertexBuffer: vertex,
				elementBuffer: element,
				matrix: gl.getUniformLocation(program, 'matrix'),
				heightScale: gl.getUniformLocation(program, 'heightScale'),
				worldScale: gl.getUniformLocation(program, 'worldScale'),
				minHalfWidths: gl.getUniformLocation(program, 'minHalfWidths'),
			};
		},
		render(gl, { defaultProjectionData }) {
			if (!gpu) return;
			if (coloursDirty) {
				gl.bindBuffer(gl.ARRAY_BUFFER, gpu.vertexBuffer);
				if (typeof gl.bufferSubData === 'function') gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices);
				else gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
				coloursDirty = false;
			}
			applyLocalOriginMatrix(matrix, defaultProjectionData.mainMatrix, origin);
			const zoom = map.getZoom();
			const ratio = map.getPixelRatio();
			worldScale = 512 * 2 ** zoom;
			const pixels = recordCorridorHeightPixels(
				gl.drawingBufferWidth / ratio,
				gl.drawingBufferHeight / ratio,
				zoom,
			);
			heightScale = (pixels * recordColumnPitchFactor(map.getPitch())) / worldScale;
			for (let step = 0; step < 5; step++) {
				minHalfWidths[step] = recordCorridorMinHalfWidthPixels(step) / worldScale;
			}
			gl.useProgram(gpu.program);
			gl.bindVertexArray(gpu.vao);
			gl.uniformMatrix4fv(gpu.matrix, false, matrix);
			gl.uniform1f(gpu.heightScale, heightScale);
			gl.uniform1f(gpu.worldScale, worldScale);
			gl.uniform1fv(gpu.minHalfWidths, minHalfWidths);
			gl.enable(gl.DEPTH_TEST);
			gl.depthMask(true);
			gl.depthFunc(gl.LEQUAL);
			gl.disable(gl.CULL_FACE);
			gl.disable(gl.BLEND);
			gl.enable(gl.POLYGON_OFFSET_FILL);
			gl.polygonOffset(-1, -1);
			gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_INT, 0);
			gl.disable(gl.POLYGON_OFFSET_FILL);
			gl.bindVertexArray(null);
			if (indices.length > 0 && getCorridorSurface(map) !== surface) {
				setCorridorSurface(map, surface);
			}
			if (!firstFrameReported) {
				firstFrameReported = true;
				options?.onFirstFrame?.();
			}
		},
		onRemove(_instance, gl) {
			if (gpu) {
				gl.deleteBuffer(gpu.vertexBuffer);
				gl.deleteBuffer(gpu.elementBuffer);
				gl.deleteVertexArray(gpu.vao);
			}
			gpu = undefined;
			clearCorridorSurface(map, surface);
		},
	};
	const draw = () => {
		if (!map.getLayer(layerId)) map.addLayer(layer);
	};
	if (map.isStyleLoaded()) draw();
	map.on('style.load', draw);
	map.on('idle', draw);
	return () => {
		map.off('style.load', draw);
		map.off('idle', draw);
		clearCorridorColourUpdater(map, updateColours);
		if (map.getLayer(layerId)) map.removeLayer(layerId);
		clearCorridorSurface(map, surface);
	};
}
