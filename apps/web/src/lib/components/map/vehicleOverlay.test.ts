import type { Map as MapLibreMap } from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VehicleFC, VehicleFeature } from './vehicleLayer';
import {
	createVehicleOverlay,
	CROWDING_BADGE_MIN_ZOOM,
	VEHICLE_OVERLAY_RECEIPT,
	visibleBadge,
} from './vehicleOverlay';
import {
	HEADING_ICON,
	SILENT_ICON,
	VEHICLE_MARKER_GEOMETRY,
	occupancyBadgeIconId,
	statusBodyIconId,
	type VehicleSpriteReceipt,
} from './vehicleSprites';
import { OCCUPANCY_CODES } from '#lib/schemas/types.ts';
import { defined } from '../../../tests/defined.ts';

const FULL = occupancyBadgeIconId('full');

type PaintCall = { kind: string; id?: string; values?: number[]; opacity?: number };

/** The horizontal centre of a drawn sprite, from its [left, top, size] values. */
function centreOf(values: readonly number[] | undefined) {
	const [left, , size] = defined(values, 'the sprite position');
	return defined(left, 'the sprite left edge') + defined(size, 'the sprite size') / 2;
}

function image(id: string, width = 52, height = 52): ImageData {
	return { width, height, id } as unknown as ImageData;
}

function harness() {
	const calls: PaintCall[] = [];
	function contextFor(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
		let opacity = 1;
		return {
			get globalAlpha() {
				return opacity;
			},
			set globalAlpha(value: number) {
				opacity = value;
			},
			putImageData(source: ImageData) {
				canvas.dataset.sprite = (source as ImageData & { id: string }).id;
			},
			setTransform(...values: number[]) {
				if (canvas.dataset.slot === 'vehicle-overlay') calls.push({ kind: 'transform', values });
			},
			clearRect() {
				if (canvas.dataset.slot === 'vehicle-overlay') calls.push({ kind: 'clear' });
			},
			drawImage(source: HTMLCanvasElement, ...values: number[]) {
				if (canvas.dataset.slot === 'vehicle-overlay')
					calls.push({ kind: 'sprite', id: source.dataset.sprite, values, opacity });
			},
			beginPath() {},
			arc(x: number, y: number, radius: number) {
				if (canvas.dataset.slot === 'vehicle-overlay')
					calls.push({ kind: 'circle', values: [x, y, radius], opacity });
			},
			fill() {},
			stroke() {},
			save() {},
			restore() {},
			translate() {},
			rotate(angle: number) {
				if (canvas.dataset.slot === 'vehicle-overlay')
					calls.push({ kind: 'rotate', values: [angle] });
			},
		} as unknown as CanvasRenderingContext2D;
	}
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (
		this: HTMLCanvasElement,
	) {
		return contextFor(this);
	});
	const gl = document.createElement('canvas');
	gl.width = 1200;
	gl.height = 900;
	vi.spyOn(gl, 'getBoundingClientRect').mockReturnValue({ width: 800, height: 600 } as DOMRect);
	const container = document.createElement('div');
	container.appendChild(gl);
	const handlers = new Map<string, Set<() => void>>();
	const on = vi.fn((name: string, handler: () => void) => {
		const values = handlers.get(name) ?? new Set();
		values.add(handler);
		handlers.set(name, values);
	});
	const off = vi.fn((name: string, handler: () => void) => handlers.get(name)?.delete(handler));
	let zoom = 11;
	let pitch = 0;
	let bearing = 0;
	const triggerRepaint = vi.fn();
	const map = {
		getCanvas: () => gl,
		getCanvasContainer: () => container,
		getCenter: () => ({ lng: 0, lat: 0 }),
		getPadding: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
		getZoom: () => zoom,
		getPitch: () => pitch,
		getBearing: () => bearing,
		getRoll: () => 0,
		getVerticalFieldOfView: () => 36.87,
		project: ([lon, lat]: [number, number]) => ({ x: 400 + lon * 20, y: 300 + lat * 20 }),
		triggerRepaint,
		on,
		off,
	} as unknown as MapLibreMap;
	const sprites = {
		pixelRatio: 2,
		sprites: Object.fromEntries(
			[
				'body-a',
				'body-b',
				HEADING_ICON,
				'mark-a',
				'mark-b',
				FULL,
				SILENT_ICON,
				...(['on_time', 'early', 'late'] as const).map(statusBodyIconId),
			].map((id) => [id, image(id)]),
		),
	} as unknown as VehicleSpriteReceipt;
	const pin = image('pin', 88, 120);
	const overlay = createVehicleOverlay(map, sprites, pin);
	return {
		calls,
		container,
		handlers,
		map,
		overlay,
		triggerRepaint,
		on,
		off,
		sprites,
		pin,
		setCamera(next: { zoom?: number; pitch?: number; bearing?: number }) {
			zoom = next.zoom ?? zoom;
			pitch = next.pitch ?? pitch;
			bearing = next.bearing ?? bearing;
		},
	};
}

function feature(
	id: string,
	lon: number,
	extra: Partial<VehicleFeature['properties']> = {},
): VehicleFeature {
	return {
		type: 'Feature',
		geometry: { type: 'Point', coordinates: [lon, 0] },
		properties: {
			id,
			body: `body-${id}`,
			mark: `mark-${id}`,
			bearing: 0,
			hasHeading: 1,
			route: '',
			selected: 0,
			matched: 1,
			stale: 0,
			...extra,
		},
	};
}

afterEach(() => vi.restoreAllMocks());

describe('vehicle moving foreground', () => {
	it('paints compact network marks with early and late visible over on-time vehicles', () => {
		const { overlay, calls, setCamera } = harness();
		const body = (status: 'on_time' | 'early' | 'late') => statusBodyIconId(status);
		const features = [
			feature('on-time', 0, { body: body('on_time') }),
			feature('early', 0, { body: body('early') }),
			feature('late', 1, { body: body('late') }),
		];
		const paint = (zoom: number) => {
			calls.length = 0;
			setCamera({ zoom });
			overlay.draw({ type: 'FeatureCollection', features });
			return calls.filter((call) => call.kind === 'sprite');
		};
		const network = paint(10);
		expect(network.map((call) => call.id)).toEqual([
			body('on_time'),
			body('late'),
			body('early'),
			HEADING_ICON,
			HEADING_ICON,
			HEADING_ICON,
		]);
		expect(network[0]?.values?.[2]).toBeCloseTo(15.6);
		expect(overlay.pick([400, 300])).toBe('early');
		const far = paint(7);
		expect(far[0]?.values?.[2]).toBeCloseTo(15.6);
		expect(overlay.pick([400, 300])).toBe('early');
		expect(paint(11.5)[0]?.values?.[2]).toBeGreaterThan(15.6);
		overlay.destroy();
	});
	it('draws crowding badges from zoom 13 and centres the not-reporting badge below it', () => {
		const { overlay, calls, setCamera } = harness();
		const scene: VehicleFC = {
			type: 'FeatureCollection',
			features: [feature('a', 0, { stale: 1 }), feature('b', 1)],
		};
		const painted = (zoom: number) => {
			calls.length = 0;
			setCamera({ zoom });
			overlay.draw(scene);
			return calls.filter((call) => call.kind === 'sprite').map((call) => call.id);
		};
		expect(CROWDING_BADGE_MIN_ZOOM).toBe(13);
		expect(painted(12.9)).toEqual(['body-b', 'body-a', HEADING_ICON, HEADING_ICON, SILENT_ICON]);
		expect(painted(13)).toEqual([
			'body-b',
			'body-a',
			HEADING_ICON,
			HEADING_ICON,
			'mark-b',
			'mark-a',
			SILENT_ICON,
		]);
		// Vehicle 'a' sits at x 400, with an offset when the crowding badge is drawn.
		const silentCentreX = (zoom: number) => {
			painted(zoom);
			return centreOf(calls.find((call) => call.id === SILENT_ICON)?.values);
		};
		const { offset, pairedOffset } = VEHICLE_MARKER_GEOMETRY.silentBadge;
		expect(silentCentreX(12.9)).toBeCloseTo(400 + offset[0], 3);
		expect(silentCentreX(13)).toBeCloseTo(400 + pairedOffset[0] * 1.04, 3);
		overlay.destroy();
	});

	it('shows crowding badges only from zoom 13', () => {
		for (const code of OCCUPANCY_CODES) {
			const mark = occupancyBadgeIconId(code);
			expect(visibleBadge(mark, 12.9)).toBe('');
			expect(visibleBadge(mark, CROWDING_BADGE_MIN_ZOOM)).toBe(mark);
		}
		expect(visibleBadge('', 15)).toBe('');
	});

	it('keeps the stale marker and vehicle hit targets at zoom 12', () => {
		const { overlay, calls, setCamera } = harness();
		setCamera({ zoom: 12 });
		const late = feature('a', 0, { mark: FULL });
		const stale = feature('b', 1, { mark: FULL, stale: 1 });
		overlay.draw({ type: 'FeatureCollection', features: [late, stale] });
		const sprites = calls.filter((call) => call.kind === 'sprite');
		expect(sprites.map((call) => call.id)).toEqual([
			'body-b',
			'body-a',
			HEADING_ICON,
			HEADING_ICON,
			SILENT_ICON,
		]);
		// The stale marker uses its standalone offset while crowding badges are hidden.
		const scale = 0.78 + (1.3 - 0.78) / 4;
		expect(centreOf(sprites.at(-1)?.values)).toBeCloseTo(
			420 + VEHICLE_MARKER_GEOMETRY.silentBadge.offset[0] * scale,
			3,
		);
		expect(overlay.receipt).toMatchObject({ projectedCount: 2, paintedBodyCount: 2 });
		expect(overlay.pick([400, 300])).toBe('a');
		expect(overlay.pick([420, 300])).toBe('b');
		expect(overlay.pick([420, 300 + 30 * scale])).toBeNull();
		overlay.destroy();
	});

	it('paints full-feature passes and the near-target pin last with the GL backing ratio', () => {
		const { overlay, calls, container, setCamera } = harness();
		setCamera({ zoom: CROWDING_BADGE_MIN_ZOOM });
		overlay.setScene(false, { lon: 3, lat: 0, label: 'Near' }, null, null);
		overlay.draw({
			type: 'FeatureCollection',
			features: [feature('a', 0, { stale: 1 }), feature('b', 1)],
		});
		const ids = calls.filter((call) => call.kind === 'sprite').map((call) => call.id);
		expect(ids).toEqual([
			'body-b',
			'body-a',
			HEADING_ICON,
			HEADING_ICON,
			'mark-b',
			'mark-a',
			SILENT_ICON,
			'pin',
		]);
		expect(calls.find((call) => call.kind === 'transform')?.values).toEqual([1.5, 0, 0, 1.5, 0, 0]);
		expect(overlay.receipt).toMatchObject({
			projectedCount: 2,
			paintedBodyCount: 2,
			drawSequence: 1,
		});
		const canvas = container.querySelector('[data-slot="vehicle-overlay"]') as HTMLCanvasElement;
		expect((canvas as unknown as Record<symbol, unknown>)[VEHICLE_OVERLAY_RECEIPT]).toBe(
			overlay.receipt,
		);
		expect(canvas.width).toBe(1200);
		expect(canvas.height).toBe(900);
		overlay.destroy();
	});

	it('keeps all features projected but picks only matched body bounding boxes in reverse paint order', () => {
		const { overlay } = harness();
		const features: VehicleFC = {
			type: 'FeatureCollection',
			features: [feature('a', 0), feature('b', 1), feature('hidden', 2, { matched: 0 })],
		};
		overlay.draw(features);
		expect(overlay.receipt).toMatchObject({ projectedCount: 3, paintedBodyCount: 2 });
		expect(overlay.pick([410, 300])).toBe('a');
		expect(overlay.pick([414, 300])).toBe('b');
		expect(overlay.pick([386.5, 300])).toBe('a');
		expect(overlay.pick([385, 300])).toBeNull();
		expect(overlay.pick([440, 300])).toBeNull();
		overlay.destroy();
	});

	it('paints smaller viewport-Y symbols first and lets lower source index win exact-Y ties', () => {
		const { overlay, calls } = harness();
		const lower = {
			...feature('a', 0),
			geometry: { type: 'Point' as const, coordinates: [0, 0.25] as const },
		};
		const upper = feature('b', 0);
		overlay.draw({ type: 'FeatureCollection', features: [lower, upper] });
		expect(
			calls
				.filter((call) => call.kind === 'sprite' && call.id?.startsWith('body-'))
				.map((call) => call.id),
		).toEqual(['body-b', 'body-a']);
		expect(overlay.pick([400, 302])).toBe('a');
		overlay.destroy();
	});

	it('never hits or counts a matched body whose sprite is missing', () => {
		const { overlay } = harness();
		overlay.draw({ type: 'FeatureCollection', features: [feature('unknown', 0)] });
		expect(overlay.receipt).toMatchObject({ projectedCount: 1, paintedBodyCount: 0 });
		expect(overlay.pick([400, 300])).toBeNull();
		overlay.destroy();
	});

	it('keeps badge and heading size separate from body pitch scaling and suppresses per-vehicle silent badges during a whole-feed stall', () => {
		const { overlay, calls, setCamera } = harness();
		setCamera({ zoom: CROWDING_BADGE_MIN_ZOOM, pitch: 40, bearing: 45 });
		overlay.setScene(true, null, null, null);
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0, { stale: 1 })] });
		const sprites = calls.filter((call) => call.kind === 'sprite');
		expect(sprites.map((call) => [call.id, call.opacity])).toEqual([
			['body-a', 0.45],
			[HEADING_ICON, 0.45],
			['mark-a', 0.45],
		]);
		expect(sprites[0]?.values?.[2]).toBeCloseTo(26 * 1.04, 3);
		expect(sprites[1]?.values?.[2]).toBeCloseTo(26 * 1.04, 3);
		expect(sprites[2]?.values?.[2]).toBeCloseTo(26 * 1.04 * 0.6, 3);
		expect(centreOf(sprites[2]?.values)).toBeCloseTo(
			400 + VEHICLE_MARKER_GEOMETRY.stateBadge.offset[0] * 1.04,
			3,
		);
		expect(calls.find((call) => call.kind === 'rotate')?.values?.[0] ?? 0).toBeCloseTo(
			(-37.45 * Math.PI) / 180,
			2,
		);

		// When the feed recovers, individual silent vehicles resume showing their silent badge.
		calls.length = 0;
		overlay.setScene(false, null, null, null);
		overlay.redraw();
		const recovered = calls.filter((call) => call.kind === 'sprite');
		expect(recovered.map((call) => [call.id, call.opacity])).toEqual([
			['body-a', 1],
			[HEADING_ICON, 1],
			['mark-a', 1],
			[SILENT_ICON, 1],
		]);
		expect(centreOf(recovered[2]?.values)).toBeCloseTo(
			400 + VEHICLE_MARKER_GEOMETRY.stateBadge.pairedOffset[0] * 1.04,
			3,
		);
		overlay.destroy();
	});

	it('redraws synchronously on camera render without requesting a MapLibre repaint, then disposes listeners and hit records', () => {
		const { overlay, handlers, container, triggerRepaint, setCamera } = harness();
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0)] });
		const first = overlay.receipt.drawSequence;
		handlers.get('render')?.forEach((handler) => handler());
		expect(overlay.receipt.drawSequence).toBe(first);
		setCamera({ zoom: 12, pitch: 40, bearing: 45 });
		handlers.get('render')?.forEach((handler) => handler());
		expect(overlay.receipt.drawSequence).toBe(first + 1);
		expect(triggerRepaint).not.toHaveBeenCalled();
		handlers.get('webglcontextlost')?.forEach((handler) => handler());
		expect(overlay.pick([400, 300])).toBeNull();
		overlay.resume();
		overlay.redraw();
		expect(overlay.pick([400, 300])).toBe('a');
		overlay.destroy();
		expect(overlay.receipt.destroyed).toBe(true);
		expect(container.querySelector('[data-slot="vehicle-overlay"]')).toBeNull();
		expect(handlers.get('render')?.size).toBe(0);
		expect(handlers.get('webglcontextlost')?.size).toBe(0);
	});

	it('keeps failed listener cleanup retryable while removing the owned canvas immediately', () => {
		const { overlay, handlers, container, off } = harness();
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0)] });
		const failure = new Error('render listener detach failed');
		off.mockImplementationOnce(() => {
			throw failure;
		});
		expect(() => overlay.destroy()).toThrow(failure);
		expect(container.querySelector('[data-slot="vehicle-overlay"]')).toBeNull();
		expect(overlay.pick([400, 300])).toBeNull();
		expect(overlay.receipt.destroyed).toBe(false);
		expect(handlers.get('render')?.size).toBe(1);
		expect(handlers.get('webglcontextlost')?.size).toBe(0);
		expect(() => overlay.destroy()).not.toThrow();
		expect(handlers.get('render')?.size).toBe(0);
		expect(overlay.receipt.destroyed).toBe(true);
	});

	it('withholds painted hits through independent 2D and WebGL loss until both contexts recover', () => {
		const { overlay, container, handlers } = harness();
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0)] });
		const canvas = container.querySelector('[data-slot="vehicle-overlay"]') as HTMLCanvasElement;
		const sequence = overlay.receipt.drawSequence;
		canvas.dispatchEvent(new Event('contextlost'));
		expect(overlay.receipt).toMatchObject({
			drawable: false,
			paintedBodyCount: 0,
			drawSequence: sequence,
		});
		expect(overlay.pick([400, 300])).toBeNull();
		handlers.get('webglcontextlost')?.forEach((handler) => handler());
		canvas.dispatchEvent(new Event('contextrestored'));
		expect(overlay.receipt.drawable).toBe(false);
		overlay.resume();
		overlay.redraw();
		expect(overlay.receipt).toMatchObject({ drawable: true, paintedBodyCount: 1 });
		expect(overlay.pick([400, 300])).toBe('a');
		overlay.destroy();
	});

	it('rolls back a mutating second-listener failure and exposes any failed cleanup for retry', () => {
		const { overlay, map, container, handlers, on, off, sprites, pin } = harness();
		overlay.destroy();
		const install = on.getMockImplementation()!;
		const registrationError = new Error('context-loss listener failed after registration');
		on.mockImplementation((name, handler) => {
			install(name, handler);
			if (name === 'webglcontextlost') throw registrationError;
		});
		expect(() => createVehicleOverlay(map, sprites, pin)).toThrow(registrationError);
		expect(container.querySelector('[data-slot="vehicle-overlay"]')).toBeNull();
		expect(handlers.get('render')?.size).toBe(0);
		expect(handlers.get('webglcontextlost')?.size).toBe(0);

		off.mockImplementationOnce(() => {
			throw new Error('first rollback failed');
		});
		let failure: unknown;
		try {
			createVehicleOverlay(map, sprites, pin);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(AggregateError);
		const pending = (
			failure as AggregateError & { overlay: ReturnType<typeof createVehicleOverlay> }
		).overlay;
		expect(pending).toBeDefined();
		expect(container.querySelector('[data-slot="vehicle-overlay"]')).toBeNull();
		expect(handlers.get('render')?.size).toBe(1);
		expect(() => pending.destroy()).not.toThrow();
		expect(handlers.get('render')?.size).toBe(0);
	});

	it('lazily loads 3D bodies on intent, locks glides to MapLibre render frames, cross-fades 0.5..6 deg, keeps badges & forced-colors 2D, and falls back if unavailable', async () => {
		const {
			map,
			calls,
			handlers,
			triggerRepaint,
			sprites,
			pin,
			setCamera,
			overlay: baseOverlay,
		} = harness();
		baseOverlay.destroy();

		let mockReady = false;
		let mockUnavailable = false;
		let mockDrawnCount = 0;
		const setFeatures = vi.fn((fc: VehicleFC) => {
			mockDrawnCount = fc.features.filter((f) => f.properties.matched === 1).length;
		});
		const setScene = vi.fn();
		const setPalette = vi.fn();
		const setForcedColors = vi.fn();
		const ensureAttached = vi.fn();
		const pick3d = vi.fn(() => 'a');
		const handleContextLost = vi.fn();
		const destroy3d = vi.fn();
		let readyCallback: (() => void) | undefined;

		const load3d = vi.fn(async () => ({
			createLiveVehicle3dLayer: (_m: MapLibreMap, opts?: { onReady?: () => void }) => {
				readyCallback = opts?.onReady;
				return {
					get ready() {
						return mockReady;
					},
					get active() {
						return mockReady && !mockUnavailable;
					},
					get unavailable() {
						return mockUnavailable;
					},
					get drawnCount() {
						return mockDrawnCount;
					},
					setFeatures,
					setScene,
					setPalette,
					setForcedColors,
					ensureAttached,
					pick: pick3d,
					handleContextLost,
					destroy: destroy3d,
				};
			},
		}));

		const overlay = createVehicleOverlay(map, sprites, pin, undefined, undefined, {
			enable3d: true,
			load3d: load3d as never,
		});

		// Flat 2D never loads the 3D module.
		setCamera({ zoom: 13, pitch: 0 });
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0, { stale: 1 })] });
		expect(load3d).not.toHaveBeenCalled();
		expect(overlay.receipt).toMatchObject({
			bodyRenderer: '2d',
			threeDReady: false,
			paintedBodyCount: 1,
		});

		// Intent (warm3d) loads the 3D module once.
		overlay.warm3d?.();
		overlay.warm3d?.();
		await Promise.resolve();
		await Promise.resolve();
		expect(load3d).toHaveBeenCalledTimes(1);
		expect(ensureAttached).toHaveBeenCalled();

		// Before GPU ready, pitched draw stays on 2D bodies while requesting a repaint.
		setCamera({ zoom: 13, pitch: 50 });
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0, { stale: 1 })] });
		expect(overlay.receipt.bodyRenderer).toBe('2d');

		// Once 3D reports ready, draw() defers 2D badge paint to MapLibre's render event for frame lockstep.
		mockReady = true;
		readyCallback?.();
		triggerRepaint.mockClear();
		const seqBeforeDraw = overlay.receipt.drawSequence;
		calls.length = 0;
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0, { stale: 1 })] });
		expect(triggerRepaint).toHaveBeenCalled();
		expect(overlay.receipt.drawSequence).toBe(seqBeforeDraw);

		// MapLibre render fires: 2D bodies are skipped at pitch 50 (>= 6 deg), badges still paint, receipt preserves paintedBodyCount.
		handlers.get('render')?.forEach((handler) => handler());
		const drawnAt50 = calls.filter((c) => c.kind === 'sprite').map((c) => c.id);
		expect(drawnAt50).toEqual(['mark-a', SILENT_ICON]);
		expect(overlay.receipt).toMatchObject({
			bodyRenderer: '3d',
			threeDReady: true,
			paintedBodyCount: 1,
		});
		expect(overlay.pick([400, 300])).toBe('a');
		expect(pick3d).toHaveBeenCalledWith({ x: 400, y: 300 });

		// Mid-transition pitch (3 deg) smoothly fades 2D bodies over the 3D mesh instead of popping.
		calls.length = 0;
		setCamera({ zoom: 13, pitch: 3 });
		handlers.get('render')?.forEach((handler) => handler());
		const bodyAt3 = calls.find((c) => c.kind === 'sprite' && c.id === 'body-a');
		expect(bodyAt3).toBeDefined();
		expect(bodyAt3!.opacity).toBeGreaterThan(0);
		expect(bodyAt3!.opacity).toBeLessThan(1);

		// If 3D becomes unavailable, overlay transparently falls back to crisp 2D bodies.
		mockUnavailable = true;
		mockReady = false;
		calls.length = 0;
		setCamera({ zoom: 13, pitch: 50 });
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0)] });
		expect(overlay.receipt.bodyRenderer).toBe('2d');
		expect(calls.some((c) => c.kind === 'sprite' && c.id === 'body-a')).toBe(true);

		// Steady-state full 3D with no 2D badges or pin clears the 2D canvas once, then skips clearRect on subsequent glide frames.
		mockUnavailable = false;
		mockReady = true;
		setCamera({ zoom: 11, pitch: 50 });
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0, { stale: 0 })] });
		calls.length = 0;
		handlers.get('render')?.forEach((handler) => handler());
		expect(calls.filter((c) => c.kind === 'clear')).toHaveLength(1);
		expect(calls.filter((c) => c.kind === 'sprite')).toHaveLength(0);

		calls.length = 0;
		overlay.draw({ type: 'FeatureCollection', features: [feature('a', 0.001, { stale: 0 })] });
		handlers.get('render')?.forEach((handler) => handler());
		expect(calls.filter((c) => c.kind === 'clear')).toHaveLength(0);
		expect(calls.filter((c) => c.kind === 'sprite')).toHaveLength(0);
		expect(overlay.receipt).toMatchObject({
			bodyRenderer: '3d',
			threeDReady: true,
			paintedBodyCount: 1,
		});

		overlay.destroy();
		expect(destroy3d).toHaveBeenCalledTimes(1);
	});
});
