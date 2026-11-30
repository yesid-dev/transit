import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import type { CorridorProfile } from './recordExtrusions';
import { RECORD_CORRIDOR_BLEND_ZOOM, RECORD_DETAIL_MIN_ZOOM } from './recordMap';
import {
	recordColumnPitchFactor,
	recordCorridorHeightFraction,
	recordCorridorHeightPixels,
	recordCorridorSideShade,
} from './recordMarkSizes';
import { pickPointColumnMesh, renderedPointColumnHeights } from './pointColumnLayer';

const layerId = 'record-map-corridor-mesh';
const stride = 7;
const vertexSource = `#version 300 es
	layout(location = 0) in vec3 vertex;
	layout(location = 1) in vec3 colour;
	layout(location = 2) in float overview;
	uniform mat4 matrix;
	uniform float heightScale;
	uniform float detail;
	out vec3 surface;
	out vec3 pigment;
	flat out float visible;
	void main() {
		visible = mix(detail, 1.0, overview);
		surface = vec3(vertex.xy, vertex.z * heightScale * visible);
		pigment = colour;
		gl_Position = matrix * vec4(surface, 1.0);
	}`;
const fragmentSource = `#version 300 es
	precision highp float;
	in vec3 surface;
	in vec3 pigment;
	flat in float visible;
	out vec4 fragment;
	void main() {
		if (visible <= 0.0) discard;
		vec3 rawNormal = cross(dFdx(surface), dFdy(surface));
		float normalLen = length(rawNormal);
		float topness = normalLen > 1e-12 ? abs(rawNormal.z) / normalLen : 1.0;
		fragment = vec4(pigment * mix(${recordCorridorSideShade}, 1.0, topness), 1.0);
	}`;

interface DrawData {
	program: WebGLProgram;
	vao: WebGLVertexArrayObject;
	buffers: WebGLBuffer[];
	matrix: WebGLUniformLocation | null;
	heightScale: WebGLUniformLocation | null;
	detail: WebGLUniformLocation | null;
}

function makeProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
	const program = gl.createProgram();
	if (!program) return null;
	for (const [type, source] of [
		[gl.VERTEX_SHADER, vertexSource],
		[gl.FRAGMENT_SHADER, fragmentSource],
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

type RGB = readonly [number, number, number];

function mesh(
	profiles: readonly CorridorProfile[],
	colours: ReadonlyMap<string, RGB>,
	overview: ReadonlySet<string> | undefined,
) {
	const origin = profiles[0]!.stations[0]!.left;
	const rows = profiles.reduce((total, profile) => total + profile.stations.length, 0);
	const vertices = new Float32Array(rows * 4 * stride);
	const indices = new Uint32Array(rows * 18);
	const ranges: {
		id: string;
		from: number;
		to: number;
		overview: boolean;
		left: number;
		right: number;
		top: number;
		bottom: number;
	}[] = [];
	const detail = overview ? profiles.filter(({ id }) => !overview.has(id)) : [];
	const ordered = overview
		? [...profiles.filter(({ id }) => overview.has(id)), ...detail]
		: profiles;
	let row = 0,
		index = 0;
	const face = (a: number, b: number, c: number, d: number) => {
		indices.set([a, b, c, c, b, d], index);
		index += 6;
	};
	let overviewCount = 0;
	for (const { id, stations, startJoined, endJoined } of ordered) {
		const [red, green, blue] = colours.get(id)!;
		const always = !overview || overview.has(id) ? 1 : 0;
		const from = index;
		let west = Infinity,
			east = -Infinity,
			north = Infinity,
			south = -Infinity;
		for (const [i, { left, right, height }] of stations.entries()) {
			const base = row++ * 4;
			// Anchor extrusion height to real time-lost seconds so equal delays keep equal height.
			const raised = recordCorridorHeightFraction(height);
			const [lx, ly] = [left[0] - origin[0], left[1] - origin[1]];
			const [rx, ry] = [right[0] - origin[0], right[1] - origin[1]];
			west = Math.min(west, lx, rx);
			east = Math.max(east, lx, rx);
			north = Math.min(north, ly, ry);
			south = Math.max(south, ly, ry);
			vertices.set(
				[
					lx,
					ly,
					raised,
					red,
					green,
					blue,
					always,
					rx,
					ry,
					raised,
					red,
					green,
					blue,
					always,
					lx,
					ly,
					0,
					red,
					green,
					blue,
					always,
					rx,
					ry,
					0,
					red,
					green,
					blue,
					always,
				],
				base * stride,
			);
			if (i > 0) {
				face(base - 4, base - 3, base, base + 1);
				face(base - 4, base, base - 2, base + 2);
				face(base - 3, base - 1, base + 1, base + 3);
			}
			if ((i === 0 && !startJoined) || (i === stations.length - 1 && !endJoined))
				face(base, base + 1, base + 2, base + 3);
		}
		if (always) overviewCount = index;
		ranges.push({
			id,
			from,
			to: index,
			overview: Boolean(always),
			left: west,
			right: east,
			top: north,
			bottom: south,
		});
	}
	return { origin, vertices, indices: indices.subarray(0, index), ranges, overviewCount };
}

const rendered = new WeakMap<MapLibreMap, () => { height: number; fraction: number }[]>();
type ScreenPoint = { x: number; y: number };
const pickers = new WeakMap<MapLibreMap, (point: ScreenPoint) => string | undefined>();

export function renderedCorridorHeights(map: MapLibreMap) {
	const corridors = rendered.get(map);
	if (corridors) return corridors();
	return renderedPointColumnHeights(map);
}

export function pickCorridorMesh(map: MapLibreMap, point: ScreenPoint, minHitRadiusPx?: number) {
	return pickPointColumnMesh(map, point, minHitRadiusPx) ?? pickers.get(map)?.(point);
}

export function attachCorridorMesh(
	map: MapLibreMap,
	profiles: readonly CorridorProfile[],
	colours: ReadonlyMap<string, RGB>,
	overview?: ReadonlySet<string>,
) {
	if (!profiles.length) return () => {};
	const { origin, vertices, indices, ranges, overviewCount } = mesh(profiles, colours, overview);
	const matrix = new Float32Array(16);
	let gpu: DrawData | undefined;
	let heightScale = 0;
	let detail = 0;
	function pick(point: ScreenPoint) {
		const canvas = map.getCanvas();
		const px = (2 * point.x) / canvas.clientWidth - 1;
		const py = 1 - (2 * point.y) / canvas.clientHeight;
		// Intersect the screen ray with the ground and its highest possible roof.
		// Corridors outside that horizontal interval cannot be hit.
		const xOffset = (i: number) => matrix[i]! - px * matrix[i + 3]!;
		const yOffset = (i: number) => matrix[i + 1]! - py * matrix[i + 3]!;
		const a = xOffset(0),
			b = xOffset(4),
			c = yOffset(0),
			d = yOffset(4);
		const determinant = a * d - b * c;
		const horizontal = (z: number) => {
			const x = -xOffset(8) * z - xOffset(12);
			const y = -yOffset(8) * z - yOffset(12);
			return [(x * d - b * y) / determinant, (a * y - c * x) / determinant] as const;
		};
		if (Math.abs(determinant) < 1e-8) return;
		const [groundX, groundY] = horizontal(0);
		const [roofX, roofY] = horizontal(heightScale);
		const left = Math.min(groundX, roofX),
			right = Math.max(groundX, roofX);
		const top = Math.min(groundY, roofY),
			bottom = Math.max(groundY, roofY);
		const project = (vertex: number, scale: number) => {
			const offset = vertex * stride;
			const x = vertices[offset]!,
				y = vertices[offset + 1]!,
				z = vertices[offset + 2]! * scale;
			const coordinate = (row: number) =>
				matrix[row]! * x + matrix[4 + row]! * y + matrix[8 + row]! * z + matrix[12 + row]!;
			const w = coordinate(3);
			return [coordinate(0) / w, coordinate(1) / w, coordinate(2) / w, w] as const;
		};
		let id: string | undefined;
		let depth = 1;
		for (const range of ranges) {
			const visible = range.overview ? 1 : detail;
			const scale = heightScale * visible;
			if (
				visible <= 0 ||
				right < range.left ||
				left > range.right ||
				bottom < range.top ||
				top > range.bottom
			)
				continue;
			for (let i = range.from; i < range.to; i += 3) {
				const [ax, ay, az, aw] = project(indices[i]!, scale);
				const [bx, by, bz, bw] = project(indices[i + 1]!, scale);
				const [cx, cy, cz, cw] = project(indices[i + 2]!, scale);
				if (
					Math.min(aw, bw, cw) <= 0 ||
					px < Math.min(ax, bx, cx) ||
					px > Math.max(ax, bx, cx) ||
					py < Math.min(ay, by, cy) ||
					py > Math.max(ay, by, cy)
				)
					continue;
				const area = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
				if (!area) continue;
				const u = ((by - cy) * (px - cx) + (cx - bx) * (py - cy)) / area;
				const v = ((cy - ay) * (px - cx) + (ax - cx) * (py - cy)) / area;
				if (u < 0 || v < 0 || u + v > 1) continue;
				const z = az * u + bz * v + cz * (1 - u - v);
				if (z >= -1 && z < depth) {
					id = range.id;
					depth = z;
				}
			}
		}
		return id;
	}
	const layer: CustomLayerInterface = {
		id: layerId,
		type: 'custom',
		renderingMode: '3d',
		onAdd(_instance, gl) {
			const program = makeProgram(gl);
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
				[2, 1, 6],
			]) {
				gl.enableVertexAttribArray(location!);
				gl.vertexAttribPointer(location!, size!, gl.FLOAT, false, stride * 4, offset! * 4);
			}
			gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, element);
			gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
			gl.bindVertexArray(null);
			gpu = {
				program,
				vao,
				buffers: [vertex, element],
				matrix: gl.getUniformLocation(program, 'matrix'),
				heightScale: gl.getUniformLocation(program, 'heightScale'),
				detail: gl.getUniformLocation(program, 'detail'),
			};
		},
		render(gl, { defaultProjectionData }) {
			if (!gpu) return;
			const projection = defaultProjectionData.mainMatrix;
			matrix.set(projection);
			// The geometry is local to the city so nearby vertices remain distinct at street zoom.
			for (let i = 0; i < 4; i++)
				matrix[12 + i] =
					projection[i]! * origin[0] + projection[4 + i]! * origin[1] + projection[12 + i]!;
			const zoom = map.getZoom();
			const ratio = map.getPixelRatio();
			const pixels = recordCorridorHeightPixels(
				gl.drawingBufferWidth / ratio,
				gl.drawingBufferHeight / ratio,
				zoom,
			);
			heightScale = (pixels * recordColumnPitchFactor(map.getPitch())) / (512 * 2 ** zoom);
			detail = Math.max(
				0,
				Math.min(
					1,
					(zoom - RECORD_CORRIDOR_BLEND_ZOOM) /
						(RECORD_DETAIL_MIN_ZOOM - RECORD_CORRIDOR_BLEND_ZOOM),
				),
			);
			gl.useProgram(gpu.program);
			gl.bindVertexArray(gpu.vao);
			gl.uniformMatrix4fv(gpu.matrix, false, matrix);
			gl.uniform1f(gpu.heightScale, heightScale);
			gl.uniform1f(gpu.detail, detail);
			gl.disable(gl.CULL_FACE);
			const count = detail > 0 ? indices.length : overviewCount;
			gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0);
			gl.bindVertexArray(null);
			if (count > 0 && !rendered.has(map)) {
				rendered.set(map, () =>
					heightScale <= 0
						? []
						: profiles.map(({ stations }) => {
								const height = stations.reduce(
									(highest, station) => Math.max(highest, station.height),
									0,
								);
								return { height, fraction: recordCorridorHeightFraction(height) };
							}),
				);
				pickers.set(map, pick);
			}
		},
		onRemove(_instance, gl) {
			if (gpu) {
				for (const buffer of gpu.buffers) gl.deleteBuffer(buffer);
				gl.deleteVertexArray(gpu.vao);
				gl.deleteProgram(gpu.program);
			}
			gpu = undefined;
			rendered.delete(map);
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
		if (map.getLayer(layerId)) map.removeLayer(layerId);
	};
}
