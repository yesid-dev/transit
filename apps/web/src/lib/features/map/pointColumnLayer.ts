import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import type { PointColumn } from './recordExtrusions';
import { RECORD_CORRIDOR_BLEND_ZOOM, RECORD_DETAIL_MIN_ZOOM } from './recordMap';
import {
	recordColumnPitchFactor,
	recordCorridorHeightPixels,
	recordStopRadiusPixels,
	recordStopStrokePixels,
} from './recordMarkSizes';

export const POINT_COLUMN_LAYER_ID = 'record-map-point-columns';
const CYLINDER_SIDES = 16;
const UNIT_STRIDE = 4;
const INSTANCE_STRIDE = 9;
const COLUMN_RANK_WORLD_LIFT = 0.006;
const COLUMN_DEPTH_BIAS_FLAT = 0.002;
const COLUMN_DEPTH_BIAS_PITCHED = 0.0005;

export const POINT_COLUMN_VERTEX_SOURCE = `#version 300 es
	layout(location = 0) in vec2 unitDir;
	layout(location = 1) in float unitZ;
	layout(location = 2) in float unitCap;
	layout(location = 3) in vec2 center;
	layout(location = 4) in vec3 colour;
	layout(location = 5) in vec4 meta;
	uniform mat4 matrix;
	uniform float outerRadii[5];
	uniform float innerRatios[5];
	uniform float heightScale;
	uniform float pitchFactor;
	uniform float detail;
	out vec2 vDir;
	out float vUnitZ;
	out vec3 vPigment;
	flat out float vCap;
	flat out float vInnerRatio;
	flat out float vVisible;
	void main() {
		float visible = mix(detail, 1.0, meta.z);
		vVisible = visible;
		int stepIndex = clamp(int(meta.y + 0.5), 0, 4);
		float radius = outerRadii[stepIndex] * visible;
		float rankLift = meta.w * heightScale * ${COLUMN_RANK_WORLD_LIFT};
		float elevation = (unitZ * meta.x * heightScale + rankLift) * visible;
		vec3 pos = vec3(center + unitDir * radius, elevation);
		vec4 clip = matrix * vec4(pos, 1.0);
		float depthBias = mix(${COLUMN_DEPTH_BIAS_FLAT}, ${COLUMN_DEPTH_BIAS_PITCHED}, pitchFactor) * meta.w * clip.w;
		clip.z = max(-clip.w * 0.9999, clip.z - depthBias);
		gl_Position = clip;
		vDir = unitDir;
		vUnitZ = unitZ;
		vPigment = colour;
		vCap = unitCap;
		vInnerRatio = innerRatios[stepIndex];
	}`;

export const POINT_COLUMN_FRAGMENT_SOURCE = `#version 300 es
	precision highp float;
	in vec2 vDir;
	in float vUnitZ;
	in vec3 vPigment;
	flat in float vCap;
	flat in float vInnerRatio;
	flat in float vVisible;
	uniform vec3 outlineColor;
	out vec4 fragment;
	void main() {
		if (vVisible <= 0.0) discard;
		if (vCap > 0.5) {
			float r = length(vDir);
			float aa = max(fwidth(r), 0.002);
			float ring = vInnerRatio < 0.999
				? smoothstep(vInnerRatio - aa, vInnerRatio + aa, r)
				: 0.0;
			fragment = vec4(mix(vPigment, outlineColor, ring), 1.0);
		} else {
			vec2 n = length(vDir) > 1e-6 ? normalize(vDir) : vec2(0.0, -1.0);
			float light = 0.5 + 0.5 * dot(n, normalize(vec2(-0.55, -0.83)));
			float shade = mix(0.8, 0.96, light * mix(0.75, 1.0, vUnitZ));
			fragment = vec4(vPigment * shade, 1.0);
		}
	}`;

type RGB = readonly [number, number, number];
type ScreenPoint = { x: number; y: number };

export interface CylinderGeometry {
	vertices: Float32Array;
	indices: Uint16Array;
	capIndexCount: number;
	totalIndexCount: number;
}

/**
 * Unit 16-sided cylinder with crisp separate top cap (1 center + N rim vertices)
 * and smooth radial-normal cylindrical shaft (2N vertices).
 * Cap indices come first so flat 2D frames submit only cap triangles.
 */
export function buildCylinderGeometry(sides = CYLINDER_SIDES): CylinderGeometry {
	const vertexCount = 1 + sides * 3;
	const vertices = new Float32Array(vertexCount * UNIT_STRIDE);
	const capIndexCount = sides * 3;
	const totalIndexCount = capIndexCount + sides * 6;
	const indices = new Uint16Array(totalIndexCount);

	// Vertex 0: top cap center (unitDir = 0,0, unitZ = 1, unitCap = 1)
	vertices.set([0, 0, 1, 1], 0);
	const capStart = 1;
	const topWallStart = capStart + sides;
	const botWallStart = topWallStart + sides;

	for (let k = 0; k < sides; k++) {
		const angle = (2 * Math.PI * k) / sides;
		const dx = Math.cos(angle);
		const dy = Math.sin(angle);
		vertices.set([dx, dy, 1, 1], (capStart + k) * UNIT_STRIDE);
		vertices.set([dx, dy, 1, 0], (topWallStart + k) * UNIT_STRIDE);
		vertices.set([dx, dy, 0, 0], (botWallStart + k) * UNIT_STRIDE);
	}

	let ptr = 0;
	for (let k = 0; k < sides; k++) {
		const next = (k + 1) % sides;
		indices.set([0, capStart + k, capStart + next], ptr);
		ptr += 3;
	}
	for (let k = 0; k < sides; k++) {
		const next = (k + 1) % sides;
		const t0 = topWallStart + k;
		const t1 = topWallStart + next;
		const b0 = botWallStart + k;
		const b1 = botWallStart + next;
		indices.set([t0, b0, t1, t1, b0, b1], ptr);
		ptr += 6;
	}

	return { vertices, indices, capIndexCount, totalIndexCount };
}

interface DrawData {
	program: WebGLProgram;
	vao: WebGLVertexArrayObject;
	buffers: WebGLBuffer[];
	matrix: WebGLUniformLocation | null;
	outerRadii: WebGLUniformLocation | null;
	innerRatios: WebGLUniformLocation | null;
	heightScale: WebGLUniformLocation | null;
	pitchFactor: WebGLUniformLocation | null;
	detail: WebGLUniformLocation | null;
	outlineColor: WebGLUniformLocation | null;
}

function makeProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
	const program = gl.createProgram();
	if (!program) return null;
	for (const [type, source] of [
		[gl.VERTEX_SHADER, POINT_COLUMN_VERTEX_SOURCE],
		[gl.FRAGMENT_SHADER, POINT_COLUMN_FRAGMENT_SOURCE],
	] as const) {
		const shader = gl.createShader(type);
		if (!shader) {
			gl.deleteProgram(program);
			return null;
		}
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		gl.attachShader(program, shader);
		gl.deleteShader(shader);
	}
	gl.linkProgram(program);
	if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
	gl.deleteProgram(program);
	return null;
}

export interface PointColumnRenderMark {
	id: string;
	state: 3;
	step: 0 | 1 | 2 | 3 | 4;
	size: number;
}

export interface PointColumnPickItem {
	id: string;
	x: number;
	y: number;
	step: 0 | 1 | 2 | 3 | 4;
	height: number;
	fraction: number;
	overview: boolean;
	rank?: number;
}

export interface PointColumnPickState {
	items: readonly PointColumnPickItem[];
	matrix: ArrayLike<number>;
	width: number;
	height: number;
	zoom: number;
	waits: boolean;
	heightScale: number;
	pitchFactor?: number;
	detail: number;
}

const MIN_HIT_RADIUS_PX = 5;

function projectPoint(matrix: ArrayLike<number>, x: number, y: number, z: number) {
	const cx = matrix[0]! * x + matrix[4]! * y + matrix[8]! * z + matrix[12]!;
	const cy = matrix[1]! * x + matrix[5]! * y + matrix[9]! * z + matrix[13]!;
	const cz = matrix[2]! * x + matrix[6]! * y + matrix[10]! * z + matrix[14]!;
	const cw = matrix[3]! * x + matrix[7]! * y + matrix[11]! * z + matrix[15]!;
	return [cx / cw, cy / cw, cz / cw, cw] as const;
}

/**
 * Pure 2D and 3D column picker.
 * - Flat 2D (heightScale === 0): matches projected screen dot with a 5 px minimum hit radius,
 *   preferring direct visual hits and higher severity/height on top.
 * - Pitched 3D (heightScale > 0): analytic ray-cylinder intersection against both the circular
 *   top cap and the vertical cylinder shaft, preferring the nearest camera depth.
 */
export function pickPointColumnAt(
	state: PointColumnPickState,
	point: ScreenPoint,
	minHitRadiusPx = MIN_HIT_RADIUS_PX,
): string | undefined {
	const { items, matrix, width, height, zoom, waits, heightScale, detail } = state;
	if (!items.length || width <= 0 || height <= 0) return undefined;
	const strokePx = recordStopStrokePixels(zoom, waits);
	const outerPxByStep = [0, 1, 2, 3, 4].map(
		(step) => recordStopRadiusPixels(zoom, step, waits) + strokePx,
	);

	if (heightScale <= 0) {
		let bestExact: {
			id: string;
			step: number;
			height: number;
			rank: number;
			dist: number;
		} | null = null;
		let bestComfort: {
			id: string;
			step: number;
			height: number;
			rank: number;
			dist: number;
		} | null = null;
		for (const item of items) {
			const visible = item.overview ? 1 : detail;
			if (visible <= 0) continue;
			const [ndcX, ndcY, , w] = projectPoint(matrix, item.x, item.y, 0);
			if (w <= 0) continue;
			const sx = (ndcX + 1) * 0.5 * width;
			const sy = (1 - ndcY) * 0.5 * height;
			const dist = Math.hypot(point.x - sx, point.y - sy);
			const outerPx = outerPxByStep[item.step]! * visible;
			const comfortPx = Math.max(outerPx, minHitRadiusPx);
			if (dist > comfortPx) continue;
			const better = (
				prev: { step: number; height: number; rank: number; dist: number } | null,
				cand: { step: number; height: number; rank: number; dist: number },
			) =>
				!prev ||
				cand.step > prev.step ||
				(cand.step === prev.step && cand.height > prev.height) ||
				(cand.step === prev.step && cand.height === prev.height && cand.rank > prev.rank) ||
				(cand.step === prev.step &&
					cand.height === prev.height &&
					cand.rank === prev.rank &&
					cand.dist < prev.dist);
			const candidate = {
				id: item.id,
				step: item.step,
				height: item.height,
				rank: item.rank ?? 0,
				dist,
			};
			if (dist <= Math.max(outerPx, 2.5)) {
				if (better(bestExact, candidate)) bestExact = candidate;
			} else if (better(bestComfort, candidate)) {
				bestComfort = candidate;
			}
		}
		return bestExact?.id ?? bestComfort?.id;
	}

	const px = (2 * point.x) / width - 1;
	const py = 1 - (2 * point.y) / height;
	const xOffset = (i: number) => matrix[i]! - px * matrix[i + 3]!;
	const yOffset = (i: number) => matrix[i + 1]! - py * matrix[i + 3]!;
	const a = xOffset(0),
		b = xOffset(4),
		c = yOffset(0),
		d = yOffset(4);
	const determinant = a * d - b * c;
	if (Math.abs(determinant) < 1e-8) return undefined;
	const horizontal = (z: number) => {
		const rx = -xOffset(8) * z - xOffset(12);
		const ry = -yOffset(8) * z - yOffset(12);
		return [(rx * d - b * ry) / determinant, (a * ry - c * rx) / determinant] as const;
	};
	const maxZ = heightScale * (1 + COLUMN_RANK_WORLD_LIFT);
	const [groundX, groundY] = horizontal(0);
	const [roofX, roofY] = horizontal(maxZ);
	const worldScale = 512 * 2 ** zoom;
	const hitMercatorByStep = outerPxByStep.map(
		(outerPx) => Math.max(outerPx, minHitRadiusPx) / worldScale,
	);
	const maxHitR = Math.max(...hitMercatorByStep);
	const minX = Math.min(groundX, roofX) - maxHitR;
	const maxX = Math.max(groundX, roofX) + maxHitR;
	const minY = Math.min(groundY, roofY) - maxHitR;
	const maxY = Math.max(groundY, roofY) + maxHitR;

	let bestId: string | undefined;
	let bestDepth = 1;
	const rayDxPerZ = (roofX - groundX) / maxZ;
	const rayDyPerZ = (roofY - groundY) / maxZ;
	const pitchFactor = state.pitchFactor ?? 1;
	const biasScale =
		COLUMN_DEPTH_BIAS_FLAT + (COLUMN_DEPTH_BIAS_PITCHED - COLUMN_DEPTH_BIAS_FLAT) * pitchFactor;
	const biasedDepth = (rawNdcZ: number, rank: number) =>
		Math.max(-0.9999, rawNdcZ - biasScale * rank);

	for (const item of items) {
		const visible = item.overview ? 1 : detail;
		if (visible <= 0) continue;
		if (item.x < minX || item.x > maxX || item.y < minY || item.y > maxY) continue;
		const hitR = hitMercatorByStep[item.step]! * visible;
		const rank = item.rank ?? 0;
		const rankLift = rank * heightScale * COLUMN_RANK_WORLD_LIFT * visible;
		const botZ = rankLift;
		const topZ = item.fraction * heightScale * visible + rankLift;
		const shaftH = topZ - botZ;

		// 1. Circular top cap intersection at z = topZ.
		const capX = groundX + rayDxPerZ * topZ;
		const capY = groundY + rayDyPerZ * topZ;
		if (Math.hypot(capX - item.x, capY - item.y) <= hitR) {
			const [, , rawNdcZ, w] = projectPoint(matrix, capX, capY, topZ);
			const ndcZ = biasedDepth(rawNdcZ, rank);
			if (w > 0 && ndcZ >= -1 && ndcZ < bestDepth) {
				bestDepth = ndcZ;
				bestId = item.id;
			}
		}

		// 2. Analytic cylinder shaft intersection for z in [botZ, topZ].
		if (shaftH > 0) {
			const sx = groundX + rayDxPerZ * botZ - item.x;
			const sy = groundY + rayDyPerZ * botZ - item.y;
			const dx = rayDxPerZ * shaftH;
			const dy = rayDyPerZ * shaftH;
			const qa = dx * dx + dy * dy;
			const qb = sx * dx + sy * dy;
			const qc = sx * sx + sy * sy - hitR * hitR;
			if (qa > 1e-18) {
				const disc = qb * qb - qa * qc;
				if (disc >= 0) {
					const root = Math.sqrt(disc);
					const t0 = (-qb - root) / qa;
					const t1 = (-qb + root) / qa;
					for (const t of [t0, t1]) {
						if (t < 0 || t > 1) continue;
						const z = botZ + t * shaftH;
						const hx = groundX + rayDxPerZ * z;
						const hy = groundY + rayDyPerZ * z;
						const [, , rawNdcZ, w] = projectPoint(matrix, hx, hy, z);
						const ndcZ = biasedDepth(rawNdcZ, rank);
						if (w > 0 && ndcZ >= -1 && ndcZ < bestDepth) {
							bestDepth = ndcZ;
							bestId = item.id;
						}
					}
				}
			}
		}
	}
	return bestId;
}

interface PointColumnEntry {
	heights: () => { height: number; fraction: number }[];
	marks: () => PointColumnRenderMark[];
	pick: (point: ScreenPoint, minHitRadiusPx?: number) => string | undefined;
}

const activeColumns = new WeakMap<MapLibreMap, PointColumnEntry>();

export function renderedPointColumnHeights(map: MapLibreMap) {
	return activeColumns.get(map)?.heights() ?? [];
}

export function renderedPointColumnMarks(map: MapLibreMap): PointColumnRenderMark[] {
	return activeColumns.get(map)?.marks() ?? [];
}

export function pickPointColumnMesh(
	map: MapLibreMap,
	point: ScreenPoint,
	minHitRadiusPx?: number,
): string | undefined {
	return activeColumns.get(map)?.pick(point, minHitRadiusPx);
}

/**
 * Smooth detail visibility factor for non-overview columns across both stops and waits,
 * avoiding abrupt binary pop-in as the camera zooms through RECORD_DETAIL_MIN_ZOOM.
 */
export function pointColumnDetailFactor(zoom: number, _waits: boolean): number {
	return Math.max(
		0,
		Math.min(
			1,
			(zoom - RECORD_CORRIDOR_BLEND_ZOOM) / (RECORD_DETAIL_MIN_ZOOM - RECORD_CORRIDOR_BLEND_ZOOM),
		),
	);
}

/**
 * Partition columns into `[...overviewColumns, ...detailColumns]` for overview draw slicing while
 * preserving each column's pre-partition sorted severity rank in `meta.w`.
 */
export function buildPointColumnInstances(
	columns: readonly PointColumn[],
	colours: ReadonlyMap<string, RGB>,
	overview?: ReadonlySet<string>,
) {
	const origin = columns[0]!.center;
	const total = Math.max(1, columns.length);
	const rankById = new Map(columns.map((col, index) => [col.id, index / total]));
	const overviewColumns = overview ? columns.filter(({ id }) => overview.has(id)) : columns;
	const detailColumns = overview ? columns.filter(({ id }) => !overview.has(id)) : [];
	const ordered = [...overviewColumns, ...detailColumns];
	const overviewCount = overviewColumns.length;
	const instanceData = new Float32Array(ordered.length * INSTANCE_STRIDE);
	const pickItems: PointColumnPickItem[] = [];

	for (const [index, col] of ordered.entries()) {
		const [r, g, b] = colours.get(col.id) ?? [0, 0, 0];
		const isOverview = !overview || overview.has(col.id);
		const x = col.center[0] - origin[0];
		const y = col.center[1] - origin[1];
		const rank = rankById.get(col.id) ?? 0;
		instanceData.set(
			[x, y, r, g, b, col.fraction, col.step, isOverview ? 1 : 0, rank],
			index * INSTANCE_STRIDE,
		);
		pickItems.push({
			id: col.id,
			x,
			y,
			step: col.step,
			height: col.height,
			fraction: col.fraction,
			overview: isOverview,
			rank,
		});
	}

	return { origin, ordered, overviewCount, instanceData, pickItems };
}

export function attachPointColumnMesh(
	map: MapLibreMap,
	columns: readonly PointColumn[],
	colours: ReadonlyMap<string, RGB>,
	{
		waits,
		outline,
		overview,
	}: {
		waits: boolean;
		outline: RGB;
		overview?: ReadonlySet<string>;
	},
) {
	if (!columns.length) return () => {};
	const { origin, ordered, overviewCount, instanceData, pickItems } = buildPointColumnInstances(
		columns,
		colours,
		overview,
	);

	const geometry = buildCylinderGeometry(CYLINDER_SIDES);
	const matrix = new Float32Array(16);
	const outerRadii = new Float32Array(5);
	const innerRatios = new Float32Array(5);
	let gpu: DrawData | undefined;
	let heightScale = 0;
	let lastPitchFactor = 0;
	let detail = 0;
	let lastZoom = 11;
	let hasFrame = false;

	const entry: PointColumnEntry = {
		heights: () =>
			!hasFrame || heightScale <= 0
				? []
				: ordered
						.slice(0, detail > 0 ? ordered.length : overviewCount)
						.map(({ height, fraction }) => ({ height, fraction })),
		marks: () => {
			if (!hasFrame) return [];
			const canvas = map.getCanvas();
			const width = canvas.clientWidth;
			const height = canvas.clientHeight;
			const visibleCount = detail > 0 ? ordered.length : overviewCount;
			const strokePx = recordStopStrokePixels(lastZoom, waits);
			const result: PointColumnRenderMark[] = [];
			for (let i = 0; i < visibleCount; i++) {
				const item = pickItems[i]!;
				const visible = item.overview ? 1 : detail;
				if (visible <= 0) continue;
				const [ndcX, ndcY, , w] = projectPoint(matrix, item.x, item.y, 0);
				if (w <= 0) continue;
				const baseFillPx = recordStopRadiusPixels(lastZoom, item.step, waits);
				const fillPx = baseFillPx * visible;
				const outerPx = (baseFillPx + strokePx) * visible;
				const sx = (ndcX + 1) * 0.5 * width;
				const sy = (1 - ndcY) * 0.5 * height;
				if (sx < -outerPx || sx > width + outerPx || sy < -outerPx || sy > height + outerPx)
					continue;
				result.push({ id: item.id, state: 3, step: item.step, size: fillPx });
			}
			return result;
		},
		pick: (point, minHitRadiusPx) => {
			if (!hasFrame) return undefined;
			const canvas = map.getCanvas();
			return pickPointColumnAt(
				{
					items: pickItems,
					matrix,
					width: canvas.clientWidth,
					height: canvas.clientHeight,
					zoom: lastZoom,
					waits,
					heightScale,
					pitchFactor: lastPitchFactor,
					detail,
				},
				point,
				minHitRadiusPx,
			);
		},
	};

	const layer: CustomLayerInterface = {
		id: POINT_COLUMN_LAYER_ID,
		type: 'custom',
		renderingMode: '3d',
		onAdd(_instance, gl) {
			if (
				typeof gl.createVertexArray !== 'function' ||
				typeof gl.drawElementsInstanced !== 'function' ||
				typeof gl.vertexAttribDivisor !== 'function'
			) {
				return;
			}
			const program = makeProgram(gl);
			if (!program) return;
			const vao = gl.createVertexArray();
			const unitBuffer = gl.createBuffer();
			const indexBuffer = gl.createBuffer();
			const instanceBuffer = gl.createBuffer();
			if (!vao || !unitBuffer || !indexBuffer || !instanceBuffer) {
				gl.deleteProgram(program);
				if (vao) gl.deleteVertexArray(vao);
				if (unitBuffer) gl.deleteBuffer(unitBuffer);
				if (indexBuffer) gl.deleteBuffer(indexBuffer);
				if (instanceBuffer) gl.deleteBuffer(instanceBuffer);
				return;
			}
			gl.bindVertexArray(vao);
			gl.bindBuffer(gl.ARRAY_BUFFER, unitBuffer);
			gl.bufferData(gl.ARRAY_BUFFER, geometry.vertices, gl.STATIC_DRAW);
			for (const [location, size, offset] of [
				[0, 2, 0],
				[1, 1, 2],
				[2, 1, 3],
			] as const) {
				gl.enableVertexAttribArray(location);
				gl.vertexAttribPointer(location, size, gl.FLOAT, false, UNIT_STRIDE * 4, offset * 4);
			}
			gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
			gl.bufferData(gl.ARRAY_BUFFER, instanceData, gl.STATIC_DRAW);
			for (const [location, size, offset] of [
				[3, 2, 0],
				[4, 3, 2],
				[5, 4, 5],
			] as const) {
				gl.enableVertexAttribArray(location);
				gl.vertexAttribPointer(location, size, gl.FLOAT, false, INSTANCE_STRIDE * 4, offset * 4);
				gl.vertexAttribDivisor(location, 1);
			}
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
			gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geometry.indices, gl.STATIC_DRAW);
			gl.bindVertexArray(null);
			gpu = {
				program,
				vao,
				buffers: [unitBuffer, indexBuffer, instanceBuffer],
				matrix: gl.getUniformLocation(program, 'matrix'),
				outerRadii: gl.getUniformLocation(program, 'outerRadii'),
				innerRatios: gl.getUniformLocation(program, 'innerRatios'),
				heightScale: gl.getUniformLocation(program, 'heightScale'),
				pitchFactor: gl.getUniformLocation(program, 'pitchFactor'),
				detail: gl.getUniformLocation(program, 'detail'),
				outlineColor: gl.getUniformLocation(program, 'outlineColor'),
			};
		},
		render(gl, { defaultProjectionData }) {
			if (!gpu) return;
			const projection = defaultProjectionData.mainMatrix;
			matrix.set(projection);
			for (let i = 0; i < 4; i++) {
				matrix[12 + i] =
					projection[i]! * origin[0] + projection[4 + i]! * origin[1] + projection[12 + i]!;
			}
			const zoom = map.getZoom();
			lastZoom = zoom;
			const ratio = map.getPixelRatio();
			const worldScale = 512 * 2 ** zoom;
			const pitchFactor = recordColumnPitchFactor(map.getPitch());
			lastPitchFactor = pitchFactor;
			const pixels = recordCorridorHeightPixels(
				gl.drawingBufferWidth / ratio,
				gl.drawingBufferHeight / ratio,
				zoom,
			);
			heightScale = (pixels * pitchFactor) / worldScale;
			detail = pointColumnDetailFactor(zoom, waits);
			const strokePx = recordStopStrokePixels(zoom, waits);
			for (let step = 0; step < 5; step++) {
				const fillPx = recordStopRadiusPixels(zoom, step, waits);
				const outerPx = fillPx + strokePx;
				outerRadii[step] = outerPx / worldScale;
				innerRatios[step] = outerPx > 0 ? fillPx / outerPx : 1;
			}
			const instanceCount = detail > 0 ? ordered.length : overviewCount;
			const indexCount = heightScale > 0 ? geometry.totalIndexCount : geometry.capIndexCount;

			gl.useProgram(gpu.program);
			gl.bindVertexArray(gpu.vao);
			gl.uniformMatrix4fv(gpu.matrix, false, matrix);
			gl.uniform1fv(gpu.outerRadii, outerRadii);
			gl.uniform1fv(gpu.innerRatios, innerRatios);
			gl.uniform1f(gpu.heightScale, heightScale);
			gl.uniform1f(gpu.pitchFactor, pitchFactor);
			gl.uniform1f(gpu.detail, detail);
			gl.uniform3f(gpu.outlineColor, outline[0], outline[1], outline[2]);
			gl.enable(gl.DEPTH_TEST);
			gl.depthMask(true);
			gl.depthFunc(gl.LEQUAL);
			gl.disable(gl.CULL_FACE);
			gl.disable(gl.BLEND);
			gl.enable(gl.POLYGON_OFFSET_FILL);
			gl.polygonOffset(-1, -1);
			if (instanceCount > 0) {
				gl.drawElementsInstanced(gl.TRIANGLES, indexCount, gl.UNSIGNED_SHORT, 0, instanceCount);
			}
			gl.disable(gl.POLYGON_OFFSET_FILL);
			gl.bindVertexArray(null);
			hasFrame = true;
			if (!activeColumns.has(map)) activeColumns.set(map, entry);
		},
		onRemove(_instance, gl) {
			if (gpu) {
				for (const buffer of gpu.buffers) gl.deleteBuffer(buffer);
				gl.deleteVertexArray(gpu.vao);
				gl.deleteProgram(gpu.program);
			}
			gpu = undefined;
			hasFrame = false;
			if (activeColumns.get(map) === entry) activeColumns.delete(map);
		},
	};

	const draw = () => {
		if (!map.getLayer(POINT_COLUMN_LAYER_ID)) map.addLayer(layer);
	};
	if (typeof map.isStyleLoaded !== 'function') return () => {};
	if (map.isStyleLoaded()) draw();
	map.on('style.load', draw);
	map.on('idle', draw);
	return () => {
		map.off('style.load', draw);
		map.off('idle', draw);
		if (map.getLayer(POINT_COLUMN_LAYER_ID)) map.removeLayer(POINT_COLUMN_LAYER_ID);
		if (activeColumns.get(map) === entry) activeColumns.delete(map);
	};
}
