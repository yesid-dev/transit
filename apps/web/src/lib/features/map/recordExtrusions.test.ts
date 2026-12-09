import { expect, it, vi } from 'vitest';
import { setRecordPerspective } from './mapCamera';
import { corridorProfiles, pointColumns, speedExtrusionHeight } from './recordExtrusions';
import { acquireProgram } from './recordWebgl';
import { indexCorridorPaths } from './corridorMap';
import { recordCorridors, type RecordMark } from './recordMap';
import {
	attachCorridorMesh,
	buildCorridorMesh,
	CORRIDOR_MESH_FRAGMENT_SOURCE,
	CORRIDOR_MESH_VERTEX_SOURCE,
	pickCorridorAt,
} from './corridorMeshLayer';
import {
	recordColumnPitchFactor,
	recordCorridorHeightFraction,
	recordCorridorHeightPixels,
	recordCorridorMinHalfWidthPixels,
	recordStopRadii,
	recordStopRadiusPixels,
	recordStopStrokePixels,
} from './recordMarkSizes';
import { defined } from '../../../tests/defined.ts';

const a: [number, number] = [-73.6, 45.5];
const bend: [number, number] = [-73.59, 45.51];
const b: [number, number] = [-73.58, 45.5];
const c: [number, number] = [-73.57, 45.5];
const d: [number, number] = [-73.57, 45.51];
const e: [number, number] = [-73.6, 45.51];

function corridor(
	from: string,
	to: string,
	value: number,
	coordinates: [number, number][],
	lines: readonly string[] = ['1'],
): RecordMark {
	return {
		id: from + to,
		name: from + to,
		fromStop: from,
		toStop: to,
		direction: 0,
		lines,
		value,
		sample: 24,
		state: 3,
		geometry: { type: 'LineString', coordinates },
	};
}

it('keeps the GTFS bend, joins different readings across their shared stop, and tapers dead ends', () => {
	const marks = recordCorridors(
		[a, b, c].map(([lon, lat], index) => {
			const id = 'abc'[index]!;
			return { id, name: id, lon, lat };
		}),
		[],
		{
			measure: 'mean_time_lost',
			from_stop: ['a', 'b'],
			to_stop: ['b', 'c'],
			lines: [['1'], ['1']],
			sample: [24, 24],
			state: [3, 3],
			value: [12, 60],
			evidence: { days_not_measured: [] },
		},
		'',
		false,
		indexCorridorPaths({
			date: '2026-11-27',
			paths: [
				['1', 0, 'a', 'b', [a, a, bend, b]],
				['1', 0, 'b', 'c', [b, c]],
			],
		}),
	);
	const profiles = corridorProfiles(marks);
	const first = defined(profiles[0], 'the first corridor');
	const second = defined(profiles[1], 'the second corridor');
	// Dead-end tips gently taper down while the middle keeps the exact measured value.
	expect(first.stations[0]!.height).toBeCloseTo(3, 5);
	expect(Math.max(...first.stations.map(({ height }) => height))).toBeCloseTo(36, 5);
	expect(second.stations.at(-1)!.height).toBeCloseTo(15, 5);
	expect(Math.max(...second.stations.map(({ height }) => height))).toBeCloseTo(60, 5);
	expect(first.stations.at(-1)).toEqual(second.stations[0]);
	expect(first.stations.at(-1)?.height).toBe(36);
	expect(first.endJoined).toBe(true);
	expect(second.startJoined).toBe(true);
	expect(first.stations.some(({ height }) => height > 12 && height < 36)).toBe(true);
	expect(
		first.stations.some(
			({ left, right }) => (left[1] + right[1]) / 2 < first.stations[0]!.left[1] - 0.00002,
		),
	).toBe(true);
});

it('blends multi-branch arterial stops to a shared junction height without cliff step-offs', () => {
	const profiles = corridorProfiles([
		corridor('a', 'b', 100, [a, b], ['1', '2']),
		corridor('e', 'b', 80, [e, b], ['2']),
		corridor('b', 'c', 40, [b, c], ['1']),
		corridor('b', 'd', 20, [b, d], ['2']),
	]);
	const byId = new Map(profiles.map((profile) => [profile.id, profile]));
	// All four compatible corridors meeting at stop b blend to (100 + 80 + 40 + 20) / 4 = 60.
	expect(byId.get('ab')!.stations.at(-1)!.height).toBeCloseTo(60, 5);
	expect(byId.get('eb')!.stations.at(-1)!.height).toBeCloseTo(60, 5);
	expect(byId.get('bc')!.stations[0]!.height).toBeCloseTo(60, 5);
	expect(byId.get('bd')!.stations[0]!.height).toBeCloseTo(60, 5);
});

it('bevels sharp turns and clamps miter spikes on acute bends', () => {
	const corner: [number, number] = [-73.58, 45.5];
	const hairpinBack: [number, number] = [-73.599, 45.5005];
	const sharp = defined(
		corridorProfiles([corridor('a', 'b', 90, [a, corner, hairpinBack])])[0],
		'the sharp corridor',
	);
	const mercatorWidth = (station: (typeof sharp.stations)[number]) =>
		Math.hypot(station.right[0] - station.left[0], station.right[1] - station.left[1]);
	const baseWidth = mercatorWidth(sharp.stations[0]!);
	// Bevel inserts two perpendicular stations at the hairpin so width never splays outward.
	for (const station of sharp.stations) {
		expect(mercatorWidth(station)).toBeLessThanOrEqual(baseWidth * 1.36);
	}
});

it('keeps opposite and unrelated lines separate, and leaves unshaped readings on the flat map', () => {
	const first = corridor('a', 'b', 20, [a, b]);
	const reverse = corridor('b', 'a', 65, [b, a]);
	const other = corridor('b', 'c', 40, [b, c], ['2']);
	const withoutShape = { ...corridor('c', 'd', 10_000, [c, a]), approximate: true };
	const profiles = corridorProfiles([first, reverse, other, withoutShape]);
	expect(profiles.map(({ id, startJoined, endJoined }) => [id, startJoined, endJoined])).toEqual([
		['ab', false, false],
		['ba', false, false],
		['bc', false, false],
	]);
	expect(profiles[0]!.stations[0]!.left).not.toEqual(profiles[1]!.stations.at(-1)?.left);
	// Interior peak height keeps each corridor's own reading even though dead ends taper.
	expect(profiles.map(({ stations }) => Math.max(...stations.map(({ height }) => height)))).toEqual(
		[20, 65, 40],
	);
});

it('joins equal readings flat across their shared stop', () => {
	const [first, second] = corridorProfiles([
		corridor('a', 'b', 30, [a, bend, b]),
		corridor('b', 'c', 30, [b, c]),
	]);
	expect(first!.stations.at(-1)).toEqual(second!.stations[0]);
	expect(first!.stations.at(-1)!.height).toBe(30);
	expect(second!.stations[0]!.height).toBe(30);
});

it('anchors 3D corridor height to real seconds with strong dynamic range, guards 0 s, and bounds roof pixels', () => {
	expect(recordCorridorHeightFraction(0)).toBe(0);
	expect(recordCorridorHeightFraction(-15)).toBe(0);
	expect(recordCorridorHeightFraction(Number.NaN)).toBe(0);
	// Calm corridors stay low while moderate-to-severe delays stand out with clear height variance.
	expect(recordCorridorHeightFraction(12)).toBeLessThan(0.05);
	expect(recordCorridorHeightFraction(30)).toBeGreaterThan(0.08);
	expect(recordCorridorHeightFraction(30)).toBeLessThan(0.15);
	expect(recordCorridorHeightFraction(60)).toBeGreaterThan(0.22);
	expect(recordCorridorHeightFraction(60)).toBeLessThan(0.32);
	expect(recordCorridorHeightFraction(120)).toBeGreaterThan(0.45);
	expect(recordCorridorHeightFraction(120)).toBeLessThan(0.58);
	expect(recordCorridorHeightFraction(240)).toBeGreaterThan(0.7);
	expect(recordCorridorHeightFraction(1200)).toBeLessThan(1);
	// Severe delays rise at least 4x taller than mild 30 s delays and >2.5x taller than 60 s delays.
	expect(recordCorridorHeightFraction(120) / recordCorridorHeightFraction(30)).toBeGreaterThan(4);
	expect(recordCorridorHeightFraction(240) / recordCorridorHeightFraction(60)).toBeGreaterThan(2.5);

	const losses = [0, 1, 12, 30, 60, 120, 240, 600, 1200];
	const heights = losses.map((seconds) => recordCorridorHeightFraction(seconds));
	for (const [index, height] of heights.slice(1).entries())
		expect(height).toBeGreaterThan(heights[index]!);

	const zooms = [8, 10, 12, 13, 14.5, 16];
	const desktop = zooms.map((zoom) => recordCorridorHeightPixels(1440, 900, zoom));
	const phone = zooms.map((zoom) => recordCorridorHeightPixels(390, 844, zoom));
	expect(desktop[0]).toBe(48);
	expect(desktop.at(-1)).toBe(112);
	expect(phone[0]).toBeCloseTo(36.504, 3);
	expect(phone.at(-1)).toBeCloseTo(70.2, 3);
	expect(desktop).toEqual([...desktop].sort((a, b) => a - b));
	expect(phone).toEqual([...phone].sort((a, b) => a - b));
});

it('changes pitch without animating when reduced motion is on', () => {
	const map = { jumpTo: vi.fn(), easeTo: vi.fn() };
	setRecordPerspective(map, true, true);
	setRecordPerspective(map, false, true);
	expect(map.jumpTo.mock.calls.map(([options]) => options)).toEqual([{ pitch: 50 }, { pitch: 0 }]);
	expect(map.easeTo).not.toHaveBeenCalled();
});

it('joins consecutive multi-piece stretches by endpoint coordinate and raises slower speeds taller', () => {
	const mid: [number, number] = [-73.59, 45.5];
	const piece1: RecordMark = {
		id: '["a","b",2,1]',
		name: 'Alpha → Bravo',
		fromStop: 'a',
		toStop: 'b',
		value: 10,
		sample: 40,
		state: 3,
		piece: 1,
		pieces: 2,
		geometry: { type: 'LineString', coordinates: [a, mid] },
	};
	const piece2: RecordMark = {
		id: '["a","b",2,2]',
		name: 'Alpha → Bravo',
		fromStop: 'a',
		toStop: 'b',
		value: 35,
		sample: 40,
		state: 3,
		piece: 2,
		pieces: 2,
		geometry: { type: 'LineString', coordinates: [mid, b] },
	};
	const [first, second] = corridorProfiles([piece1, piece2], {
		heightValue: (mark) => speedExtrusionHeight(mark.value!),
	});
	expect(first?.endJoined).toBe(true);
	expect(second?.startJoined).toBe(true);
	expect(first?.stations.at(-1)).toEqual(second?.stations[0]);
	const peak1 = Math.max(...first!.stations.map(({ height }) => height));
	const peak2 = Math.max(...second!.stations.map(({ height }) => height));
	expect(peak1).toBeGreaterThan(peak2);
	expect(speedExtrusionHeight(10)).toBe(140);
	expect(speedExtrusionHeight(45)).toBe(4);
});

it('builds unified point columns including 0-height measured dots, sorted ascending by step', () => {
	const stopMarks: RecordMark[] = [
		{
			id: 'stop-high',
			stop: 'stop-high',
			name: 'Sherbrooke',
			value: 250,
			sample: 60,
			state: 3,
			geometry: { type: 'Point', coordinates: a },
		},
		{
			id: 'stop-zero',
			stop: 'stop-zero',
			name: 'Calm',
			value: 0,
			sample: 60,
			state: 3,
			geometry: { type: 'Point', coordinates: b },
		},
		{
			id: 'stop-unmeasured',
			stop: 'stop-unmeasured',
			name: 'Missing',
			value: null,
			sample: 2,
			state: 1,
			geometry: { type: 'Point', coordinates: c },
		},
	];
	const stopCols = pointColumns(stopMarks, 'stops');
	expect(stopCols.map(({ id }) => id)).toEqual(['stop-zero', 'stop-high']);
	expect(stopCols[0]).toMatchObject({ id: 'stop-zero', step: 0, height: 0, fraction: 0 });
	expect(stopCols[1]).toMatchObject({ id: 'stop-high', step: 4, height: 120 });
	expect(stopCols[1]!.fraction).toBeCloseTo(recordCorridorHeightFraction(120), 6);

	const waitCols = pointColumns(
		[
			{
				id: 'wait-1',
				stop: 's1',
				name: 'Atwater',
				value: 75,
				sample: 30,
				state: 3,
				geometry: { type: 'Point', coordinates: a },
			},
			{
				id: 'wait-early',
				stop: 's2',
				name: 'Guy',
				value: -8,
				sample: 30,
				state: 3,
				geometry: { type: 'Point', coordinates: b },
			},
		],
		'waits',
	);
	expect(waitCols.map(({ id }) => id)).toEqual(['wait-early', 'wait-1']);
	expect(waitCols[0]).toMatchObject({ id: 'wait-early', step: 0, height: 0, fraction: 0 });
	expect(waitCols[1]).toMatchObject({ id: 'wait-1', step: 3, height: 75 });
});

it('matches zoom-dependent dot radii, stroke width, and pitch-driven extrusion factor', () => {
	expect(recordStopRadiusPixels(9, 0, false)).toBe(recordStopRadii.overview[0]);
	expect(recordStopRadiusPixels(10, 4, false)).toBe(recordStopRadii.overview[4]);
	expect(recordStopRadiusPixels(12, 2, false)).toBe(recordStopRadii.network[2]);
	expect(recordStopRadiusPixels(15, 4, false)).toBe(recordStopRadii.detail[4]);
	expect(recordStopRadiusPixels(17, 4, false)).toBe(recordStopRadii.detail[4]);
	expect(recordStopRadiusPixels(9, 0, true)).toBe(recordStopRadii.waitsNetwork[0]);
	expect(recordStopRadiusPixels(15, 4, true)).toBe(recordStopRadii.detail[4]);

	expect(recordStopStrokePixels(10, false)).toBe(0);
	expect(recordStopStrokePixels(11, false)).toBe(0.5);
	expect(recordStopStrokePixels(12, false)).toBe(1);
	expect(recordStopStrokePixels(12, true)).toBe(0.65);

	expect(recordColumnPitchFactor(0)).toBe(0);
	expect(recordColumnPitchFactor(0.5)).toBe(0);
	expect(recordColumnPitchFactor(7.75)).toBeCloseTo(0.5, 5);
	expect(recordColumnPitchFactor(15)).toBe(1);
	expect(recordColumnPitchFactor(50)).toBe(1);
});

it('retains 0-delay shaped corridors so 3D view renders them flat without 2D double-draw', () => {
	const [flat] = corridorProfiles([corridor('a', 'b', 0, [a, b])]);
	expect(flat).toBeDefined();
	expect(flat!.id).toBe('ab');
	expect(flat!.stations.every(({ height }) => height === 0)).toBe(true);
});

it('expands 3D corridor ribbons to screen-space minimum width at far zooms and sorts worst on top', () => {
	expect(CORRIDOR_MESH_VERTEX_SOURCE).toContain(
		'float halfWidth = max(lateralPhys.z, minHalfWidths[stepIndex]);',
	);
	expect(CORRIDOR_MESH_VERTEX_SOURCE).toContain('uniform float worldScale;');
	expect(CORRIDOR_MESH_VERTEX_SOURCE).toContain('surface = world * worldScale;');
	expect(CORRIDOR_MESH_VERTEX_SOURCE).toContain('vec4 clip = matrix * vec4(world, 1.0);');
	expect(CORRIDOR_MESH_VERTEX_SOURCE).toContain('clip.z = max(-clip.w * 0.9999');
	expect(CORRIDOR_MESH_FRAGMENT_SOURCE).toContain('float sideShade = mix(0.8, 0.92, sun);');
	expect([0, 1, 2, 3, 4].map((step) => recordCorridorMinHalfWidthPixels(step))).toEqual([
		1.25, 1.5, 1.875, 2.25, 2.75,
	]);

	const calm = corridor('a', 'b', 5, [a, b]);
	const severe = corridor('c', 'd', 180, [a, b], ['2']);
	const profiles = corridorProfiles([severe, calm]);
	const colours = new Map<string, readonly [number, number, number]>([
		['ab', [0.2, 0.8, 0.2]],
		['cd', [0.9, 0.2, 0.1]],
	]);
	const mesh = buildCorridorMesh(profiles, colours);
	// Sorted ascending by severity step so the worst corridor renders on top.
	expect(mesh.ordered.map(({ id }) => id)).toEqual(['ab', 'cd']);
	expect(mesh.ranges.map(({ id }) => id)).toEqual(['ab', 'cd']);

	// Verify attachCorridorMesh uploads worldScale = 512 * 2 ** zoom and sets clean WebGL2 depth state.
	let addedLayer:
		| {
				onAdd?: (map: unknown, gl: WebGL2RenderingContext) => void;
				render?: (
					gl: WebGL2RenderingContext,
					args: { defaultProjectionData: { mainMatrix: Float32Array } },
				) => void;
		  }
		| undefined;
	const stubMap = {
		isStyleLoaded: () => true,
		getLayer: () => undefined,
		addLayer: (layer: typeof addedLayer) => {
			addedLayer = layer;
		},
		removeLayer: vi.fn(),
		getZoom: () => 14,
		getPitch: () => 50,
		getPixelRatio: () => 2,
		on: vi.fn(),
		off: vi.fn(),
	};
	const uniform1f = vi.fn();
	const enable = vi.fn();
	const disable = vi.fn();
	const depthMask = vi.fn();
	const depthFunc = vi.fn();
	const polygonOffset = vi.fn();
	const gl = {
		VERTEX_SHADER: 1,
		FRAGMENT_SHADER: 2,
		LINK_STATUS: 3,
		ARRAY_BUFFER: 4,
		ELEMENT_ARRAY_BUFFER: 5,
		STATIC_DRAW: 6,
		FLOAT: 7,
		CULL_FACE: 8,
		LEQUAL: 9,
		TRIANGLES: 10,
		UNSIGNED_INT: 11,
		DEPTH_TEST: 12,
		BLEND: 13,
		POLYGON_OFFSET_FILL: 14,
		drawingBufferWidth: 1600,
		drawingBufferHeight: 1200,
		createProgram: () => ({}),
		createShader: () => ({}),
		shaderSource: vi.fn(),
		compileShader: vi.fn(),
		attachShader: vi.fn(),
		deleteShader: vi.fn(),
		linkProgram: vi.fn(),
		getProgramParameter: () => true,
		deleteProgram: vi.fn(),
		createVertexArray: () => ({}),
		deleteVertexArray: vi.fn(),
		bindVertexArray: vi.fn(),
		createBuffer: () => ({}),
		deleteBuffer: vi.fn(),
		bindBuffer: vi.fn(),
		bufferData: vi.fn(),
		enableVertexAttribArray: vi.fn(),
		vertexAttribPointer: vi.fn(),
		getUniformLocation: (_program: unknown, name: string) => name,
		useProgram: vi.fn(),
		uniformMatrix4fv: vi.fn(),
		uniform1f,
		uniform1fv: vi.fn(),
		enable,
		disable,
		depthMask,
		depthFunc,
		polygonOffset,
		drawElements: vi.fn(),
	} as unknown as WebGL2RenderingContext;
	const detach = attachCorridorMesh(stubMap as never, profiles, colours);
	addedLayer!.onAdd!(stubMap, gl);
	addedLayer!.render!(gl, { defaultProjectionData: { mainMatrix: new Float32Array(16) } });
	expect(uniform1f).toHaveBeenCalledWith('worldScale', 512 * 2 ** 14);
	expect(enable).toHaveBeenCalledWith(12);
	expect(depthMask).toHaveBeenCalledWith(true);
	expect(depthFunc).toHaveBeenCalledWith(9);
	expect(enable).toHaveBeenCalledWith(14);
	expect(polygonOffset).toHaveBeenCalledWith(-1, -1);
	expect(disable).toHaveBeenCalledWith(14);
	detach();

	// At far zoom 8, physical 5.5 m half-width is ~0.026 CSS px (sub-pixel),
	// yet screen-space minHalfWidths keeps the corridor pickable 2 px off centerline.
	const zoom = 8;
	const worldScale = 512 * 2 ** zoom;
	const width = 1000;
	const height = 800;
	const sx = (2 * worldScale) / width;
	const sy = (2 * worldScale) / height;
	const matrix = new Float32Array(16);
	matrix[0] = sx;
	matrix[5] = -sy;
	matrix[9] = sy * 0.7;
	matrix[10] = -worldScale * 0.001;
	matrix[15] = 1;
	const minHalfWidths = new Float32Array(
		[0, 1, 2, 3, 4].map((step) => recordCorridorMinHalfWidthPixels(step) / worldScale),
	);
	const heightScale = 22 / worldScale;
	const midStation = mesh.ordered[1]!.stations[Math.floor(mesh.ordered[1]!.stations.length / 2)]!;
	const midX = midStation.center[0] - mesh.origin[0];
	const midY = midStation.center[1] - mesh.origin[1];
	const screenX = width / 2 + midX * worldScale;
	const screenY = height / 2 + midY * worldScale;

	// With screen-space expansion, picking 2 px off the base centerline hits the severe corridor on top.
	expect(
		pickCorridorAt(
			{
				vertices: mesh.vertices,
				indices: mesh.indices,
				ranges: mesh.ranges,
				matrix,
				width,
				height,
				heightScale,
				worldScale,
				minHalfWidths,
			},
			{ x: screenX, y: screenY + 2 },
		),
	).toBe('cd');

	// Without screen-space expansion (minHalfWidths = 0), 2 px off centerline misses the 0.026 px physical ribbon.
	expect(
		pickCorridorAt(
			{
				vertices: mesh.vertices,
				indices: mesh.indices,
				ranges: mesh.ranges,
				matrix,
				width,
				height,
				heightScale,
				worldScale,
				minHalfWidths: new Float32Array(5),
			},
			{ x: screenX, y: screenY + 2 },
		),
	).toBeUndefined();
});

it('skips redundant colinear plateau knots while preserving ramps and dead-end tapers', () => {
	// Three equal-height joined segments: the middle segment is flat end-to-end and needs only 2 endpoints.
	const mid: [number, number] = [-73.59, 45.5];
	const profiles = corridorProfiles([
		corridor('a', 'b', 30, [a, mid]),
		corridor('b', 'c', 30, [mid, b]),
		corridor('c', 'd', 30, [b, c]),
	]);
	const middle = defined(profiles[1], 'middle flat-joined corridor');
	expect(middle.stations).toHaveLength(2);
	expect(middle.stations[0]!.height).toBe(30);
	expect(middle.stations[1]!.height).toBe(30);
});

it('caches compiled WebGL2 programs per context so 3D toggles avoid redundant shader compilation', () => {
	const createProgram = vi.fn(() => ({ id: 'prog' }) as unknown as WebGLProgram);
	const gl = {
		VERTEX_SHADER: 0x8b31,
		FRAGMENT_SHADER: 0x8b30,
		LINK_STATUS: 0x8b82,
		isContextLost: () => false,
		isProgram: () => true,
		createProgram,
		createShader: vi.fn(() => ({}) as WebGLShader),
		shaderSource: vi.fn(),
		compileShader: vi.fn(),
		attachShader: vi.fn(),
		deleteShader: vi.fn(),
		linkProgram: vi.fn(),
		getProgramParameter: vi.fn(() => true),
		deleteProgram: vi.fn(),
	} as unknown as WebGL2RenderingContext;

	const first = acquireProgram(gl, 'test-key', 'vert', 'frag');
	const second = acquireProgram(gl, 'test-key', 'vert', 'frag');
	expect(first).toBe(second);
	expect(createProgram).toHaveBeenCalledTimes(1);
});

it('builds a corridor spatial grid above 32 ranges and matches linear pickCorridorAt results', () => {
	const marks = Array.from({ length: 48 }, (_, i) => {
		const row = Math.floor(i / 8);
		const col = i % 8;
		const lon = -73.6 + col * 0.006;
		const lat = 45.5 + row * 0.004;
		return corridor(`a${i}`, `b${i}`, 10 + (i % 5) * 40, [
			[lon, lat],
			[lon + 0.004, lat + 0.0005],
		]);
	});
	const profiles = corridorProfiles(marks);
	const colours = new Map<string, readonly [number, number, number]>(
		profiles.map(({ id }) => [id, [0.9, 0.3, 0.2]]),
	);
	const mesh = buildCorridorMesh(profiles, colours);
	expect(mesh.grid).toBeDefined();
	const zoom = 12;
	const worldScale = 512 * 2 ** zoom;
	const width = 1000;
	const height = 800;
	const matrix = new Float32Array([
		(2 * worldScale) / width,
		0,
		0,
		0,
		0,
		(-2 * worldScale) / height,
		0,
		0,
		0,
		0,
		-1,
		0,
		0,
		0,
		0,
		1,
	]);
	const minHalfWidths = [0, 1, 2, 3, 4].map(
		(step) => recordCorridorMinHalfWidthPixels(step) / worldScale,
	);
	const stamp = { marks: new Uint32Array(mesh.ranges.length), generation: 0 };
	for (const point of [
		{ x: 500, y: 400 },
		{ x: 505, y: 400 },
		{ x: 560, y: 380 },
		{ x: 20, y: 20 },
	]) {
		const withGrid = pickCorridorAt(
			{
				vertices: mesh.vertices,
				indices: mesh.indices,
				ranges: mesh.ranges,
				matrix,
				width,
				height,
				heightScale: 0.0003,
				worldScale,
				minHalfWidths,
				grid: mesh.grid,
				stamp,
			},
			point,
			5,
		);
		const linear = pickCorridorAt(
			{
				vertices: mesh.vertices,
				indices: mesh.indices,
				ranges: mesh.ranges,
				matrix,
				width,
				height,
				heightScale: 0.0003,
				worldScale,
				minHalfWidths,
			},
			point,
			5,
		);
		expect(withGrid).toBe(linear);
	}
	expect(stamp.generation).toBeGreaterThan(0);
});
