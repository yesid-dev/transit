import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
import type { PointColumn } from './recordExtrusions';
import { RECORD_CORRIDOR_BLEND_ZOOM, RECORD_DETAIL_MIN_ZOOM } from './recordMap';
import {
	attachPointColumnMesh,
	buildCylinderGeometry,
	buildPointColumnInstances,
	pickPointColumnAt,
	POINT_COLUMN_VERTEX_SOURCE,
	pointColumnDetailFactor,
	type PointColumnPickItem,
} from './pointColumnLayer';

function orthoMatrix(width: number, height: number, zoom: number, tilt = 0): Float32Array {
	// Maps origin-relative Mercator (x, y, z) to NDC:
	// x_ndc = (x * worldScale) / (width / 2)
	// y_ndc = (-y * worldScale + z * worldScale * tilt) / (height / 2)
	// z_ndc = -z * worldScale * 0.001 (higher z is closer to camera)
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

describe('pointColumnLayer', () => {
	it('builds a 16-sided cylinder with cap indices before shaft indices', () => {
		const geo = buildCylinderGeometry(16);
		expect(geo.capIndexCount).toBe(16 * 3);
		expect(geo.totalIndexCount).toBe(16 * 3 + 16 * 6);
		expect(geo.indices.length).toBe(geo.totalIndexCount);
		// Vertex 0 is cap center (0, 0, z=1, cap=1).
		expect(Array.from(geo.vertices.slice(0, 4))).toEqual([0, 0, 1, 1]);
		// First rim vertex sits on the unit circle at angle 0 (1, 0, z=1, cap=1).
		expect(geo.vertices[4]).toBeCloseTo(1, 6);
		expect(geo.vertices[5]).toBeCloseTo(0, 6);
		expect(geo.vertices[6]).toBe(1);
		expect(geo.vertices[7]).toBe(1);
	});

	it('picks flat 2D columns within a 5 px comfort radius and prefers higher severity on overlap', () => {
		const zoom = 12;
		const worldScale = 512 * 2 ** zoom;
		const items: PointColumnPickItem[] = [
			{ id: 'calm', x: 0, y: 0, step: 0, height: 0, fraction: 0, overview: true },
			{
				id: 'worst',
				x: 2 / worldScale,
				y: 0,
				step: 4,
				height: 120,
				fraction: 0.74,
				overview: true,
			},
			{
				id: 'detail-only',
				x: 40 / worldScale,
				y: 0,
				step: 3,
				height: 80,
				fraction: 0.59,
				overview: false,
			},
		];
		const state = {
			items,
			matrix: orthoMatrix(1000, 800, zoom),
			width: 1000,
			height: 800,
			zoom,
			waits: false,
			heightScale: 0,
			detail: 0,
		};

		// Overlapping center prefers the higher-severity dot.
		expect(pickPointColumnAt(state, { x: 500, y: 400 })).toBe('worst');
		// Comfort 5 px hit radius catches a miss just outside a tiny dot at overview zoom.
		const tinyOverview = {
			...state,
			items: [items[0]!],
			zoom: 10,
			matrix: orthoMatrix(1000, 800, 10),
		};
		expect(pickPointColumnAt(tinyOverview, { x: 500 - 4, y: 400 })).toBe('calm');
		// Detail-only stops are not hit when detail === 0, and become hittable when detail === 1.
		expect(pickPointColumnAt(state, { x: 540, y: 400 })).toBeUndefined();
		expect(pickPointColumnAt({ ...state, detail: 1 }, { x: 540, y: 400 })).toBe('detail-only');
	});

	it('picks pitched 3D columns on both circular cap and shaft, preferring nearest depth', () => {
		const zoom = 13;
		const worldScale = 512 * 2 ** zoom;
		const heightScale = 50 / worldScale;
		const matrix = orthoMatrix(1000, 800, zoom, 0.8);
		const items: PointColumnPickItem[] = [
			{ id: 'back', x: 0, y: -10 / worldScale, step: 2, height: 60, fraction: 0.5, overview: true },
			{ id: 'front', x: 0, y: 0, step: 4, height: 120, fraction: 0.8, overview: true },
		];
		const state = {
			items,
			matrix,
			width: 1000,
			height: 800,
			zoom,
			waits: false,
			heightScale,
			detail: 1,
		};

		// Top cap of 'front' shifts upward by fraction * 50 * 0.8 = 32 px -> y = 400 - 32 = 368.
		expect(pickPointColumnAt(state, { x: 500, y: 368 })).toBe('front');
		// Mid-shaft of 'front' at y = 384 (16 px above base) hits 'front' in front of 'back'.
		expect(pickPointColumnAt(state, { x: 500, y: 384 })).toBe('front');
		// Far away misses both.
		expect(pickPointColumnAt(state, { x: 700, y: 400 })).toBeUndefined();
	});

	it('honors an expanded touch hit radius (12 px) while keeping mouse default at 5 px in 2D and 3D', () => {
		const zoom = 11;
		const worldScale = 512 * 2 ** zoom;
		const items: PointColumnPickItem[] = [
			{ id: 'stop-1', x: 0, y: 0, step: 0, height: 40, fraction: 0.5, overview: true },
		];
		const flatState = {
			items,
			matrix: orthoMatrix(1000, 800, zoom),
			width: 1000,
			height: 800,
			zoom,
			waits: false,
			heightScale: 0,
			detail: 1,
		};
		// 9 px from center misses mouse default (5 px) but hits on touch (12 px).
		expect(pickPointColumnAt(flatState, { x: 509, y: 400 })).toBeUndefined();
		expect(pickPointColumnAt(flatState, { x: 509, y: 400 }, 5)).toBeUndefined();
		expect(pickPointColumnAt(flatState, { x: 509, y: 400 }, 12)).toBe('stop-1');

		// Same offset horizontally from the pitched 3D column shaft/cap misses at 5 px and hits at 12 px.
		const pitchedState = {
			...flatState,
			matrix: orthoMatrix(1000, 800, zoom, 0.8),
			heightScale: 50 / worldScale,
		};
		expect(pickPointColumnAt(pitchedState, { x: 509, y: 380 })).toBeUndefined();
		expect(pickPointColumnAt(pitchedState, { x: 509, y: 380 }, 12)).toBe('stop-1');
	});

	it('fades 2D depth bias uniformly with pitch and stores pre-partition severity rank', () => {
		expect(POINT_COLUMN_VERTEX_SOURCE).toContain(
			'clip.z -= (1.0 - pitchFactor) * meta.w * 0.001 * clip.w;',
		);
		expect(POINT_COLUMN_VERTEX_SOURCE).not.toContain('gl_InstanceID');
		expect(POINT_COLUMN_VERTEX_SOURCE).not.toContain('meta.x <= 0.0');

		// Columns arrive sorted ascending by severity: calm detail stops first, worst overview stop last.
		const columns: PointColumn[] = [
			{ id: 'calm-detail', center: [0.3, 0.35], step: 0, height: 0, fraction: 0 },
			{ id: 'mid-detail', center: [0.3, 0.35], step: 1, height: 20, fraction: 0.18 },
			{ id: 'worst-overview', center: [0.3, 0.35], step: 4, height: 120, fraction: 0.74 },
		];
		const colours = new Map<string, readonly [number, number, number]>(
			columns.map(({ id }) => [id, [1, 0, 0]]),
		);
		const { ordered, overviewCount, instanceData } = buildPointColumnInstances(
			columns,
			colours,
			new Set(['worst-overview']),
		);
		expect(overviewCount).toBe(1);
		expect(ordered.map(({ id }) => id)).toEqual(['worst-overview', 'calm-detail', 'mid-detail']);
		// Even though worst-overview sits at instance index 0, its pre-partition rank (meta.w) stays highest.
		const rankAt = (instanceIndex: number) => instanceData[instanceIndex * 9 + 8]!;
		expect(rankAt(0)).toBeCloseTo(2 / 3, 6);
		expect(rankAt(1)).toBeCloseTo(0 / 3, 6);
		expect(rankAt(2)).toBeCloseTo(1 / 3, 6);
		expect(rankAt(0)).toBeGreaterThan(rankAt(1));
		expect(rankAt(0)).toBeGreaterThan(rankAt(2));
	});

	it('aligns waits detail visibility to RECORD_DETAIL_MIN_ZOOM to avoid underlay overlap', () => {
		expect(pointColumnDetailFactor(12, true)).toBe(0);
		expect(pointColumnDetailFactor(RECORD_CORRIDOR_BLEND_ZOOM + 0.25, true)).toBe(0);
		expect(pointColumnDetailFactor(RECORD_DETAIL_MIN_ZOOM - 0.01, true)).toBe(0);
		expect(pointColumnDetailFactor(RECORD_DETAIL_MIN_ZOOM, true)).toBe(1);
		expect(pointColumnDetailFactor(14, true)).toBe(1);

		expect(pointColumnDetailFactor(RECORD_CORRIDOR_BLEND_ZOOM, false)).toBe(0);
		expect(
			pointColumnDetailFactor((RECORD_CORRIDOR_BLEND_ZOOM + RECORD_DETAIL_MIN_ZOOM) / 2, false),
		).toBeCloseTo(0.5, 6);
		expect(pointColumnDetailFactor(RECORD_DETAIL_MIN_ZOOM, false)).toBe(1);
	});

	it('returns cleanly from onAdd when WebGL2 VAO or instancing methods are absent', () => {
		let added: CustomLayerInterface | undefined;
		const map = {
			isStyleLoaded: () => true,
			getLayer: () => undefined,
			addLayer: (layer: CustomLayerInterface) => {
				added = layer;
			},
			removeLayer: vi.fn(),
			on: vi.fn(),
			off: vi.fn(),
		} as unknown as MapLibreMap;
		const columns: PointColumn[] = [
			{ id: 's1', center: [0.3, 0.35], step: 2, height: 40, fraction: 0.34 },
		];
		const detach = attachPointColumnMesh(map, columns, new Map([['s1', [0.5, 0.5, 0.5]]]), {
			waits: false,
			outline: [0, 0, 0],
		});
		expect(added).toBeDefined();
		const degradedGl = {
			createProgram: vi.fn(),
		} as unknown as WebGL2RenderingContext;
		expect(() => added!.onAdd?.(map, degradedGl)).not.toThrow();
		expect(degradedGl.createProgram).not.toHaveBeenCalled();
		detach();
	});

	it('marks all columns as overview-visible at far zoom when no overview cap is supplied', () => {
		const columns: PointColumn[] = Array.from({ length: 305 }, (_, i) => ({
			id: `stop-${i}`,
			center: [0.3 + i * 1e-6, 0.35] as const,
			step: (i % 5) as 0 | 1 | 2 | 3 | 4,
			height: i,
			fraction: 0.2,
		}));
		const colours = new Map<string, readonly [number, number, number]>(
			columns.map(({ id }) => [id, [1, 0, 0]]),
		);
		const { ordered, overviewCount, pickItems } = buildPointColumnInstances(columns, colours);
		expect(overviewCount).toBe(305);
		expect(ordered).toHaveLength(305);
		expect(pickItems.every((item) => item.overview)).toBe(true);
		// Pickable even at zoom 8 with detail=0.
		expect(
			pickPointColumnAt(
				{
					items: pickItems.slice(0, 1),
					matrix: orthoMatrix(1000, 800, 8),
					width: 1000,
					height: 800,
					zoom: 8,
					waits: true,
					heightScale: 0,
					detail: 0,
				},
				{ x: 500, y: 400 },
			),
		).toBe('stop-0');
	});
});
