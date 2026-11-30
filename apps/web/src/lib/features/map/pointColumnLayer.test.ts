import { describe, expect, it } from 'vitest';
import {
	buildCylinderGeometry,
	pickPointColumnAt,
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
});
