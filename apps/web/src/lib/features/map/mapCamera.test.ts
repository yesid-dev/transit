import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Map as MapLibreMap } from 'maplibre-gl';
import type { RouteFile } from '#lib/schemas/index.ts';

const mocks = vi.hoisted(() => ({
	animate: true,
	slower: 500,
	deferInset: vi.fn(
		(
			_map: unknown,
			consume: (inset: {
				pointOffset: [number, number];
				routePadding: { top: number; right: number; bottom: number; left: number };
			}) => void,
		) =>
			consume({
				pointOffset: [-280, -160],
				routePadding: { top: 64, right: 624, bottom: 384, left: 64 },
			}),
	),
}));

vi.mock('@yesid/motion/policy', () => ({
	shouldAnimate: () => mocks.animate,
}));

vi.mock('@yesid/motion/tokens', () => ({
	duration: {
		get slower() {
			return mocks.slower;
		},
	},
}));

vi.mock('./mapFocusInset', () => ({
	deferMapFocusInset: mocks.deferInset,
}));

async function loadModule() {
	vi.resetModules();
	return import('./mapCamera');
}

function stubMap(zoom = 12) {
	const flyTo = vi.fn();
	const easeTo = vi.fn();
	const jumpTo = vi.fn();
	const fitBounds = vi.fn();
	const fitScreenCoordinates = vi.fn();
	const setPadding = vi.fn();
	const map = {
		getZoom: () => zoom,
		flyTo,
		easeTo,
		jumpTo,
		fitBounds,
		fitScreenCoordinates,
		setPadding,
	} as unknown as MapLibreMap;
	return { map, flyTo, easeTo, jumpTo, fitBounds, fitScreenCoordinates, setPadding };
}

const EAST_LEG: [number, number][] = [
	[-73.6, 45.5],
	[-73.58, 45.5],
];

function routeWithShape(): RouteFile {
	return {
		generated_utc: '2026-06-21T00:00:00Z',
		id: '161',
		directions: [{ dir: 0, shape: { type: 'LineString', coordinates: EAST_LEG } }],
	} as unknown as RouteFile;
}

function routeNoShape(): RouteFile {
	return {
		generated_utc: '2026-06-21T00:00:00Z',
		id: '161',
		directions: [{ dir: 0, shape: null }],
	} as unknown as RouteFile;
}

afterEach(() => {
	mocks.animate = true;
	mocks.slower = 500;
	vi.clearAllMocks();
});

it('resetNorth eases to north and flat with the north intent', async () => {
	const { resetNorth } = await loadModule();
	const { map, easeTo } = stubMap();
	resetNorth(null);
	resetNorth(map);
	expect(easeTo).toHaveBeenLastCalledWith(
		{ bearing: 0, pitch: 0, roll: 0, duration: 300 },
		{ cameraIntent: 'north' },
	);
	mocks.animate = false;
	resetNorth(map);
	expect(easeTo).toHaveBeenLastCalledWith(
		{ bearing: 0, pitch: 0, roll: 0, duration: 0 },
		{ cameraIntent: 'north' },
	);
});

describe('panTo', () => {
	it('defers one inset sample then tags an offset flyTo without persistent padding', async () => {
		const { panTo } = await loadModule();
		const { map, flyTo, easeTo, jumpTo, fitScreenCoordinates, setPadding } = stubMap();

		panTo(map, [-73.6, 45.5], 16);

		expect(mocks.deferInset).toHaveBeenCalledOnce();
		expect(flyTo).toHaveBeenCalledOnce();
		const [options, eventData] = flyTo.mock.calls[0]!;
		expect(options).toMatchObject({
			center: [-73.6, 45.5],
			zoom: 16,
			offset: [-280, -160],
			essential: true,
		});
		expect(options).not.toHaveProperty('padding');
		expect(options).not.toHaveProperty('curve');
		expect(options).not.toHaveProperty('maxDuration');
		expect(eventData).toEqual({ cameraIntent: 'focus' });
		expect(easeTo).not.toHaveBeenCalled();
		expect(jumpTo).not.toHaveBeenCalled();
		expect(fitScreenCoordinates).not.toHaveBeenCalled();
		expect(setPadding).not.toHaveBeenCalled();
	});

	it('uses the local cubic-bezier(0.2, 0.8, 0.2, 1) numeric ease-out', async () => {
		const { panTo } = await loadModule();
		const { map, flyTo } = stubMap();

		panTo(map, [-73.6, 45.5], 16);
		const easing = flyTo.mock.calls[0]?.[0]?.easing as (t: number) => number;

		expect(easing(0)).toBe(0);
		expect(easing(0.25)).toBeCloseTo(0.7672843, 6);
		expect(easing(0.5)).toBeCloseTo(0.94607946, 6);
		expect(easing(1)).toBe(1);
	});

	it('uses an instantaneous tagged easeTo with the non-zero offset under reduced motion', async () => {
		mocks.animate = false;
		const { panTo } = await loadModule();
		const { map, flyTo, easeTo, jumpTo, setPadding } = stubMap();

		panTo(map, [-73.6, 45.5], 16);

		expect(easeTo).toHaveBeenCalledOnce();
		const [options, eventData] = easeTo.mock.calls[0]!;
		expect(options).toMatchObject({
			center: [-73.6, 45.5],
			zoom: 16,
			duration: 0,
			offset: [-280, -160],
		});
		expect(options).not.toHaveProperty('padding');
		expect(eventData).toEqual({ cameraIntent: 'focus' });
		expect(flyTo).not.toHaveBeenCalled();
		expect(jumpTo).not.toHaveBeenCalled();
		expect(setPadding).not.toHaveBeenCalled();
	});

	it('uses an instantaneous tagged easeTo when animation is turned off explicitly', async () => {
		const { panTo } = await loadModule();
		const { map, flyTo, easeTo } = stubMap();

		panTo(map, [-73.6, 45.5], 16, undefined, false);

		expect(easeTo).toHaveBeenCalledOnce();
		const [options, eventData] = easeTo.mock.calls[0]!;
		expect(options).toMatchObject({
			center: [-73.6, 45.5],
			zoom: 16,
			duration: 0,
			offset: [-280, -160],
		});
		expect(eventData).toEqual({ cameraIntent: 'focus' });
		expect(flyTo).not.toHaveBeenCalled();
	});

	it('is a no-op without a map', async () => {
		const { panTo } = await loadModule();
		expect(() => panTo(null, [-73.6, 45.5], 16)).not.toThrow();
		expect(mocks.deferInset).not.toHaveBeenCalled();
	});
});

describe('focusCoordinate', () => {
	it('returns synchronously and never zooms out from the current view', async () => {
		const { focusCoordinate } = await loadModule();
		const { map, flyTo } = stubMap(18);

		expect(focusCoordinate(map, [-73.6, 45.5], 16)).toBe(true);
		expect(flyTo.mock.calls[0]?.[0]).toMatchObject({
			center: [-73.6, 45.5],
			zoom: 18,
			offset: [-280, -160],
		});
	});

	it('raises to the floor when the current view is wider', async () => {
		const { focusCoordinate } = await loadModule();
		const { map, flyTo } = stubMap(11);

		focusCoordinate(map, [-73.6, 45.5], 16);
		expect(flyTo.mock.calls[0]?.[0]).toMatchObject({ zoom: 16 });
	});

	it('forwards explicit non-animated focus to easeTo even with motion allowed', async () => {
		const { focusCoordinate } = await loadModule();
		const { map, flyTo, easeTo } = stubMap(11);

		expect(focusCoordinate(map, [-73.6, 45.5], 16, undefined, false)).toBe(true);
		expect(easeTo.mock.calls[0]?.[0]).toMatchObject({ zoom: 16, duration: 0 });
		expect(flyTo).not.toHaveBeenCalled();
	});

	it('returns false without a map', async () => {
		const { focusCoordinate } = await loadModule();
		expect(focusCoordinate(null, [-73.6, 45.5], 16)).toBe(false);
	});
});

describe('createMapCamera published bounds', () => {
	const size = { width: 390, height: 844 };
	const vancouver = { bounds: [-123.3, 49.0, -122.5, 49.4], size };
	const tokyo = { bounds: [138.9, 35.4, 140.1, 36.0], size };
	function cameraMap(center: [number, number], zoom: number) {
		const calls = {
			jumpTo: vi.fn(),
			fitBounds: vi.fn(),
			setMaxBounds: vi.fn(),
			setMinZoom: vi.fn(),
		};
		const map = {
			...calls,
			getCenter: () => ({ lng: center[0], lat: center[1] }),
			getZoom: () => zoom,
			getBearing: () => 12,
			getPitch: () => 30,
			getRoll: () => 0,
			getPadding: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
		} as unknown as MapLibreMap;
		return { map, calls };
	}

	it('an unframed camera never fits a built-in region', async () => {
		const { createMapCamera } = await loadModule();
		const camera = createMapCamera();
		const { map, calls } = cameraMap([-73.57, 45.5], 11);
		for (const bounds of [
			undefined,
			[],
			[Number.NaN, 49, -122.5, 49.4],
			[-122.5, 49, -123.3, 49.4],
		]) {
			expect(camera.initial({ size, bounds })).toBeNull();
			expect(camera.initial({ size, bounds, center: [-123, 49.2] })).toBeNull();
			camera.attach(map, { size, bounds });
			camera.update(map, { size, bounds, fitPadding: 24 });
		}
		for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
		camera.update(map, vancouver);
		expect(calls.fitBounds).toHaveBeenCalledExactlyOnceWith(
			[
				[-123.3, 49.0],
				[-122.5, 49.4],
			],
			expect.objectContaining({ duration: 0 }),
		);
	});

	it("a provider change cannot reuse the previous provider's camera", async () => {
		const { createMapCamera } = await loadModule();
		const camera = createMapCamera();
		const first = cameraMap([-123.1, 49.28], 15);
		camera.attach(first.map, vancouver);
		camera.interact();
		const recovery = camera.capture(first.map, vancouver);
		const next = cameraMap([139.5, 35.7], 9);
		camera.attach(next.map, tokyo, recovery);
		for (const [jump] of next.calls.jumpTo.mock.calls) {
			expect(jump.center).not.toEqual([-123.1, 49.28]);
			expect(jump.zoom).not.toBe(15);
		}
		camera.update(next.map, { ...tokyo, fitPadding: 24 });
		expect(next.calls.fitBounds).toHaveBeenCalledWith(
			[
				[138.9, 35.4],
				[140.1, 36.0],
			],
			expect.objectContaining({ duration: 0 }),
		);
	});

	it('re-applies minZoom and maxBounds after re-attaching a new map instance when user owns the camera', async () => {
		const { createMapCamera } = await loadModule();
		const camera = createMapCamera();
		const first = cameraMap([-123.1, 49.28], 15);
		camera.attach(first.map, vancouver);
		camera.interact();
		camera.update(first.map, { ...vancouver, fitPadding: 24 });
		expect(first.calls.setMinZoom).toHaveBeenCalledTimes(1);
		expect(first.calls.setMaxBounds).toHaveBeenCalledTimes(2);

		// Simulate WebGL context loss & re-attach with a fresh MapLibre instance and unchanged bounds.
		const recovered = cameraMap([-123.1, 49.28], 15);
		camera.attach(recovered.map, vancouver);
		camera.interact();
		camera.update(recovered.map, { ...vancouver, fitPadding: 24 });
		expect(recovered.calls.setMinZoom).toHaveBeenCalledTimes(1);
		expect(recovered.calls.setMaxBounds).toHaveBeenCalledTimes(2);
	});
});

describe('fitRouteBounds', () => {
	it('tags a route fit with asymmetric inset padding, token duration, and no offset', async () => {
		mocks.animate = true;
		mocks.slower = 731;
		const { fitRouteBounds } = await loadModule();
		const { map, fitBounds, fitScreenCoordinates, setPadding } = stubMap();

		expect(fitRouteBounds(map, routeWithShape())).toBe(true);
		expect(fitBounds).toHaveBeenCalledOnce();
		const [bounds, options, eventData] = fitBounds.mock.calls[0]!;
		expect(bounds).toEqual([
			[-73.6, 45.5],
			[-73.58, 45.5],
		]);
		expect(options).toMatchObject({
			padding: { top: 64, right: 624, bottom: 384, left: 64 },
			maxZoom: 15,
			duration: 731,
		});
		const easing = options.easing as (t: number) => number;
		expect(easing(0)).toBe(0);
		expect(easing(0.25)).toBeCloseTo(0.7672843, 6);
		expect(easing(0.5)).toBeCloseTo(0.94607946, 6);
		expect(easing(1)).toBe(1);
		expect(options).not.toHaveProperty('offset');
		expect(options).not.toHaveProperty('maxDuration');
		expect(eventData).toEqual({ cameraIntent: 'focus' });
		expect(fitScreenCoordinates).not.toHaveBeenCalled();
		expect(setPadding).not.toHaveBeenCalled();
	});

	it('uses the same framing with duration zero under reduced motion', async () => {
		mocks.animate = false;
		const { fitRouteBounds } = await loadModule();
		const { map, fitBounds, flyTo, easeTo, fitScreenCoordinates, setPadding } = stubMap();

		fitRouteBounds(map, routeWithShape());

		expect(fitBounds.mock.calls[0]?.[1]).toMatchObject({
			padding: { top: 64, right: 624, bottom: 384, left: 64 },
			duration: 0,
		});
		expect(fitBounds.mock.calls[0]?.[1]).not.toHaveProperty('offset');
		expect(fitBounds.mock.calls[0]?.[2]).toEqual({ cameraIntent: 'focus' });
		expect(flyTo).not.toHaveBeenCalled();
		expect(easeTo).not.toHaveBeenCalled();
		expect(fitScreenCoordinates).not.toHaveBeenCalled();
		expect(setPadding).not.toHaveBeenCalled();
	});

	it('returns false without usable route geometry and schedules no sample', async () => {
		const { fitRouteBounds } = await loadModule();
		const { map, fitBounds } = stubMap();

		expect(fitRouteBounds(map, routeNoShape())).toBe(false);
		expect(fitBounds).not.toHaveBeenCalled();
		expect(mocks.deferInset).not.toHaveBeenCalled();
	});

	it('forwards explicit non-animated focus to easeTo even with motion allowed', async () => {
		const { focusCoordinate } = await loadModule();
		const { map, flyTo, easeTo } = stubMap(11);

		expect(focusCoordinate(map, [-73.6, 45.5], 16, undefined, false)).toBe(true);
		expect(easeTo.mock.calls[0]?.[0]).toMatchObject({ zoom: 16, duration: 0 });
		expect(flyTo).not.toHaveBeenCalled();
	});

	it('returns false without a map', async () => {
		const { fitRouteBounds } = await loadModule();
		expect(fitRouteBounds(null, routeWithShape())).toBe(false);
	});
});
