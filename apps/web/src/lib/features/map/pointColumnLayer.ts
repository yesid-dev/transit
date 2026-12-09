import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import type { PointColumn } from './recordExtrusions';
import {
	clearPointColumnSurface,
	getPointColumnSurface,
	POINT_COLUMN_LAYER_ID,
	setPointColumnSurface,
	type RecordPointColumnSurface,
} from './recordLayerIds';
import { MAP_RECORD_STATE } from './recordMapAnswer';
import {
	RECORD_CORRIDOR_BLEND_ZOOM,
	RECORD_DETAIL_MIN_ZOOM,
	recordColumnPitchFactor,
	recordCorridorHeightPixels,
	recordStopRadiusPixels,
	recordStopStrokePixels,
} from './recordMarkSizes';
import {
	acquireProgram,
	applyLocalOriginMatrix,
	solveHorizontalRay,
	type RGB,
	type ScreenPoint,
} from './recordWebgl';

export { POINT_COLUMN_LAYER_ID };
const CYLINDER_SIDES = 16;
const UNIT_STRIDE = 4;
const INSTANCE_STRIDE = 9;
const COLUMN_RANK_WORLD_LIFT = 0.006;
const COLUMN_DEPTH_BIAS_FLAT = 0.002;
const COLUMN_DEPTH_BIAS_PITCHED = 0.0005;
const COLUMN_GRID_DIM = 32;
const COLUMN_GRID_THRESHOLD = 64;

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

let defaultCylinderGeometry: CylinderGeometry | undefined;

function sharedCylinderGeometry(): CylinderGeometry {
	return (defaultCylinderGeometry ??= buildCylinderGeometry(CYLINDER_SIDES));
}

interface DrawData {
	program: WebGLProgram;
	vao: WebGLVertexArrayObject;
	unitBuffer: WebGLBuffer;
	indexBuffer: WebGLBuffer;
	instanceBuffer: WebGLBuffer;
	matrix: WebGLUniformLocation | null;
	outerRadii: WebGLUniformLocation | null;
	innerRatios: WebGLUniformLocation | null;
	heightScale: WebGLUniformLocation | null;
	pitchFactor: WebGLUniformLocation | null;
	detail: WebGLUniformLocation | null;
	outlineColor: WebGLUniformLocation | null;
}

export interface PointColumnRenderMark {
	id: string;
	state: typeof MAP_RECORD_STATE.measured;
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

export interface PointColumnSpatialGrid {
	readonly minX: number;
	readonly maxX: number;
	readonly minY: number;
	readonly maxY: number;
	readonly invCellW: number;
	readonly invCellH: number;
	readonly cells: readonly (readonly number[] | undefined)[];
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
	grid?: PointColumnSpatialGrid;
}

function clampColumnCell(value: number): number {
	return value <= 0 ? 0 : value >= COLUMN_GRID_DIM ? COLUMN_GRID_DIM - 1 : value | 0;
}

function buildPointColumnGrid(
	items: readonly PointColumnPickItem[],
): PointColumnSpatialGrid | undefined {
	if (items.length <= COLUMN_GRID_THRESHOLD) return undefined;
	let minX = Infinity;
	let maxX = -Infinity;
	let minY = Infinity;
	let maxY = -Infinity;
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		if (item.x < minX) minX = item.x;
		if (item.x > maxX) maxX = item.x;
		if (item.y < minY) minY = item.y;
		if (item.y > maxY) maxY = item.y;
	}
	if (!Number.isFinite(minX) || !Number.isFinite(minY)) return undefined;
	const spanX = maxX - minX;
	const spanY = maxY - minY;
	const invCellW = spanX > 0 ? COLUMN_GRID_DIM / spanX : 0;
	const invCellH = spanY > 0 ? COLUMN_GRID_DIM / spanY : 0;
	const cells: (number[] | undefined)[] = new Array(COLUMN_GRID_DIM * COLUMN_GRID_DIM);
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const cx = clampColumnCell((item.x - minX) * invCellW);
		const cy = clampColumnCell((item.y - minY) * invCellH);
		const cellIndex = cy * COLUMN_GRID_DIM + cx;
		const bucket = cells[cellIndex];
		if (bucket) bucket.push(i);
		else cells[cellIndex] = [i];
	}
	return { minX, maxX, minY, maxY, invCellW, invCellH, cells };
}

function visitColumnGrid(
	grid: PointColumnSpatialGrid,
	items: readonly PointColumnPickItem[],
	minX: number,
	maxX: number,
	minY: number,
	maxY: number,
	visit: (item: PointColumnPickItem) => void,
): void {
	if (maxX < grid.minX || minX > grid.maxX || maxY < grid.minY || minY > grid.maxY) return;
	const cx0 = clampColumnCell((minX - grid.minX) * grid.invCellW);
	const cx1 = clampColumnCell((maxX - grid.minX) * grid.invCellW);
	const cy0 = clampColumnCell((minY - grid.minY) * grid.invCellH);
	const cy1 = clampColumnCell((maxY - grid.minY) * grid.invCellH);
	for (let cy = cy0; cy <= cy1; cy++) {
		const rowOffset = cy * COLUMN_GRID_DIM;
		for (let cx = cx0; cx <= cx1; cx++) {
			const bucket = grid.cells[rowOffset + cx];
			if (!bucket) continue;
			for (let b = 0; b < bucket.length; b++) {
				visit(items[bucket[b]!]!);
			}
		}
	}
}

const MIN_HIT_RADIUS_PX = 5;

function isBetterFlatHit(
	candStep: number,
	candHeight: number,
	candRank: number,
	candDist: number,
	prevId: string | undefined,
	prevStep: number,
	prevHeight: number,
	prevRank: number,
	prevDist: number,
): boolean {
	return (
		prevId === undefined ||
		candStep > prevStep ||
		(candStep === prevStep && candHeight > prevHeight) ||
		(candStep === prevStep && candHeight === prevHeight && candRank > prevRank) ||
		(candStep === prevStep &&
			candHeight === prevHeight &&
			candRank === prevRank &&
			candDist < prevDist)
	);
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
	if (!items.length || matrix.length < 16 || width <= 0 || height <= 0) return undefined;
	const strokePx = recordStopStrokePixels(zoom, waits);
	const o0 = recordStopRadiusPixels(zoom, 0, waits) + strokePx;
	const o1 = recordStopRadiusPixels(zoom, 1, waits) + strokePx;
	const o2 = recordStopRadiusPixels(zoom, 2, waits) + strokePx;
	const o3 = recordStopRadiusPixels(zoom, 3, waits) + strokePx;
	const o4 = recordStopRadiusPixels(zoom, 4, waits) + strokePx;

	// The matrix has 16 entries: checked on entry.
	const m0 = matrix[0]!,
		m1 = matrix[1]!,
		m2 = matrix[2]!,
		m3 = matrix[3]!;
	const m4 = matrix[4]!,
		m5 = matrix[5]!,
		m6 = matrix[6]!,
		m7 = matrix[7]!;
	const m10 = matrix[10]!,
		m11 = matrix[11]!;
	const m12 = matrix[12]!,
		m13 = matrix[13]!,
		m14 = matrix[14]!,
		m15 = matrix[15]!;

	if (heightScale <= 0) {
		const halfW = 0.5 * width;
		const halfH = 0.5 * height;
		let exactId: string | undefined;
		let exactStep = -1;
		let exactHeight = -Infinity;
		let exactRank = -Infinity;
		let exactDist = Infinity;
		let comfortId: string | undefined;
		let comfortStep = -1;
		let comfortHeight = -Infinity;
		let comfortRank = -Infinity;
		let comfortDist = Infinity;

		const visitFlatItem = (item: PointColumnPickItem) => {
			const visible = item.overview ? 1 : detail;
			if (visible <= 0) return;
			const ix = item.x;
			const iy = item.y;
			const w = m3 * ix + m7 * iy + m15;
			if (w <= 0) return;
			const invW = 1 / w;
			const sx = ((m0 * ix + m4 * iy + m12) * invW + 1) * halfW;
			const sy = (1 - (m1 * ix + m5 * iy + m13) * invW) * halfH;
			const dx = point.x - sx;
			const dy = point.y - sy;
			const baseOuter =
				item.step === 0
					? o0
					: item.step === 1
						? o1
						: item.step === 2
							? o2
							: item.step === 3
								? o3
								: o4;
			const outerPx = baseOuter * visible;
			const comfortPx = outerPx > minHitRadiusPx ? outerPx : minHitRadiusPx;
			const distSq = dx * dx + dy * dy;
			if (distSq > comfortPx * comfortPx) return;
			const dist = Math.sqrt(distSq);
			const rank = item.rank ?? 0;
			const exactPx = outerPx > 2.5 ? outerPx : 2.5;
			if (dist <= exactPx) {
				if (
					isBetterFlatHit(
						item.step,
						item.height,
						rank,
						dist,
						exactId,
						exactStep,
						exactHeight,
						exactRank,
						exactDist,
					)
				) {
					exactId = item.id;
					exactStep = item.step;
					exactHeight = item.height;
					exactRank = rank;
					exactDist = dist;
				}
			} else if (
				isBetterFlatHit(
					item.step,
					item.height,
					rank,
					dist,
					comfortId,
					comfortStep,
					comfortHeight,
					comfortRank,
					comfortDist,
				)
			) {
				comfortId = item.id;
				comfortStep = item.step;
				comfortHeight = item.height;
				comfortRank = rank;
				comfortDist = dist;
			}
		};

		const grid = state.grid;
		if (grid) {
			const px = (2 * point.x) / width - 1;
			const py = 1 - (2 * point.y) / height;
			const maxPx = Math.max(o0, o1, o2, o3, o4, minHitRadiusPx, 2.5);
			const cRay = solveHorizontalRay(matrix, px, py);
			const xRay = cRay ? solveHorizontalRay(matrix, px + (2 * maxPx) / width, py) : undefined;
			const yRay = cRay ? solveHorizontalRay(matrix, px, py - (2 * maxPx) / height) : undefined;
			if (cRay && xRay && yRay) {
				const padX = Math.abs(xRay.groundX - cRay.groundX) + Math.abs(yRay.groundX - cRay.groundX);
				const padY = Math.abs(xRay.groundY - cRay.groundY) + Math.abs(yRay.groundY - cRay.groundY);
				visitColumnGrid(
					grid,
					items,
					cRay.groundX - padX,
					cRay.groundX + padX,
					cRay.groundY - padY,
					cRay.groundY + padY,
					visitFlatItem,
				);
				return exactId ?? comfortId;
			}
		}

		for (const item of items) visitFlatItem(item);
		return exactId ?? comfortId;
	}

	const px = (2 * point.x) / width - 1;
	const py = 1 - (2 * point.y) / height;
	const ray = solveHorizontalRay(matrix, px, py);
	if (!ray) return undefined;
	const { groundX, groundY, dxPerZ: rayDxPerZ, dyPerZ: rayDyPerZ } = ray;
	const maxZ = heightScale * (1 + COLUMN_RANK_WORLD_LIFT);
	const roofX = groundX + rayDxPerZ * maxZ;
	const roofY = groundY + rayDyPerZ * maxZ;
	const worldScale = 512 * 2 ** zoom;
	const r0 = Math.max(o0, minHitRadiusPx) / worldScale;
	const r1 = Math.max(o1, minHitRadiusPx) / worldScale;
	const r2 = Math.max(o2, minHitRadiusPx) / worldScale;
	const r3 = Math.max(o3, minHitRadiusPx) / worldScale;
	const r4 = Math.max(o4, minHitRadiusPx) / worldScale;
	const maxHitR = Math.max(r0, r1, r2, r3, r4);
	const minX = Math.min(groundX, roofX) - maxHitR;
	const maxX = Math.max(groundX, roofX) + maxHitR;
	const minY = Math.min(groundY, roofY) - maxHitR;
	const maxY = Math.max(groundY, roofY) + maxHitR;

	let bestId: string | undefined;
	let bestDepth = 1;
	const pitchFactor = state.pitchFactor ?? 1;
	const biasScale =
		COLUMN_DEPTH_BIAS_FLAT + (COLUMN_DEPTH_BIAS_PITCHED - COLUMN_DEPTH_BIAS_FLAT) * pitchFactor;

	const visitPitchedItem = (item: PointColumnPickItem) => {
		const visible = item.overview ? 1 : detail;
		if (visible <= 0) return;
		const ix = item.x;
		const iy = item.y;
		if (ix < minX || ix > maxX || iy < minY || iy > maxY) return;
		const baseR =
			item.step === 0
				? r0
				: item.step === 1
					? r1
					: item.step === 2
						? r2
						: item.step === 3
							? r3
							: r4;
		const hitR = baseR * visible;
		const hitRSq = hitR * hitR;
		const rank = item.rank ?? 0;
		const rankBias = biasScale * rank;
		const rankLift = rank * heightScale * COLUMN_RANK_WORLD_LIFT * visible;
		const botZ = rankLift;
		const topZ = item.fraction * heightScale * visible + rankLift;
		const shaftH = topZ - botZ;

		// 1. Circular top cap intersection at z = topZ.
		const capX = groundX + rayDxPerZ * topZ;
		const capY = groundY + rayDyPerZ * topZ;
		const capDx = capX - ix;
		const capDy = capY - iy;
		if (capDx * capDx + capDy * capDy <= hitRSq) {
			const w = m3 * capX + m7 * capY + m11 * topZ + m15;
			if (w > 0) {
				const rawNdcZ = (m2 * capX + m6 * capY + m10 * topZ + m14) / w;
				const ndcZ = rawNdcZ - rankBias > -0.9999 ? rawNdcZ - rankBias : -0.9999;
				if (ndcZ >= -1 && ndcZ < bestDepth) {
					bestDepth = ndcZ;
					bestId = item.id;
				}
			}
		}

		// 2. Analytic cylinder shaft intersection for z in [botZ, topZ].
		if (shaftH > 0) {
			const sx = groundX + rayDxPerZ * botZ - ix;
			const sy = groundY + rayDyPerZ * botZ - iy;
			const dx = rayDxPerZ * shaftH;
			const dy = rayDyPerZ * shaftH;
			const qa = dx * dx + dy * dy;
			if (qa > 1e-18) {
				const qb = sx * dx + sy * dy;
				const qc = sx * sx + sy * sy - hitRSq;
				const disc = qb * qb - qa * qc;
				if (disc >= 0) {
					const root = Math.sqrt(disc);
					const t0 = (-qb - root) / qa;
					if (t0 >= 0 && t0 <= 1) {
						const z = botZ + t0 * shaftH;
						const hx = groundX + rayDxPerZ * z;
						const hy = groundY + rayDyPerZ * z;
						const w = m3 * hx + m7 * hy + m11 * z + m15;
						if (w > 0) {
							const rawNdcZ = (m2 * hx + m6 * hy + m10 * z + m14) / w;
							const ndcZ = rawNdcZ - rankBias > -0.9999 ? rawNdcZ - rankBias : -0.9999;
							if (ndcZ >= -1 && ndcZ < bestDepth) {
								bestDepth = ndcZ;
								bestId = item.id;
							}
						}
					}
					const t1 = (-qb + root) / qa;
					if (t1 >= 0 && t1 <= 1) {
						const z = botZ + t1 * shaftH;
						const hx = groundX + rayDxPerZ * z;
						const hy = groundY + rayDyPerZ * z;
						const w = m3 * hx + m7 * hy + m11 * z + m15;
						if (w > 0) {
							const rawNdcZ = (m2 * hx + m6 * hy + m10 * z + m14) / w;
							const ndcZ = rawNdcZ - rankBias > -0.9999 ? rawNdcZ - rankBias : -0.9999;
							if (ndcZ >= -1 && ndcZ < bestDepth) {
								bestDepth = ndcZ;
								bestId = item.id;
							}
						}
					}
				}
			}
		}
	};

	if (state.grid) {
		visitColumnGrid(state.grid, items, minX, maxX, minY, maxY, visitPitchedItem);
	} else {
		for (const item of items) visitPitchedItem(item);
	}
	return bestId;
}

export function renderedPointColumnHeights(map: MapLibreMap) {
	return getPointColumnSurface(map)?.heights() ?? [];
}

export function pickPointColumnMesh(
	map: MapLibreMap,
	point: ScreenPoint,
	minHitRadiusPx?: number,
): string | undefined {
	return getPointColumnSurface(map)?.pick(point, minHitRadiusPx);
}

/** Update column RGB slots and outline uniform in-place without recompiling WebGL2 shaders. */
export function updatePointColumnPaint(
	map: MapLibreMap,
	colours: ReadonlyMap<string, RGB>,
	outline: RGB,
): boolean {
	const entry = getPointColumnSurface(map);
	if (!entry) return false;
	entry.updatePaint(colours, outline);
	return true;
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
	const origin = columns[0]?.center ?? [0, 0];
	const total = Math.max(1, columns.length);
	const rankById = new Map(columns.map((col, index) => [col.id, index / total]));
	const overviewColumns = overview ? columns.filter(({ id }) => overview.has(id)) : columns;
	const detailColumns = overview ? columns.filter(({ id }) => !overview.has(id)) : [];
	const ordered = [...overviewColumns, ...detailColumns];
	const overviewCount = overviewColumns.length;
	const instanceData = new Float32Array(ordered.length * INSTANCE_STRIDE);
	const pickItems: PointColumnPickItem[] = [];

	const originX = origin[0];
	const originY = origin[1];
	for (let index = 0; index < ordered.length; index++) {
		const col = ordered[index]!;
		const colour = colours.get(col.id);
		const r = colour ? colour[0] : 0;
		const g = colour ? colour[1] : 0;
		const b = colour ? colour[2] : 0;
		const isOverview = !overview || overview.has(col.id);
		const x = col.center[0] - originX;
		const y = col.center[1] - originY;
		const rank = rankById.get(col.id) ?? 0;
		const o = index * INSTANCE_STRIDE;
		instanceData[o] = x;
		instanceData[o + 1] = y;
		instanceData[o + 2] = r;
		instanceData[o + 3] = g;
		instanceData[o + 4] = b;
		instanceData[o + 5] = col.fraction;
		instanceData[o + 6] = col.step;
		instanceData[o + 7] = isOverview ? 1 : 0;
		instanceData[o + 8] = rank;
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

	return {
		origin,
		ordered,
		overviewCount,
		instanceData,
		pickItems,
		grid: buildPointColumnGrid(pickItems),
	};
}

type PointColumnInstances = ReturnType<typeof buildPointColumnInstances>;

const columnInstancesCache = new WeakMap<
	readonly PointColumn[],
	{ overview: ReadonlySet<string> | undefined; data: PointColumnInstances }
>();

function writeColumnColours(
	ordered: readonly PointColumn[],
	instanceData: Float32Array,
	colours: ReadonlyMap<string, RGB>,
): void {
	for (let i = 0; i < ordered.length; i++) {
		const colour = colours.get(ordered[i]!.id);
		const base = i * INSTANCE_STRIDE;
		instanceData[base + 2] = colour ? colour[0] : 0;
		instanceData[base + 3] = colour ? colour[1] : 0;
		instanceData[base + 4] = colour ? colour[2] : 0;
	}
}

export function attachPointColumnMesh(
	map: MapLibreMap,
	columns: readonly PointColumn[],
	colours: ReadonlyMap<string, RGB>,
	{
		waits,
		outline,
		overview,
		onFirstFrame,
	}: {
		waits: boolean;
		outline: RGB;
		overview?: ReadonlySet<string>;
		onFirstFrame?: () => void;
	},
) {
	if (!columns.length) return () => {};
	const cached = columnInstancesCache.get(columns);
	let built: PointColumnInstances;
	if (cached && cached.overview === overview) {
		built = cached.data;
		writeColumnColours(built.ordered, built.instanceData, colours);
	} else {
		built = buildPointColumnInstances(columns, colours, overview);
		columnInstancesCache.set(columns, { overview, data: built });
	}
	const { origin, ordered, overviewCount, instanceData, pickItems, grid } = built;

	const geometry = sharedCylinderGeometry();
	const matrix = new Float32Array(16);
	const outerRadii = new Float32Array(5);
	const innerRatios = new Float32Array(5);
	let gpu: DrawData | undefined;
	let currentOutline = outline;
	let coloursDirty = false;
	let heightScale = 0;
	let lastPitchFactor = 0;
	let detail = 0;
	let lastZoom = 11;
	let hasFrame = false;

	const entry: RecordPointColumnSurface = {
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
				// `matrix` is the Float32Array(16) above.
				const w = matrix[3]! * item.x + matrix[7]! * item.y + matrix[15]!;
				if (w <= 0) continue;
				const ndcX = (matrix[0]! * item.x + matrix[4]! * item.y + matrix[12]!) / w;
				const ndcY = (matrix[1]! * item.x + matrix[5]! * item.y + matrix[13]!) / w;
				const baseFillPx = recordStopRadiusPixels(lastZoom, item.step, waits);
				const fillPx = baseFillPx * visible;
				const outerPx = (baseFillPx + strokePx) * visible;
				const sx = (ndcX + 1) * 0.5 * width;
				const sy = (1 - ndcY) * 0.5 * height;
				if (sx < -outerPx || sx > width + outerPx || sy < -outerPx || sy > height + outerPx)
					continue;
				result.push({
					id: item.id,
					state: MAP_RECORD_STATE.measured,
					step: item.step,
					size: fillPx,
				});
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
					grid,
				},
				point,
				minHitRadiusPx,
			);
		},
		updatePaint: (nextColours, nextOutline) => {
			writeColumnColours(ordered, instanceData, nextColours);
			currentOutline = nextOutline;
			coloursDirty = true;
			map.triggerRepaint?.();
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
			const program = acquireProgram(
				gl,
				'record-point-column',
				POINT_COLUMN_VERTEX_SOURCE,
				POINT_COLUMN_FRAGMENT_SOURCE,
			);
			if (!program) return;
			const vao = gl.createVertexArray();
			const unitBuffer = gl.createBuffer();
			const indexBuffer = gl.createBuffer();
			const instanceBuffer = gl.createBuffer();
			if (!vao || !unitBuffer || !indexBuffer || !instanceBuffer) {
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
			coloursDirty = false;
			gpu = {
				program,
				vao,
				unitBuffer,
				indexBuffer,
				instanceBuffer,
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
			if (coloursDirty) {
				gl.bindBuffer(gl.ARRAY_BUFFER, gpu.instanceBuffer);
				if (typeof gl.bufferSubData === 'function')
					gl.bufferSubData(gl.ARRAY_BUFFER, 0, instanceData);
				else gl.bufferData(gl.ARRAY_BUFFER, instanceData, gl.STATIC_DRAW);
				coloursDirty = false;
			}
			applyLocalOriginMatrix(matrix, defaultProjectionData.mainMatrix, origin);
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
			gl.uniform3f(gpu.outlineColor, currentOutline[0], currentOutline[1], currentOutline[2]);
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
			const wasFirst = !hasFrame;
			hasFrame = true;
			if (getPointColumnSurface(map) !== entry) {
				setPointColumnSurface(map, entry);
			}
			if (wasFirst) onFirstFrame?.();
		},
		onRemove(_instance, gl) {
			if (gpu) {
				gl.deleteBuffer(gpu.unitBuffer);
				gl.deleteBuffer(gpu.indexBuffer);
				gl.deleteBuffer(gpu.instanceBuffer);
				gl.deleteVertexArray(gpu.vao);
			}
			gpu = undefined;
			hasFrame = false;
			clearPointColumnSurface(map, entry);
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
		clearPointColumnSurface(map, entry);
	};
}
