import { describe, expect, it } from 'vitest';
import providers from '../../../../e2e/providers.json';
import { mapViewportOptions } from '#lib/components/map/viewport.ts';
import { deriveMapFitPadding } from '../map/mapCameraFraming.ts';
import {
	cityProjection,
	frameCentre,
	frameOfPoints,
	frameOfSubject,
	posterProjection,
	WHOLE_POSTER,
	type PosterPoint,
} from './posterProjection.ts';

type Bounds = [number, number, number, number];
const cities = [
	...providers.providers.map(({ id, fit_bounds }) => [id, fit_bounds as Bounds] as const),
	// Taller than the picture's clear area, so the height decides the scale.
	['a tall city', [-123.1575, 49.6963, -123.0991, 49.8743] as Bounds] as const,
];

describe('posterProjection', () => {
	it.each(cities)('places %s as the camera that took its picture does', (_, bounds) => {
		const [west, south, east, north] = bounds;
		const camera = mapViewportOptions(bounds, deriveMapFitPadding(false, 390), null, {
			width: 390,
			height: 844,
		})!;
		const project = posterProjection(bounds);
		const [left, bottom] = project(west, south);
		const [right, top] = project(east, north);

		// One world is 512 pixels wide at zoom 0, so the camera's zoom gives the width in pixels.
		const scale = 512 * 2 ** camera.minZoom!;
		expect(right - left).toBeCloseTo(((east - west) / 360) * scale, 6);
		// The corners of the camera's view are the corners of the picture.
		const [[viewWest, viewSouth], [viewEast, viewNorth]] = camera.maxBounds;
		const corner = project(viewWest, viewNorth);
		const opposite = project(viewEast, viewSouth);
		expect(corner[0]).toBeCloseTo(0, 1);
		expect(corner[1]).toBeCloseTo(0, 1);
		expect(opposite[0]).toBeCloseTo(390, 1);
		expect(opposite[1]).toBeCloseTo(844, 1);
		// The bounds fill the area clear of the controls one way and stay inside it the other.
		expect(Math.max((right - left) / 358, (bottom - top) / 572)).toBeCloseTo(1, 6);
		expect((left + right) / 2).toBeCloseTo(195, 6);
		expect((top + bottom) / 2).toBeCloseTo(446, 6);
	});
});

describe('frameOfPoints', () => {
	const line = (count: number, at: (index: number) => PosterPoint) =>
		Array.from({ length: count }, (_, index) => at(index));

	it('centres on the middle 80% of the points, whatever the far ends do', () => {
		// 101 points: the 10th and 90th percentiles are the points 10 and 90.
		const points = line(101, (index) => [100 + index, 400 + 2 * index]);
		const frame = frameOfPoints(points);
		expect(frame.fx).toBeCloseTo(150 / 390, 4);
		expect(frame.fy).toBeCloseTo(500 / 844, 4);
		expect(frame.a).toBeCloseTo(390 / 80, 4);
		expect(frame.b).toBeCloseTo(390 / 160, 4);

		const stretched = points.map(([x, y], index): PosterPoint => (index < 5 ? [0, 0] : [x, y]));
		expect(frameOfPoints(stretched)).toEqual(frame);
	});

	it('leaves out points beyond the edge of the picture', () => {
		const points = line(40, (index) => [100 + index, 400 + index]);
		const beyond = line(40, () => [-50, 900]);
		expect(frameOfPoints([...points, ...beyond])).toEqual(frameOfPoints(points));
	});

	it('shows the whole picture with fewer than 20 points on it', () => {
		const points = line(19, (index) => [100 + index, 400 + index]);
		const beyond = line(30, () => [500, 400]);
		expect(frameOfPoints([])).toEqual(WHOLE_POSTER);
		expect(frameOfPoints([...points, ...beyond])).toEqual(WHOLE_POSTER);
		expect(frameOfPoints([...points, [150, 500]])).not.toEqual(WHOLE_POSTER);
		expect(WHOLE_POSTER.fy).toBeCloseTo(446 / 844, 4);
	});

	it('stays finite when every point shares one place', () => {
		const frame = frameOfPoints(line(30, () => [195, 446]));
		expect(Object.values(frame).every(Number.isFinite)).toBe(true);
	});
});

describe('frameOfSubject', () => {
	it('fits every point into 72% of the window', () => {
		const frame = frameOfSubject([
			[100, 400],
			[178, 500],
			[120, 556],
		])!;
		expect(frame.fx).toBeCloseTo(139 / 390, 4);
		expect(frame.fy).toBeCloseTo(478 / 844, 4);
		expect(frame.a).toBeCloseTo((0.72 * 390) / 78, 4);
		expect(frame.b).toBeCloseTo((0.72 * 390) / 156, 4);
	});

	it('is centred on a single stop', () => {
		const [x, y] = frameCentre(frameOfSubject([[100, 400]])!);
		expect(x).toBeCloseTo(100, 1);
		expect(y).toBeCloseTo(400, 1);
	});

	it('needs at least half of the points on the picture', () => {
		const inside: PosterPoint = [100, 400];
		const outside: PosterPoint = [-20, 400];
		expect(frameOfSubject([inside, outside])).toEqual(frameOfSubject([inside]));
		expect(frameOfSubject([inside, outside, outside])).toBeNull();
		expect(frameOfSubject([outside])).toBeNull();
		expect(frameOfSubject([])).toBeNull();
	});
});

it('places a city by the bounds its picture was taken with', () => {
	const bounds: Bounds = [-74, 45.4, -73.4, 45.8];
	const place = { lon: -73.6, lat: 45.5 };
	const placed = posterProjection(bounds)(place.lon, place.lat);
	expect(cityProjection({ fit_bounds: bounds, bounds: [0, 0, 1, 1] })?.(place)).toEqual(placed);
	expect(cityProjection({ fit_bounds: null, bounds })?.(place)).toEqual(placed);
	expect(cityProjection({ fit_bounds: null, bounds: null })).toBeNull();
	expect(cityProjection(null)).toBeNull();
});
