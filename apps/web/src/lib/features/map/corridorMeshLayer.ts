import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import type { CorridorProfile } from './recordExtrusions';
import { registerCorridorHeightReader } from './recordLayerIds';
import {
	recordColumnPitchFactor,
	recordCorridorHeightFraction,
	recordCorridorHeightPixels,
	recordCorridorMinHalfWidthPixels,
	recordCorridorSideShadeRange,
} from './recordMarkSizes';
import {
	applyLocalOriginMatrix,
	compileProgram,
	solveHorizontalRay,
	type RGB,
	type ScreenPoint,
} from './recordWebgl';
import { pickPointColumnMesh, renderedPointColumnHeights } from './pointColumnLayer';

const layerId = 'record-map-corridor-mesh';
const stride = 11;
const CORRIDOR_RANK_WORLD_LIFT = 0.008;
const CORRIDOR_RANK_DEPTH_BIAS = 0.002;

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

export interface CorridorMeshData {
	origin: readonly [number, number];
	ordered: readonly CorridorProfile[];
	vertices: Float32Array;
	indices: Uint32Array;
	ranges: CorridorMeshRange[];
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
		indices.set([a, b, c, c, b, d], index);
		index += 6;
	};
	for (const [profileIndex, { id, step, stations }] of ordered.entries()) {
		const [red, green, blue] = colours.get(id) ?? [0, 0, 0];
		const rank = profileIndex / total;
		const from = index;
		let minCx = Infinity,
			maxCx = -Infinity,
			minCy = Infinity,
			maxCy = -Infinity,
			maxPhysHalf = 0,
			maxLateral = 0;
		for (const [i, { center, lateral, physicalHalfWidth, height }] of stations.entries()) {
			const base = row++ * 4;
			// Anchor extrusion height to real time-lost seconds so equal delays keep equal height.
			const raised = recordCorridorHeightFraction(height);
			const cx = center[0] - origin[0];
			const cy = center[1] - origin[1];
			const [lx, ly] = lateral;
			minCx = Math.min(minCx, cx);
			maxCx = Math.max(maxCx, cx);
			minCy = Math.min(minCy, cy);
			maxCy = Math.max(maxCy, cy);
			maxPhysHalf = Math.max(maxPhysHalf, physicalHalfWidth);
			maxLateral = Math.max(maxLateral, Math.hypot(lx, ly));
			vertices.set(
				[
					cx,
					cy,
					raised,
					-lx,
					-ly,
					physicalHalfWidth,
					red,
					green,
					blue,
					step,
					rank,
					cx,
					cy,
					raised,
					lx,
					ly,
					physicalHalfWidth,
					red,
					green,
					blue,
					step,
					rank,
					cx,
					cy,
					0,
					-lx,
					-ly,
					physicalHalfWidth,
					red,
					green,
					blue,
					step,
					rank,
					cx,
					cy,
					0,
					lx,
					ly,
					physicalHalfWidth,
					red,
					green,
					blue,
					step,
					rank,
				],
				base * stride,
			);
			if (i > 0) {
				face(base - 4, base - 3, base, base + 1);
				face(base - 4, base, base - 2, base + 2);
				face(base - 3, base - 1, base + 1, base + 3);
			}
			if (i === 0 || i === stations.length - 1) face(base, base + 1, base + 2, base + 3);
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
	return { origin, ordered, vertices, indices: indices.subarray(0, index), ranges };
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
	let comfortId: string | undefined;
	let comfortDepth = 1;

	for (const range of ranges) {
		const exactMin = minHalfWidths[range.step] ?? 0;
		const comfortMin = Math.max(exactMin, comfortFloor);
		const pad = Math.max(range.maxPhysHalf, comfortMin) * range.maxLateral;
		if (
			right < range.minCx - pad ||
			left > range.maxCx + pad ||
			bottom < range.minCy - pad ||
			top > range.maxCy + pad
		)
			continue;
		const exactHit = testRange(range, exactMin);
		if (exactHit !== undefined && exactHit < exactDepth) {
			exactDepth = exactHit;
			exactId = range.id;
		} else if (exactId === undefined && comfortMin > exactMin) {
			const comfortHit = testRange(range, comfortMin);
			if (comfortHit !== undefined && comfortHit < comfortDepth) {
				comfortDepth = comfortHit;
				comfortId = range.id;
			}
		}
	}
	return exactId ?? comfortId;
}

const rendered = new WeakMap<MapLibreMap, () => { height: number; fraction: number }[]>();
const pickers = new WeakMap<
	MapLibreMap,
	(point: ScreenPoint, minHitRadiusPx?: number) => string | undefined
>();
const colourUpdaters = new WeakMap<MapLibreMap, (colours: ReadonlyMap<string, RGB>) => void>();

export function renderedCorridorHeights(map: MapLibreMap) {
	const corridors = rendered.get(map);
	if (corridors) return corridors();
	return renderedPointColumnHeights(map);
}

export function pickCorridorMesh(map: MapLibreMap, point: ScreenPoint, minHitRadiusPx?: number) {
	return (
		pickPointColumnMesh(map, point, minHitRadiusPx) ?? pickers.get(map)?.(point, minHitRadiusPx)
	);
}

/** Update corridor RGB vertex slots in-place without recompiling WebGL2 shaders. */
export function updateCorridorMeshColours(
	map: MapLibreMap,
	colours: ReadonlyMap<string, RGB>,
): boolean {
	const update = colourUpdaters.get(map);
	if (!update) return false;
	update(colours);
	return true;
}

export function attachCorridorMesh(
	map: MapLibreMap,
	profiles: readonly CorridorProfile[],
	colours: ReadonlyMap<string, RGB>,
) {
	if (!profiles.length) return () => {};
	const { origin, ordered, vertices, indices, ranges } = buildCorridorMesh(profiles, colours);
	const matrix = new Float32Array(16);
	const minHalfWidths = new Float32Array(5);
	let gpu: DrawData | undefined;
	let coloursDirty = false;
	let heightScale = 0;
	let worldScale = 512 * 2 ** 11;

	function updateColours(nextColours: ReadonlyMap<string, RGB>) {
		let vertex = 0;
		for (const profile of ordered) {
			const [red, green, blue] = nextColours.get(profile.id) ?? [0, 0, 0];
			const count = profile.stations.length * 4;
			for (let i = 0; i < count; i++, vertex++) {
				const base = vertex * stride;
				vertices[base + 6] = red;
				vertices[base + 7] = green;
				vertices[base + 8] = blue;
			}
		}
		coloursDirty = true;
		map.triggerRepaint?.();
	}
	colourUpdaters.set(map, updateColours);

	const readHeights = () =>
		heightScale <= 0
			? []
			: ordered.map(({ maxHeight }) => ({
					height: maxHeight,
					fraction: recordCorridorHeightFraction(maxHeight),
				}));

	function pick(point: ScreenPoint, minHitRadiusPx = 0) {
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
			},
			point,
			minHitRadiusPx,
		);
	}
	const layer: CustomLayerInterface = {
		id: layerId,
		type: 'custom',
		renderingMode: '3d',
		onAdd(_instance, gl) {
			const program = compileProgram(
				gl,
				CORRIDOR_MESH_VERTEX_SOURCE,
				CORRIDOR_MESH_FRAGMENT_SOURCE,
			);
			const vao = gl.createVertexArray();
			const vertex = gl.createBuffer(),
				element = gl.createBuffer();
			if (!program || !vao || !vertex || !element) {
				gl.deleteProgram(program);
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
			if (indices.length > 0 && !rendered.has(map)) {
				rendered.set(map, readHeights);
				registerCorridorHeightReader(map, readHeights);
				pickers.set(map, pick);
			}
		},
		onRemove(_instance, gl) {
			if (gpu) {
				gl.deleteBuffer(gpu.vertexBuffer);
				gl.deleteBuffer(gpu.elementBuffer);
				gl.deleteVertexArray(gpu.vao);
				gl.deleteProgram(gpu.program);
			}
			gpu = undefined;
			rendered.delete(map);
			registerCorridorHeightReader(map, null);
			pickers.delete(map);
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
		if (colourUpdaters.get(map) === updateColours) colourUpdaters.delete(map);
		if (map.getLayer(layerId)) map.removeLayer(layerId);
		rendered.delete(map);
		registerCorridorHeightReader(map, null);
		pickers.delete(map);
	};
}
