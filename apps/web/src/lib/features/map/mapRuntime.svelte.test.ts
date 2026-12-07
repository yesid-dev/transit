import { tick } from 'svelte';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import { afterEach, describe, expect, it } from 'vitest';
import type {
	VehicleMotionController,
	VehicleOverlay,
	VehicleSpriteReceipt,
} from '#lib/components/map/index.ts';
import { emptyFilterState } from '#lib/filters/index.ts';
import { createMapRuntime, type MapRuntimeFeed } from './mapRuntime.svelte';
import type { MapSessionInteractionHandlers, MapSessionMapPort } from './mapSession';
import { createMapSelectionController } from './selectionSession/mapSelectionController.svelte';

const cleanups: Array<() => void> = [];

function createTestPort() {
	let retintCount = 0;
	let feedCount = 0;
	let motionCount = 0;
	let motionDestroyed = 0;
	let overlayHeld = false;
	let overlayRedraws = 0;
	let overlaySprites = 0;
	let paletteTrigger: (() => void) | null = null;
	let activeInteractions = 0;
	let handlers: MapSessionInteractionHandlers | null = null;
	let overlayPickId: string | null = null;

	const port: MapSessionMapPort = {
		retint() {
			retintCount += 1;
			return {
				sprites: {} as VehicleSpriteReceipt,
				pin: {} as ImageData,
			};
		},
		createLayerFeed() {
			return {
				feed(_map, ctx) {
					feedCount += 1;
					ctx.vehicles.motion?.set(
						{ type: 'FeatureCollection', features: [] },
						{ tickKey: ctx.vehicles.tickKey, stale: false, animate: false },
					);
				},
			};
		},
		createMotionController(publish) {
			motionCount += 1;
			return {
				set(features) {
					publish(features);
				},
				destroy() {
					motionDestroyed += 1;
				},
			} as VehicleMotionController;
		},
		createOverlay(_map, _sprites, _pin, onPaint, onInvalidate) {
			const receipt = {
				generation: 1,
				drawSequence: 0,
				projectedCount: 0,
				paintedBodyCount: 0,
				transform: '',
				drawable: false,
				destroyed: false,
			};
			return {
				receipt,
				draw(features: Parameters<VehicleOverlay['draw']>[0]) {
					receipt.drawSequence += 1;
					receipt.drawable = true;
					receipt.projectedCount = features.features.length;
					onPaint?.(receipt);
				},
				redraw() {
					overlayRedraws += 1;
				},
				setScene() {
					return false;
				},
				setSprites() {
					overlaySprites += 1;
				},
				pick() {
					return overlayPickId;
				},
				hold() {
					overlayHeld = true;
					onInvalidate?.();
				},
				resume() {
					overlayHeld = false;
				},
				destroy() {},
			} as unknown as VehicleOverlay;
		},
		installInteractions(_map, nextHandlers) {
			handlers = nextHandlers;
			activeInteractions += 1;
			let active = true;
			return [
				() => {
					if (!active) return;
					active = false;
					activeInteractions -= 1;
				},
			];
		},
		observePalette(onRepaint) {
			paletteTrigger = onRepaint;
			return () => {
				paletteTrigger = null;
			};
		},
		pickRendered: () => null,
		setStopEmphasis() {},
		removeStopEmphasis() {},
		focusCoordinate: () => true,
		fitRouteBounds: () => true,
		resetNorth() {},
		setRecordPerspective() {},
		measureFocusInset: () => ({
			containerWidth: 1000,
			containerHeight: 800,
			fitPadding: { top: 0, right: 0, bottom: 0, left: 0 },
		}),
		viewHintWithinRuntime: () => true,
	};

	return {
		port,
		get retintCount() {
			return retintCount;
		},
		get feedCount() {
			return feedCount;
		},
		get motionCount() {
			return motionCount;
		},
		get motionDestroyed() {
			return motionDestroyed;
		},
		get overlayHeld() {
			return overlayHeld;
		},
		get overlayRedraws() {
			return overlayRedraws;
		},
		get overlaySprites() {
			return overlaySprites;
		},
		get activeInteractions() {
			return activeInteractions;
		},
		get handlers() {
			return handlers;
		},
		triggerPalette() {
			paletteTrigger?.();
		},
		setPickVehicle(id: string | null) {
			overlayPickId = id;
		},
	};
}

function fakeMap(): MapLibreMap {
	const canvas = document.createElement('canvas');
	return {
		getCanvas: () => canvas,
		isStyleLoaded: () => false,
	} as unknown as MapLibreMap;
}

afterEach(() => {
	for (const dispose of cleanups.splice(0)) dispose();
});

describe('createMapRuntime reactive bridge', () => {
	it('syncs reactive map and processedMotion state through the injected map port and disposes on owner cleanup', async () => {
		const adapter = createTestPort();
		const selection = createMapSelectionController();
		const feed: MapRuntimeFeed = {
			routes: { items: [], selected: null },
			vehicles: {
				items: [],
				filter: emptyFilterState(),
				alertIds: new Set<string>(),
				selectedId: null,
				tickKey: 'generation-a',
				stale: false,
				motionKey: false,
				draw: () => {},
			},
			stops: {
				items: [],
				filter: emptyFilterState(),
				alertIds: new Set<string>(),
				selectedId: null,
			},
			nearTarget: { target: null },
		};
		let runtime!: ReturnType<typeof createMapRuntime>;
		const dispose = $effect.root(() => {
			runtime = createMapRuntime({
				selection,
				readFeed: () => feed,
				onpick: () => {},
				mapPort: adapter.port,
			});
		});
		cleanups.push(dispose);
		await tick();

		const map = fakeMap();
		runtime.ready(map);
		expect(runtime.map).toBe(map);
		expect(runtime.processedMotion).toEqual({ tickKey: 'generation-a', vehicleCount: 0 });
		expect(adapter.motionCount).toBe(1);
		expect(adapter.activeInteractions).toBe(1);

		adapter.triggerPalette();
		expect(adapter.retintCount).toBe(2);
		expect(adapter.overlaySprites).toBe(1);
		expect(adapter.overlayRedraws).toBe(1);

		adapter.setPickVehicle('v-1');
		adapter.handlers?.mousemove({
			point: { x: 100, y: 120 },
			originalEvent: {},
		} as unknown as MapMouseEvent);
		expect(selection.hovered).toEqual({ kind: 'vehicle', id: 'v-1' });

		dispose();
		await tick();
		expect(runtime.map).toBeNull();
		expect(adapter.motionDestroyed).toBe(1);
		expect(adapter.activeInteractions).toBe(0);
	});
});
