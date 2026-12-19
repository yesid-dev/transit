import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
import type { VehicleFeature } from './vehicleLayer';
import {
	buildGenericVehicleGeometry,
	createLiveVehicle3dLayer,
	halfStrengthPerspectiveScale,
	headingBasis,
	LIVE_VEHICLE_3D_FRAGMENT_SOURCE,
	LIVE_VEHICLE_3D_VERTEX_SOURCE,
	LIVE_VEHICLES_3D_LAYER_ID,
	liveVehicle3dBaseSize,
	liveVehicle3dBlend,
	pickLiveVehicle3dAt,
	readLiveVehicle3dReceipt,
	sampleCssRgb,
	type LiveVehicle3dPickItem,
} from './vehicleMesh3d';
import { statusBodyIconId, VEHICLE_ICON, type VehicleSpritePalette } from './vehicleSprites';

function orthoMatrix(width: number, height: number, zoom: number, tilt = 0): Float32Array {
	const worldScale = 512 * 2 ** zoom;
	const sx = (2 * worldScale) / width;
	const sy = (2 * worldScale) / height;
	const m = new Float32Array(16);
	m[0] = sx;
	m[5] = -sy;
	m[9] = sy * tilt;
	m[10] = -worldScale * 0.001;
	m[15] = 1;
	return m;
}

function makeVehicleFeature(
	id: string,
	lon: number,
	lat: number,
	extra: Partial<VehicleFeature['properties']> = {},
): VehicleFeature {
	return {
		type: 'Feature',
		geometry: { type: 'Point', coordinates: [lon, lat] },
		properties: {
			id,
			body: statusBodyIconId('on_time'),
			mark: '',
			bearing: 0,
			hasHeading: 1,
			route: '24',
			selected: 0,
			matched: 1,
			stale: 0,
			...extra,
		},
	};
}

function makePalette(overrides: Partial<VehicleSpritePalette> = {}): VehicleSpritePalette {
	return {
		background: '#141414',
		foreground: '#f5f5f0',
		highlightCasing: '#141414',
		highlightRing: '#e07800',
		bodies: {
			[VEHICLE_ICON]: { fill: '#f5f5f0', detail: '#141414', halo: '#141414' },
			[statusBodyIconId('on_time')]: { fill: '#f5f5f0', detail: '#141414', halo: '#141414' },
			[statusBodyIconId('late')]: { fill: '#ff5f57', detail: '#141414', halo: '#141414' },
			[statusBodyIconId('early')]: { fill: '#d78cdb', detail: '#141414', halo: '#141414' },
		},
		...overrides,
	};
}

function createFakeGl(
	options: {
		capable?: boolean;
		parallelExt?: { ready: boolean };
		contextLost?: () => boolean;
	} = {},
) {
	const { capable = true, parallelExt, contextLost = () => false } = options;
	let programCounter = 0;
	let bufferCounter = 0;
	let vaoCounter = 0;
	const livePrograms = new Set<object>();
	const deletedBuffers: object[] = [];
	const deletedVaos: object[] = [];
	const uploadedBuffers: Float32Array[] = [];
	const enableCalls: number[] = [];
	const disableCalls: number[] = [];
	const bindVaoCalls: (object | null)[] = [];
	const drawInstancedCalls: { count: number; instances: number }[] = [];
	const compileShader = vi.fn();

	const COMPLETION_STATUS_KHR = 0x91b1;
	const gl = {
		VERTEX_SHADER: 1,
		FRAGMENT_SHADER: 2,
		LINK_STATUS: 3,
		ARRAY_BUFFER: 4,
		ELEMENT_ARRAY_BUFFER: 5,
		STATIC_DRAW: 6,
		DYNAMIC_DRAW: 7,
		FLOAT: 8,
		CULL_FACE: 9,
		LEQUAL: 10,
		TRIANGLES: 11,
		UNSIGNED_SHORT: 12,
		DEPTH_TEST: 13,
		BLEND: 14,
		POLYGON_OFFSET_FILL: 15,
		drawingBufferWidth: 1600,
		drawingBufferHeight: 1200,
		isContextLost: () => contextLost(),
		getExtension: (name: string) =>
			name === 'KHR_parallel_shader_compile' && parallelExt ? { COMPLETION_STATUS_KHR } : null,
		createProgram: () => {
			const p = { id: ++programCounter };
			livePrograms.add(p);
			return p;
		},
		isProgram: (p: object) => livePrograms.has(p),
		deleteProgram: (p: object) => {
			livePrograms.delete(p);
		},
		createShader: () => ({}),
		shaderSource: vi.fn(),
		compileShader,
		attachShader: vi.fn(),
		deleteShader: vi.fn(),
		linkProgram: vi.fn(),
		getProgramParameter: (_program: object, param: number) => {
			if (param === COMPLETION_STATUS_KHR) return Boolean(parallelExt?.ready);
			if (param === 3) return true;
			return false;
		},
		getUniformLocation: (_program: object, name: string) => ({ name }),
		useProgram: vi.fn(),
		uniformMatrix4fv: vi.fn(),
		uniform1f: vi.fn(),
		uniform3f: vi.fn(),
		createBuffer: () => ({ id: ++bufferCounter }),
		deleteBuffer: (buf: object) => {
			deletedBuffers.push(buf);
		},
		bindBuffer: vi.fn(),
		bufferData: (_target: number, data: ArrayBufferView) => {
			if (data instanceof Float32Array) uploadedBuffers.push(new Float32Array(data));
		},
		bufferSubData: (_target: number, _offset: number, data: ArrayBufferView) => {
			if (data instanceof Float32Array) uploadedBuffers.push(new Float32Array(data));
		},
		enableVertexAttribArray: vi.fn(),
		vertexAttribPointer: vi.fn(),
		enable: (cap: number) => enableCalls.push(cap),
		disable: (cap: number) => disableCalls.push(cap),
		depthMask: vi.fn(),
		depthFunc: vi.fn(),
		polygonOffset: vi.fn(),
		...(capable
			? {
					createVertexArray: () => ({ id: ++vaoCounter }),
					deleteVertexArray: (vao: object) => {
						deletedVaos.push(vao);
					},
					bindVertexArray: (vao: object | null) => {
						bindVaoCalls.push(vao);
					},
					vertexAttribDivisor: vi.fn(),
					drawElementsInstanced: (
						_mode: number,
						count: number,
						_type: number,
						_offset: number,
						instances: number,
					) => {
						drawInstancedCalls.push({ count, instances });
					},
				}
			: {}),
	} as unknown as WebGL2RenderingContext;

	return {
		gl,
		livePrograms,
		deletedBuffers,
		deletedVaos,
		uploadedBuffers,
		enableCalls,
		disableCalls,
		bindVaoCalls,
		drawInstancedCalls,
		compileShader,
	};
}

function createFakeMap(pitchInit = 50, zoomInit = 13) {
	let pitch = pitchInit;
	let zoom = zoomInit;
	const layers = new Map<string, CustomLayerInterface>();
	const layerOrder: string[] = [];
	const triggerRepaint = vi.fn();
	const moveLayer = vi.fn((id: string) => {
		const idx = layerOrder.indexOf(id);
		if (idx >= 0) {
			layerOrder.splice(idx, 1);
			layerOrder.push(id);
		}
	});
	const getLayersOrder = vi.fn(() => [...layerOrder]);
	const getStyle = vi.fn(() => ({ layers: layerOrder.map((id) => ({ id })) }));
	const canvas = { clientWidth: 1000, clientHeight: 800 } as unknown as HTMLCanvasElement;
	const map = {
		isStyleLoaded: () => true,
		getLayer: (id: string) => layers.get(id),
		addLayer: (layer: CustomLayerInterface) => {
			layers.set(layer.id, layer);
			layerOrder.push(layer.id);
		},
		removeLayer: (id: string) => {
			layers.delete(id);
			const idx = layerOrder.indexOf(id);
			if (idx >= 0) layerOrder.splice(idx, 1);
		},
		moveLayer,
		getLayersOrder,
		getStyle,
		getPitch: () => pitch,
		getZoom: () => zoom,
		getCenter: () => ({ lng: -73.57, lat: 45.51 }),
		getCanvas: () => canvas,
		triggerRepaint,
	} as unknown as MapLibreMap;

	return {
		map,
		layers,
		layerOrder,
		triggerRepaint,
		moveLayer,
		getLayersOrder,
		getStyle,
		setPitch: (next: number) => {
			pitch = next;
		},
		setZoom: (next: number) => {
			zoom = next;
		},
	};
}

describe('vehicleMesh3d', () => {
	it('builds one generic vehicle mesh with valid indices, all 5 parts, a grounded unit-height shell and no delay-height encoding', () => {
		const geo = buildGenericVehicleGeometry();
		const stride = 7;
		const vertexCount = geo.vertices.length / stride;
		expect(vertexCount).toBeGreaterThan(20);
		expect(vertexCount).toBeLessThan(65536);
		expect(geo.indices.length % 3).toBe(0);
		for (let i = 0; i < geo.indices.length; i++) {
			expect(geo.indices[i]).toBeLessThan(vertexCount);
		}

		const parts = new Set<number>();
		let bodyMinZ = Infinity;
		let bodyMaxZ = -Infinity;
		const bands = new Set<number>();
		for (let i = 0; i < vertexCount; i++) {
			const o = i * stride;
			const part = geo.vertices[o + 6]!;
			parts.add(part);
			if (part === 0) {
				// The ground plinth stays on z = 0 and carries its halo band in the normal's z slot.
				expect(geo.vertices[o + 2]).toBe(0);
				bands.add(geo.vertices[o + 5]!);
			} else if (part !== 4) {
				bodyMinZ = Math.min(bodyMinZ, geo.vertices[o + 2]!);
				bodyMaxZ = Math.max(bodyMaxZ, geo.vertices[o + 2]!);
			}
		}
		expect([...parts].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4]);
		expect([...bands].sort()).toEqual([0, 1]);
		expect(bodyMinZ).toBe(0);
		expect(bodyMaxZ).toBe(1);

		// Every vehicle shares one height: nothing in the shader reads delay or status.
		expect(LIVE_VEHICLE_3D_VERTEX_SOURCE).not.toMatch(/delay|status/i);
		expect(LIVE_VEHICLE_3D_FRAGMENT_SOURCE).toContain('if (vHasHeading < 0.5) discard;');
		// Same sunlight direction as the Record column and corridor layers.
		expect(LIVE_VEHICLE_3D_FRAGMENT_SOURCE).toContain('normalize(vec2(-0.55, -0.83))');
	});

	it('keeps the unit shell mirror-symmetric so a vehicle without a heading is a symmetric puck', () => {
		const geo = buildGenericVehicleGeometry();
		const stride = 7;
		const key = (x: number, y: number, z: number, part: number) =>
			[x, y, z].map((v) => Math.round(v * 1e4) / 1e4 + 0).join(',') + `|${part}`;
		const shell = new Set<string>();
		const points: [number, number, number, number][] = [];
		for (let o = 0; o < geo.vertices.length; o += stride) {
			const part = geo.vertices[o + 6]!;
			if (part < 1 || part > 3) continue;
			const point: [number, number, number, number] = [
				geo.vertices[o]!,
				geo.vertices[o + 1]!,
				geo.vertices[o + 2]!,
				part,
			];
			points.push(point);
			shell.add(key(...point));
		}
		expect(points.length).toBeGreaterThan(100);
		for (const [x, y, z, part] of points) {
			expect(shell.has(key(x, -y, z, part))).toBe(true);
			expect(shell.has(key(-x, y, z, part))).toBe(true);
		}
	});

	it('converts compass bearings 0, 90, 180, and 270 degrees into Web Mercator forward/right axes', () => {
		const check = (bearing: number, expected: readonly [number, number, number, number]) => {
			const [fx, fy, rx, ry] = headingBasis(bearing);
			expect(fx).toBeCloseTo(expected[0], 6);
			expect(fy).toBeCloseTo(expected[1], 6);
			expect(rx).toBeCloseTo(expected[2], 6);
			expect(ry).toBeCloseTo(expected[3], 6);
		};
		// North: forward (0, -1), right (1, 0)
		check(0, [0, -1, 1, 0]);
		// East: forward (1, 0), right (0, 1)
		check(90, [1, 0, 0, 1]);
		// South: forward (0, 1), right (-1, 0)
		check(180, [0, 1, -1, 0]);
		// West: forward (-1, 0), right (0, -1)
		check(270, [-1, 0, 0, -1]);
	});

	it('blends 2D-to-3D smoothly across 0.5..6 deg and computes half-strength perspective scaling', () => {
		expect(liveVehicle3dBlend(0)).toBe(0);
		expect(liveVehicle3dBlend(0.5)).toBe(0);
		expect(liveVehicle3dBlend(3.25)).toBeCloseTo(0.5, 4);
		expect(liveVehicle3dBlend(6)).toBe(1);
		expect(liveVehicle3dBlend(50)).toBe(1);

		expect(halfStrengthPerspectiveScale(1, 1)).toBeCloseTo(1, 6);
		// Far vehicle (anchorW = 2, centerW = 1 -> depthRatio = 0.5) gets world multiplier 1.5x to keep screen legibility.
		expect(halfStrengthPerspectiveScale(2, 1)).toBeCloseTo(1.5, 6);
		// Near vehicle (anchorW = 0.5, centerW = 1 -> depthRatio = 2.0) gets world multiplier 0.75x.
		expect(halfStrengthPerspectiveScale(0.5, 1)).toBeCloseTo(0.75, 6);

		expect(liveVehicle3dBaseSize(10)).toBeCloseTo(0.6, 5);
		expect(liveVehicle3dBaseSize(15)).toBeCloseTo(1.3, 5);
		expect(sampleCssRgb('#e07800', [0, 0, 0])[0]).toBeCloseTo(224 / 255, 3);
	});

	it('picks 3D vehicles by ray-OBB nearest depth, respects heading orientation, handles no-heading pucks, and falls back to screen comfort radius', () => {
		const zoom = 14;
		const worldScale = 512 * 2 ** zoom;
		const baseSize = liveVehicle3dBaseSize(zoom);
		const matrix = orthoMatrix(1000, 800, zoom, 0.8);

		// North-south elongated bus at origin (length ~1.95x width, extending north/south ~ +/- 15px).
		const items: LiveVehicle3dPickItem[] = [
			{
				id: 'north-bus',
				x: 0,
				y: 0,
				bearingDeg: 0,
				hasHeading: true,
				delayPriority: 0,
				highlight: 0,
				index: 0,
			},
			// East-west elongated bus placed 80 px east.
			{
				id: 'east-bus',
				x: 80 / worldScale,
				y: 0,
				bearingDeg: 90,
				hasHeading: true,
				delayPriority: 0,
				highlight: 0,
				index: 1,
			},
			// No-heading symmetric puck placed 160 px east.
			{
				id: 'puck-bus',
				x: 160 / worldScale,
				y: 0,
				bearingDeg: 45,
				hasHeading: false,
				delayPriority: 0,
				highlight: 0,
				index: 2,
			},
		];
		const state = {
			items,
			matrix,
			width: 1000,
			height: 800,
			zoom,
			baseSize,
			pitchFactor: 1,
			worldScale,
			centerW: 1,
		};

		// Direct hit on the north-south bus nose (~12 px north of anchor).
		expect(pickLiveVehicle3dAt(state, { x: 500, y: 400 - 12 })).toBe('north-bus');
		// Direct hit on the east-west bus nose (~12 px east of its anchor at x=580).
		expect(pickLiveVehicle3dAt(state, { x: 580 + 12, y: 400 })).toBe('east-bus');
		// Direct hit on no-heading puck center at x=660.
		expect(pickLiveVehicle3dAt(state, { x: 660, y: 400 })).toBe('puck-bus');
		// Far away returns null.
		expect(pickLiveVehicle3dAt(state, { x: 100, y: 100 })).toBeNull();

		// Comfort fallback prefers delayPriority when two vehicles sit side-by-side just outside exact OBB.
		const tieState = {
			...state,
			items: [
				{
					id: 'on-time-a',
					x: 0,
					y: 0,
					bearingDeg: 0,
					hasHeading: false,
					delayPriority: 0,
					highlight: 0 as const,
					index: 0,
				},
				{
					id: 'late-b',
					x: 0,
					y: 0,
					bearingDeg: 0,
					hasHeading: false,
					delayPriority: 1,
					highlight: 0 as const,
					index: 1,
				},
			],
		};
		expect(pickLiveVehicle3dAt(tieState, { x: 500, y: 400 })).toBe('late-b');
		expect(pickLiveVehicle3dAt(tieState, { x: 500 + 16, y: 400 }, 20)).toBe('late-b');
	});

	it('falls back cleanly when WebGL2 instancing or VAO support is absent', () => {
		const { map, layers } = createFakeMap(50, 13);
		const { gl } = createFakeGl({ capable: false });
		const layer3d = createLiveVehicle3dLayer(map);
		layer3d.ensureAttached();
		const custom = layers.get(LIVE_VEHICLES_3D_LAYER_ID)!;
		expect(custom).toBeDefined();
		custom.onAdd?.(map, gl);
		custom.render(gl, {
			defaultProjectionData: { mainMatrix: orthoMatrix(1000, 800, 13, 0.8) },
		} as never);

		expect(layer3d.unavailable).toBe(true);
		expect(layer3d.ready).toBe(false);
		expect(layer3d.drawnCount).toBe(0);
		expect(readLiveVehicle3dReceipt(map)).toMatchObject({
			ready: false,
			unavailable: true,
			active: false,
			drawnCount: 0,
		});
		layer3d.destroy();
		expect(readLiveVehicle3dReceipt(map)).toBeNull();
	});

	it('uses KHR_parallel_shader_compile non-blockingly, retints without recompiling, handles context loss without deleting lost handles, and cleans up on destroy', () => {
		const { map, layers, triggerRepaint, setPitch } = createFakeMap(50, 13);
		let lost = false;
		const parallel = { ready: false };
		const fakeGl = createFakeGl({ capable: true, parallelExt: parallel, contextLost: () => lost });
		const onReady = vi.fn();

		const layer3d = createLiveVehicle3dLayer(map, { onReady });
		layer3d.setPalette(makePalette());
		layer3d.setFeatures({
			type: 'FeatureCollection',
			features: [
				makeVehicleFeature('v1', -73.57, 45.51, { bearing: 90, hasHeading: 1 }),
				makeVehicleFeature('v2', -73.58, 45.52, {
					body: statusBodyIconId('late'),
					hasHeading: 0,
					stale: 1,
				}),
				makeVehicleFeature('hidden', -73.59, 45.53, { matched: 0 }),
			],
		});
		layer3d.ensureAttached();
		const custom = layers.get(LIVE_VEHICLES_3D_LAYER_ID)!;
		const projection = {
			defaultProjectionData: { mainMatrix: orthoMatrix(1000, 800, 13, 0.8) },
		} as never;

		// Parallel shader compile begins on onAdd without blocking.
		custom.onAdd?.(map, fakeGl.gl);
		expect(layer3d.ready).toBe(false);
		expect(onReady).not.toHaveBeenCalled();
		expect(triggerRepaint).toHaveBeenCalled();

		// While still compiling, render exits cleanly and requests another repaint.
		custom.render(fakeGl.gl, projection);
		expect(layer3d.ready).toBe(false);
		expect(fakeGl.drawInstancedCalls).toHaveLength(0);

		// Once background link completes, layer initializes VAO/buffers, fires onReady, and draws 2 matched vehicles in 1 instanced call.
		parallel.ready = true;
		custom.render(fakeGl.gl, projection);
		expect(layer3d.ready).toBe(true);
		expect(onReady).toHaveBeenCalledTimes(1);
		expect(fakeGl.drawInstancedCalls).toHaveLength(1);
		expect(fakeGl.drawInstancedCalls[0]!.instances).toBe(2);
		expect(layer3d.drawnCount).toBe(2);
		expect(fakeGl.disableCalls).toContain(fakeGl.gl.BLEND);
		expect(fakeGl.disableCalls).toContain(fakeGl.gl.CULL_FACE);
		expect(fakeGl.disableCalls).toContain(fakeGl.gl.POLYGON_OFFSET_FILL);
		expect(fakeGl.bindVaoCalls.at(-1)).toBeNull();
		expect(readLiveVehicle3dReceipt(map)).toMatchObject({
			ready: true,
			unavailable: false,
			active: true,
			drawnCount: 2,
		});

		// Theme retint + stale dimming re-pack instance buffer with zero shader recompilation.
		const compilesBeforeRetint = fakeGl.compileShader.mock.calls.length;
		const uploadsBeforeRetint = fakeGl.uploadedBuffers.length;
		layer3d.setPalette(makePalette({ background: '#f3f6fb', foreground: '#131923' }));
		layer3d.setScene(true, null, 'v1');
		custom.render(fakeGl.gl, projection);
		expect(fakeGl.compileShader.mock.calls.length).toBe(compilesBeforeRetint);
		expect(fakeGl.uploadedBuffers.length).toBeGreaterThan(uploadsBeforeRetint);

		// Forced-colors suppresses 3D bodies cleanly.
		layer3d.setForcedColors(true);
		custom.render(fakeGl.gl, projection);
		expect(layer3d.drawnCount).toBe(0);
		expect(readLiveVehicle3dReceipt(map)?.active).toBe(false);
		layer3d.setForcedColors(false);

		// Flat pitch (<= 0.5 deg) draws 0 vehicles without tearing down GPU handles.
		setPitch(0);
		custom.render(fakeGl.gl, projection);
		expect(layer3d.drawnCount).toBe(0);
		expect(layer3d.ready).toBe(true);
		setPitch(50);

		// Context loss drops GPU handles WITHOUT calling deleteBuffer/deleteVertexArray, then rebuilds on next render.
		lost = true;
		layer3d.handleContextLost();
		expect(layer3d.ready).toBe(false);
		expect(fakeGl.deletedBuffers).toHaveLength(0);
		expect(fakeGl.deletedVaos).toHaveLength(0);
		fakeGl.livePrograms.clear();
		lost = false;
		custom.render(fakeGl.gl, projection);
		expect(layer3d.ready).toBe(true);
		expect(layer3d.drawnCount).toBe(2);

		// Destroy removes layer, clears receipt, and deletes live GPU handles via onRemove.
		custom.onRemove?.(map, fakeGl.gl);
		layer3d.destroy();
		expect(fakeGl.deletedBuffers.length).toBeGreaterThanOrEqual(3);
		expect(fakeGl.deletedVaos.length).toBeGreaterThanOrEqual(1);
		expect(readLiveVehicle3dReceipt(map)).toBeNull();
	});

	it('keeps glazing and halo at 3:1 against every body and dims a stale feed without blending', () => {
		const luminance = ([r, g, b]: readonly number[]) => {
			const lin = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
			return 0.2126 * lin(r!) + 0.7152 * lin(g!) + 0.0722 * lin(b!);
		};
		const contrast = (a: readonly number[], b: readonly number[]) => {
			const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
			return (hi! + 0.05) / (lo! + 0.05);
		};
		const instanceFor = (palette: VehicleSpritePalette, stale = false) => {
			const { map, layers } = createFakeMap(50, 14);
			const fakeGl = createFakeGl();
			const layer3d = createLiveVehicle3dLayer(map);
			layer3d.setPalette(palette);
			layer3d.setFeatures({
				type: 'FeatureCollection',
				features: [makeVehicleFeature('v1', -73.57, 45.51)],
			});
			layer3d.setScene(stale, null, null);
			layer3d.ensureAttached();
			const custom = layers.get(LIVE_VEHICLES_3D_LAYER_ID)!;
			custom.onAdd?.(map, fakeGl.gl);
			custom.render(fakeGl.gl, {
				defaultProjectionData: { mainMatrix: orthoMatrix(1000, 800, 14, 0.8) },
			} as never);
			expect(layer3d.drawnCount).toBe(1);
			const data = fakeGl.uploadedBuffers.at(-1)!;
			const staleCall = (fakeGl.gl.uniform1f as ReturnType<typeof vi.fn>).mock.calls.find(
				([location]) => (location as { name: string }).name === 'staleMix',
			);
			layer3d.destroy();
			return {
				body: [...data.slice(2, 5)],
				detail: [...data.slice(5, 8)],
				halo: [...data.slice(8, 11)],
				staleMix: staleCall?.[1] as number,
			};
		};

		// A body ink that already contrasts is kept exactly (dark theme, bright body).
		const dark = instanceFor(makePalette());
		expect(dark.detail.map((c) => Math.round(c * 255))).toEqual([0x14, 0x14, 0x14]);
		expect(dark.staleMix).toBe(0);

		// A near-white body on a light theme gets a darker glazing and halo, not the theme background.
		const onTime = statusBodyIconId('on_time');
		const lightBg = '#f3f6fb';
		const light = instanceFor(
			makePalette({
				background: lightBg,
				foreground: '#131923',
				bodies: { [onTime]: { fill: '#f5f5f0', detail: lightBg, halo: lightBg } },
			}),
		);
		expect(contrast(light.body, light.detail)).toBeGreaterThanOrEqual(3);
		expect(contrast(light.body, light.halo)).toBeGreaterThanOrEqual(3);

		// A dark body on a dark theme gets a lighter outline instead of vanishing into the basemap.
		const darkOnDark = instanceFor(
			makePalette({
				bodies: { [onTime]: { fill: '#131923', detail: '#141414', halo: '#141414' } },
			}),
		);
		expect(contrast(darkOnDark.body, darkOnDark.halo)).toBeGreaterThanOrEqual(3);
		expect(contrast(darkOnDark.body, darkOnDark.detail)).toBeGreaterThanOrEqual(3);

		// A stale feed mixes colours toward the background on the CPU and passes the same mix to the chevron.
		const stale = instanceFor(makePalette(), true);
		expect(stale.staleMix).toBeCloseTo(0.55, 6);
		expect(luminance(stale.body)).toBeLessThan(luminance(dark.body));
	});

	it('never serializes the full map style in setFeatures or ensureAttached and moves above later layers using getLayersOrder', () => {
		const { map, layerOrder, getStyle, getLayersOrder, moveLayer, setPitch } = createFakeMap(
			50,
			13,
		);
		const layer3d = createLiveVehicle3dLayer(map);
		layer3d.ensureAttached();
		expect(layerOrder).toEqual([LIVE_VEHICLES_3D_LAYER_ID]);
		expect(getStyle).not.toHaveBeenCalled();

		// Motion frames update features repeatedly at 50 deg and at flat 0 deg without touching map style or layer order.
		const fc = {
			type: 'FeatureCollection' as const,
			features: [makeVehicleFeature('v1', -73.57, 45.51)],
		};
		for (let i = 0; i < 5; i++) layer3d.setFeatures(fc);
		setPitch(0);
		for (let i = 0; i < 5; i++) layer3d.setFeatures(fc);
		expect(getStyle).not.toHaveBeenCalled();
		expect(getLayersOrder).not.toHaveBeenCalled();
		expect(moveLayer).not.toHaveBeenCalled();

		// When another layer (e.g. Record columns) attaches above live vehicles, ensureAttached lifts live vehicles back on top without calling getStyle().
		layerOrder.push('record-columns-3d');
		layer3d.ensureAttached();
		expect(getStyle).not.toHaveBeenCalled();
		expect(getLayersOrder).toHaveBeenCalledTimes(1);
		expect(moveLayer).toHaveBeenCalledWith(LIVE_VEHICLES_3D_LAYER_ID);
		expect(layerOrder.at(-1)).toBe(LIVE_VEHICLES_3D_LAYER_ID);

		// Calling ensureAttached again while already on top does not call moveLayer or getStyle.
		moveLayer.mockClear();
		layer3d.ensureAttached();
		expect(getStyle).not.toHaveBeenCalled();
		expect(moveLayer).not.toHaveBeenCalled();
		layer3d.destroy();
	});

	it('keeps local Mercator origin stable across in-city live glides, avoids polygonOffset, orphans instance uploads, and keeps fwidth out of per-fragment nose branches', () => {
		const { map, layers } = createFakeMap(50, 14);
		const fakeGl = createFakeGl();
		const bufferSubDataSpy = vi.spyOn(fakeGl.gl, 'bufferSubData');
		const layer3d = createLiveVehicle3dLayer(map);
		layer3d.setPalette(makePalette());
		layer3d.ensureAttached();
		const custom = layers.get(LIVE_VEHICLES_3D_LAYER_ID)!;
		const projection = {
			defaultProjectionData: { mainMatrix: orthoMatrix(1000, 800, 14, 0.8) },
		} as never;

		custom.onAdd?.(map, fakeGl.gl);
		layer3d.setFeatures({
			type: 'FeatureCollection',
			features: [
				makeVehicleFeature('moving', -73.57, 45.51),
				makeVehicleFeature('parked', -73.58, 45.52),
			],
		});
		custom.render(fakeGl.gl, projection);
		const firstUpload = fakeGl.uploadedBuffers.at(-1)!;
		const parkedFirstX = firstUpload[15]!;
		const parkedFirstY = firstUpload[16]!;

		// Vehicle 0 glides within the same city: vehicle 1's local Float32 coords stay bit-identical.
		layer3d.setFeatures({
			type: 'FeatureCollection',
			features: [
				makeVehicleFeature('moving', -73.568, 45.512),
				makeVehicleFeature('parked', -73.58, 45.52),
			],
		});
		custom.render(fakeGl.gl, projection);
		const secondUpload = fakeGl.uploadedBuffers.at(-1)!;
		expect(secondUpload[15]).toBe(parkedFirstX);
		expect(secondUpload[16]).toBe(parkedFirstY);
		expect(fakeGl.enableCalls).not.toContain(fakeGl.gl.POLYGON_OFFSET_FILL);
		expect(fakeGl.disableCalls).toContain(fakeGl.gl.POLYGON_OFFSET_FILL);
		expect(fakeGl.gl.polygonOffset).not.toHaveBeenCalled();
		expect(bufferSubDataSpy).not.toHaveBeenCalled();

		// Jumping to a distant city re-anchors origin cleanly so coordinates stay small around 0.
		layer3d.setFeatures({
			type: 'FeatureCollection',
			features: [makeVehicleFeature('west', -123.12, 49.28)],
		});
		custom.render(fakeGl.gl, projection);
		const remoteUpload = fakeGl.uploadedBuffers.at(-1)!;
		expect(remoteUpload[0]).toBe(0);
		expect(remoteUpload[1]).toBe(0);

		// Nose branch must not call fwidth() inside per-fragment non-uniform control flow.
		const noseBranch = LIVE_VEHICLE_3D_FRAGMENT_SOURCE.slice(
			LIVE_VEHICLE_3D_FRAGMENT_SOURCE.indexOf('vLocalXY.y > 0.47'),
		);
		expect(noseBranch).not.toContain('fwidth(');

		layer3d.destroy();
	});
});
