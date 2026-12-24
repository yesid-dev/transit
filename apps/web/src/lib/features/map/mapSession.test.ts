import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
import type {
	NearTarget,
	VehicleMotionController,
	VehicleOverlay,
	VehicleSpriteReceipt,
} from '#lib/components/map/index.ts';
import { emptyFilterState } from '#lib/filters/index.ts';
import type { IsoUtc, RouteFile, Vehicle } from '#lib/schemas/index.ts';
import type { MapFocus } from '#lib/search/mapFocus.ts';
import { createMapLayerFeedController } from './mapLayerModules';
import {
	createMapSession,
	releaseSessionOwners,
	type MapSessionFeed,
	type MapSessionInteractionHandlers,
	type MapSessionMapPort,
	type MapSessionSelectionPort,
} from './mapSession';
import type { MapSelection } from './mapSelectionSession.svelte';

const UTC = '2026-06-20T12:00:00Z' as IsoUtc;

interface FakeMapSurface {
	readonly id: string;
	map: MapLibreMap;
	readonly canvas: HTMLCanvasElement;
	styleLoaded: boolean;
	center: { lng: number; lat: number };
	zoom: number;
	bearing: number;
	pitch: number;
	roll: number;
	padding: { top: number; right: number; bottom: number; left: number };
	jumpHistory: Array<Record<string, unknown>>;
	fitBoundsHistory: Array<unknown>;
	maxBoundsHistory: Array<unknown>;
	minZoomHistory: Array<number>;
	handlers: MapSessionInteractionHandlers | null;
	activeInteractionKeys: Set<string>;
}

function createFakeMapSurface(id: string): FakeMapSurface {
	const canvas = {
		clientWidth: 1200,
		clientHeight: 800,
		style: { cursor: '' },
	} as unknown as HTMLCanvasElement;
	const surface: FakeMapSurface = {
		id,
		canvas,
		styleLoaded: false,
		center: { lng: -73.57, lat: 45.51 },
		zoom: 11,
		bearing: 0,
		pitch: 0,
		roll: 0,
		padding: { top: 0, right: 0, bottom: 0, left: 0 },
		jumpHistory: [],
		fitBoundsHistory: [],
		maxBoundsHistory: [],
		minZoomHistory: [],
		handlers: null,
		activeInteractionKeys: new Set(),
		map: null as unknown as MapLibreMap,
	};
	surface.map = {
		getCanvas: () => surface.canvas,
		getContainer: () => surface.canvas,
		isStyleLoaded: () => surface.styleLoaded,
		getCenter: () => surface.center,
		getZoom: () => surface.zoom,
		getBearing: () => surface.bearing,
		getPitch: () => surface.pitch,
		getRoll: () => surface.roll,
		getPadding: () => surface.padding,
		jumpTo: (options: Record<string, unknown>) => {
			surface.jumpHistory.push(options);
			if (Array.isArray(options.center)) {
				surface.center = { lng: options.center[0] as number, lat: options.center[1] as number };
			}
			if (typeof options.zoom === 'number') surface.zoom = options.zoom;
			if (typeof options.bearing === 'number') surface.bearing = options.bearing;
			if (typeof options.pitch === 'number') surface.pitch = options.pitch;
		},
		fitBounds: (bounds: unknown) => {
			surface.fitBoundsHistory.push(bounds);
		},
		setMaxBounds: (bounds: unknown) => {
			surface.maxBoundsHistory.push(bounds);
		},
		setMinZoom: (zoom: number) => {
			surface.minZoomHistory.push(zoom);
		},
		easeTo: () => {},
		flyTo: () => {},
	} as unknown as MapLibreMap;
	return surface;
}

interface FakeSessionPortState {
	readonly timeline: string[];
	readonly stopEmphasis: Map<string, Set<'hovered' | 'selected'>>;
	readonly motionControllers: Array<{
		id: number;
		destroyed: boolean;
		lastFeatures: unknown;
		destroyFaultsRemaining: number;
		destroyError: Error | null;
	}>;
	readonly overlays: Array<{
		id: number;
		held: boolean;
		destroyed: boolean;
		spriteVersion: number;
		redraws: number;
		scene: {
			stale: boolean;
			target: unknown;
			hovered: string | null;
			selected: string | null;
		} | null;
		destroyError: Error | null;
		pickVehicleId: string | null;
	}>;
	readonly focusedCoords: Array<{
		coord: [number, number];
		minZoom: number;
		animate?: boolean;
		insets?: unknown;
	}>;
	readonly fittedRouteIds: string[];
	readonly perspectives: Array<{ raised: boolean; reducedMotion: boolean }>;
	northResets: number;
	paletteActive: boolean;
	paletteTrigger: (() => void) | null;
	retintCount: number;
	retintError: Error | null;
	renderedPick: MapSelection | null;
	viewHintInBounds: boolean;
	interactionFaults: Map<string, { error: Error; remaining: number }>;
	emphasisFaults: { error: Error; remaining: number } | null;
	registrationFault: { key: string; error: Error; rollbackError?: Error } | null;
	fedRoutes: number;
	fedStops: number;
	fedVehicles: number;
}

function createFakeMapSessionPort() {
	const state: FakeSessionPortState = {
		timeline: [],
		stopEmphasis: new Map(),
		motionControllers: [],
		overlays: [],
		focusedCoords: [],
		fittedRouteIds: [],
		perspectives: [],
		northResets: 0,
		paletteActive: false,
		paletteTrigger: null,
		retintCount: 0,
		retintError: null,
		renderedPick: null,
		viewHintInBounds: true,
		interactionFaults: new Map(),
		emphasisFaults: null,
		registrationFault: null,
		fedRoutes: 0,
		fedStops: 0,
		fedVehicles: 0,
	};

	const surfaces = new WeakMap<MapLibreMap, FakeMapSurface>();
	const registerSurface = (surface: FakeMapSurface) => {
		surfaces.set(surface.map, surface);
		return surface;
	};

	const port: MapSessionMapPort = {
		retint() {
			if (state.retintError) {
				const err = state.retintError;
				state.retintError = null;
				throw err;
			}
			state.retintCount += 1;
			state.timeline.push('retint');
			return {
				sprites: { version: state.retintCount } as unknown as VehicleSpriteReceipt,
				pin: { width: 44, height: 60 } as ImageData,
			};
		},
		createLayerFeed() {
			const realFeed = createMapLayerFeedController();
			// Track module-level invalidation behavior using our own state counters by delegating to
			// lightweight feed hooks on the context.
			let previousMap: MapLibreMap | null = null;
			let previousRevision = -1;
			let previousRouteKey = '';
			let previousStopKey = '';
			let previousVehicleKey = '';
			void realFeed;
			return {
				feed(map, ctx, revision) {
					const force = map !== previousMap || revision !== previousRevision;
					const routeKey = JSON.stringify([ctx.routes.items.map((r) => r.id), ctx.routes.selected]);
					if (force || routeKey !== previousRouteKey) {
						state.fedRoutes += 1;
						state.timeline.push('feed:routes');
						previousRouteKey = routeKey;
					}
					const stopKey = JSON.stringify([
						ctx.stops.items.map((s) => s.id),
						[...(ctx.stops.filter?.stops ?? [])].sort(),
						ctx.stops.upcomingStops ? [...ctx.stops.upcomingStops].sort() : [],
					]);
					if (force || stopKey !== previousStopKey) {
						state.fedStops += 1;
						state.timeline.push('feed:stops');
						previousStopKey = stopKey;
					}
					const vehicleKey = JSON.stringify([
						ctx.vehicles.tickKey,
						ctx.vehicles.items.map((v) => v.id),
						ctx.vehicles.selectedId,
						ctx.vehicles.stale,
						ctx.vehicles.motionKey,
						ctx.vehicles.filter.status ?? [],
						[...ctx.vehicles.filter.routes].sort(),
					]);
					if (force || vehicleKey !== previousVehicleKey) {
						state.fedVehicles += 1;
						state.timeline.push('feed:vehicles');
						if (ctx.vehicles.motion) {
							ctx.vehicles.draw(
								ctx.vehicles.motion,
								ctx.vehicles.filter,
								ctx.vehicles.alertIds,
								ctx.vehicles.selectedId,
							);
						}
						previousVehicleKey = vehicleKey;
					}
					previousMap = map;
					previousRevision = revision;
				},
			};
		},
		createMotionController(publish) {
			const entry = {
				id: state.motionControllers.length + 1,
				destroyed: false,
				lastFeatures: null as unknown,
				destroyFaultsRemaining: 0,
				destroyError: null as Error | null,
			};
			state.motionControllers.push(entry);
			state.timeline.push(`motion:create:${entry.id}`);
			return {
				set(features) {
					entry.lastFeatures = features;
					publish(features);
				},
				destroy() {
					if (entry.destroyError && entry.destroyFaultsRemaining > 0) {
						entry.destroyFaultsRemaining -= 1;
						throw entry.destroyError;
					}
					entry.destroyed = true;
					state.timeline.push(`motion:destroy:${entry.id}`);
				},
			} as VehicleMotionController;
		},
		createOverlay(_map, _sprites, _pin, onPaint, onInvalidate) {
			const entry = {
				id: state.overlays.length + 1,
				held: false,
				destroyed: false,
				spriteVersion: state.retintCount,
				redraws: 0,
				scene: null as FakeSessionPortState['overlays'][number]['scene'],
				destroyError: null as Error | null,
				pickVehicleId: null as string | null,
			};
			state.overlays.push(entry);
			const receipt = {
				generation: entry.id,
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
					entry.redraws += 1;
					receipt.drawSequence += 1;
				},
				setScene(
					stale: boolean,
					target: NearTarget | null,
					hovered: string | null,
					selected: string | null,
				) {
					const next = { stale, target, hovered, selected };
					const changed = JSON.stringify(entry.scene) !== JSON.stringify(next);
					entry.scene = next;
					return changed;
				},
				setSprites() {
					entry.spriteVersion = state.retintCount;
				},
				pick() {
					return entry.pickVehicleId;
				},
				hold() {
					entry.held = true;
					onInvalidate?.();
				},
				resume() {
					entry.held = false;
				},
				destroy() {
					if (entry.destroyError) {
						const err = entry.destroyError;
						entry.destroyError = null;
						throw err;
					}
					entry.destroyed = true;
					state.timeline.push(`overlay:destroy:${entry.id}`);
				},
			} as unknown as VehicleOverlay;
		},
		installInteractions(map, handlers) {
			const surface = surfaces.get(map)!;
			surface.handlers = handlers;
			const keys = [
				'map:click',
				'map:mousemove',
				'canvas:mouseleave',
				'canvas:pointerdown',
				'canvas:pointermove',
				'map:movestart',
				'map:webglcontextrestored',
				'map:style.load',
			];
			const disposers: Array<() => void> = [];
			const makeDisposer = (key: string) => {
				let active = true;
				return () => {
					if (!active) return;
					const fault = state.interactionFaults.get(key);
					if (fault && fault.remaining > 0) {
						fault.remaining -= 1;
						throw fault.error;
					}
					surface.activeInteractionKeys.delete(key);
					active = false;
				};
			};
			try {
				for (const key of keys) {
					surface.activeInteractionKeys.add(key);
					const dispose = makeDisposer(key);
					disposers.push(dispose);
					if (state.registrationFault?.key === key) {
						const { error, rollbackError } = state.registrationFault;
						state.registrationFault = null;
						if (rollbackError) {
							state.interactionFaults.set(key, { error: rollbackError, remaining: 1 });
						}
						throw error;
					}
				}
			} catch (registrationError) {
				const rollbackErrors: unknown[] = [];
				for (const rollback of [...disposers].reverse()) {
					try {
						rollback();
					} catch (err) {
						rollbackErrors.push(err);
					}
				}
				if (rollbackErrors.length > 0) {
					throw Object.assign(
						new AggregateError(
							[registrationError, ...rollbackErrors],
							'Map interaction registration and rollback failed',
						),
						{ disposers },
					);
				}
				throw registrationError;
			}
			return disposers;
		},
		observePalette(onRepaint) {
			state.paletteActive = true;
			state.paletteTrigger = onRepaint;
			return () => {
				state.paletteActive = false;
				state.paletteTrigger = null;
			};
		},
		pickRendered() {
			return state.renderedPick;
		},
		setStopEmphasis(_map, stopId, property) {
			const set = state.stopEmphasis.get(stopId) ?? new Set();
			set.add(property);
			state.stopEmphasis.set(stopId, set);
			state.timeline.push(`emphasis:set:${stopId}:${property}`);
		},
		removeStopEmphasis(_map, stopId, property) {
			if (state.emphasisFaults && state.emphasisFaults.remaining > 0) {
				state.emphasisFaults.remaining -= 1;
				throw state.emphasisFaults.error;
			}
			const set = state.stopEmphasis.get(stopId);
			set?.delete(property);
			if (set && set.size === 0) state.stopEmphasis.delete(stopId);
			state.timeline.push(`emphasis:remove:${stopId}:${property}`);
		},
		focusCoordinate(_map, coord, minZoom, focusOptions) {
			state.focusedCoords.push({
				coord,
				minZoom,
				...(focusOptions?.animate !== undefined ? { animate: focusOptions.animate } : {}),
				...(focusOptions?.insets !== undefined ? { insets: focusOptions.insets } : {}),
			});
			return true;
		},
		fitRouteBounds(_map, route) {
			state.fittedRouteIds.push(route.id);
			return true;
		},
		resetNorth() {
			state.northResets += 1;
		},
		setRecordPerspective(_map, raised, reducedMotion) {
			state.perspectives.push({ raised, reducedMotion });
		},
		measureFocusInset() {
			return {
				containerWidth: 1200,
				containerHeight: 800,
				fitPadding: { top: 64, right: 320, bottom: 64, left: 64 },
			};
		},
		viewHintWithinRuntime() {
			return state.viewHintInBounds;
		},
	};

	return { port, state, registerSurface };
}

function createSelectionPort(): MapSessionSelectionPort & {
	selected: MapSelection | null;
	hovered: MapSelection | null;
} {
	const store = {
		selected: null as MapSelection | null,
		hovered: null as MapSelection | null,
		setHovered(next: MapSelection | null): boolean {
			const same = store.hovered?.kind === next?.kind && store.hovered?.id === next?.id;
			store.hovered = next;
			return !same;
		},
	};
	return store;
}

function sampleFeed(overrides: Partial<MapSessionFeed> = {}): MapSessionFeed {
	const baseVehicle: Vehicle = {
		id: 'bus-1',
		lat: 45.51,
		lon: -73.57,
		status: 'on_time',
		updated_utc: UTC,
		route: '24',
	};
	return {
		routes: { items: [], selected: null },
		vehicles: {
			items: [baseVehicle],
			filter: emptyFilterState(),
			alertIds: new Set<string>(),
			selectedId: null,
			tickKey: '2026-06-20T12:00:00Z',
			stale: false,
			motionKey: false,
			draw(controller) {
				controller.set(
					{
						type: 'FeatureCollection',
						features: [
							{
								type: 'Feature',
								geometry: { type: 'Point', coordinates: [-73.57, 45.51] },
								properties: {
									id: 'bus-1',
									body: 'on_time',
									bearing: 0,
									hasHeading: 0,
									route: '24',
									selected: 0,
									matched: 1,
									stale: 0,
								},
							},
						],
					},
					{ tickKey: '2026-06-20T12:00:00Z', stale: false, animate: false },
				);
			},
		},
		stops: {
			items: [],
			filter: emptyFilterState(),
			alertIds: new Set<string>(),
			selectedId: null,
		},
		nearTarget: { target: null },
		...overrides,
	};
}

const SAMPLE_FRAMING = {
	center: [-73.57, 45.51] as [number, number],
	bounds: [-74.1, 45.25, -73.2, 45.75] as [number, number, number, number],
	maxBounds: [-74.2, 45.15, -73.1, 45.85] as [number, number, number, number],
	zoom: 11,
	fitPadding: { top: 40, right: 40, bottom: 40, left: 40 },
};

describe('mapSession replay rules across ready, style load, theme repaint, and filters', () => {
	it('publishes the first projected frame synchronously during ready, preserves one motion controller across style loads, and replays stop emphasis once strictly after feeds', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const currentFeed = sampleFeed();
		const session = createMapSession({
			selection,
			readFeed: () => currentFeed,
			onpick: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));

		session.ready(surface.map);
		expect(session.processedMotion).toEqual({
			tickKey: '2026-06-20T12:00:00Z',
			vehicleCount: 1,
		});
		expect(state.motionControllers).toHaveLength(1);
		expect(state.timeline.indexOf('retint')).toBeLessThan(state.timeline.indexOf('feed:routes'));
		expect(state.timeline.indexOf('motion:create:1')).toBeLessThan(
			state.timeline.indexOf('feed:vehicles'),
		);

		// Hover a stop so emphasis state is active on the map.
		selection.setHovered({ kind: 'stop', id: 'stop-1' });
		session.syncEmphasis();
		expect([...(state.stopEmphasis.get('stop-1') ?? [])]).toEqual(['hovered']);

		// Same-map style load keeps the single motion controller, re-feeds all layers, and replays
		// emphasis strictly after routes, stops, and vehicles have been fed.
		state.timeline.length = 0;
		session.styleLoad(surface.map);
		expect(state.motionControllers).toHaveLength(1);
		expect(state.overlays[0]?.held).toBe(false);
		const replayIndex = state.timeline.indexOf('emphasis:set:stop-1:hovered');
		expect(replayIndex).toBeGreaterThan(-1);
		expect(state.timeline.indexOf('feed:routes')).toBeLessThan(replayIndex);
		expect(state.timeline.indexOf('feed:stops')).toBeLessThan(replayIndex);
		expect(state.timeline.indexOf('feed:vehicles')).toBeLessThan(replayIndex);
		expect(state.timeline.filter((entry) => entry === 'emphasis:set:stop-1:hovered')).toHaveLength(
			1,
		);
	});

	it('retints token surfaces on theme repaint and palette change without re-running bulk feeds or replaying emphasis', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));

		session.ready(surface.map);
		selection.setHovered({ kind: 'stop', id: 'stop-1' });
		session.syncEmphasis();
		const before = {
			retints: state.retintCount,
			routes: state.fedRoutes,
			stops: state.fedStops,
			vehicles: state.fedVehicles,
			redraws: state.overlays[0]!.redraws,
		};
		state.timeline.length = 0;

		session.repaint(surface.map);
		expect(state.retintCount).toBe(before.retints + 1);
		expect(state.overlays[0]!.spriteVersion).toBe(before.retints + 1);
		expect(state.overlays[0]!.redraws).toBe(before.redraws + 1);
		expect(state.fedRoutes).toBe(before.routes);
		expect(state.fedStops).toBe(before.stops);
		expect(state.fedVehicles).toBe(before.vehicles);
		expect(state.timeline.filter((e) => e.startsWith('emphasis:'))).toEqual([]);

		// Forced-colors palette trigger repaints while active and stops after release.
		state.paletteTrigger?.();
		expect(state.retintCount).toBe(before.retints + 2);
		session.release(surface.map);
		expect(state.paletteActive).toBe(false);
	});

	it('re-feeds only invalidated modules on filter changes and ignores stale callbacks from a replaced map', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		let currentFeed = sampleFeed();
		const session = createMapSession({
			selection,
			readFeed: () => currentFeed,
			onpick: () => {},
			mapPort: port,
		});
		const first = registerSurface(createFakeMapSurface('m1'));
		const second = registerSurface(createFakeMapSurface('m2'));

		session.ready(first.map);
		const beforeFilter = {
			routes: state.fedRoutes,
			stops: state.fedStops,
			vehicles: state.fedVehicles,
		};

		// Mutate only vehicle status filter: only vehicles module feeds.
		currentFeed = sampleFeed({
			vehicles: {
				...currentFeed.vehicles,
				filter: { ...emptyFilterState(), status: ['late'] },
			},
		});
		session.syncFeed();
		expect(state.fedRoutes).toBe(beforeFilter.routes);
		expect(state.fedStops).toBe(beforeFilter.stops);
		expect(state.fedVehicles).toBe(beforeFilter.vehicles + 1);

		// Replace first map with second; stale callbacks for first must not affect second.
		session.ready(second.map);
		expect(session.map).toBe(second.map);
		expect(state.motionControllers[0]!.destroyed).toBe(true);
		expect(first.activeInteractionKeys.size).toBe(0);
		expect(second.activeInteractionKeys.size).toBeGreaterThan(0);

		const beforeStale = { retints: state.retintCount, routes: state.fedRoutes };
		session.styleLoad(first.map);
		session.repaint(first.map);
		session.release(first.map);
		expect(session.map).toBe(second.map);
		expect(state.retintCount).toBe(beforeStale.retints);
		expect(state.fedRoutes).toBe(beforeStale.routes);
		expect(state.motionControllers[1]!.destroyed).toBe(false);
	});

	it('restores after internal WebGL context loss and reports reinstall failures to the stage', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const errors: unknown[] = [];
		let setupFailureReported = false;
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			reportError: (_message, err) => errors.push(err),
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));

		session.ready(surface.map, () => {
			setupFailureReported = true;
		});
		const retintsAfterReady = state.retintCount;

		// Wait for style.load when style is not yet loaded.
		surface.handlers!.webglcontextrestored!();
		expect(state.retintCount).toBe(retintsAfterReady);
		surface.handlers!.styleload!();
		expect(state.retintCount).toBe(retintsAfterReady + 1);
		expect(state.overlays[0]!.held).toBe(false);

		// Immediate restore when style is already loaded; if retint throws, hold overlay & report.
		surface.styleLoaded = true;
		const retintError = new Error('sprite retint failed');
		state.retintError = retintError;
		surface.handlers!.webglcontextrestored!();
		expect(state.overlays[0]!.held).toBe(true);
		expect(setupFailureReported).toBe(true);
		expect(errors).toEqual([retintError]);
	});

	it('suppresses WebKit-style emulated mousemove after touch pointerdown until mouse pointermove', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const hoverPoints: Array<{ x: number; y: number } | null> = [];
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			onhoverpoint: (point) => hoverPoints.push(point),
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));
		session.ready(surface.map);
		state.overlays[0]!.pickVehicleId = 'v-1';

		surface.handlers!.pointerdown!({ pointerType: 'touch' } as PointerEvent);
		surface.handlers!.mousemove!({
			point: { x: 120, y: 180 },
			originalEvent: {},
		} as unknown as MapMouseEvent);
		expect(selection.hovered).toBeNull();
		expect(hoverPoints.at(-1)).toBeNull();

		surface.handlers!.pointermove!({ pointerType: 'mouse' } as PointerEvent);
		surface.handlers!.mousemove!({
			point: { x: 120, y: 180 },
			originalEvent: {},
		} as unknown as MapMouseEvent);
		expect(selection.hovered).toEqual({ kind: 'vehicle', id: 'v-1' });
		expect(hoverPoints.at(-1)).toEqual({ x: 120, y: 180 });
	});
});

describe('mapSession owner release order and fault aggregation', () => {
	it('aggregates simultaneous motion, interaction, emphasis, and foreground faults while reaching physical zero on every owner', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));
		session.ready(surface.map);
		selection.setHovered({ kind: 'stop', id: 'stop-1' });
		session.syncEmphasis();

		const motionError = new Error('motion cleanup failed');
		const clickError = new Error('click cleanup failed');
		const emphasisError = new Error('emphasis cleanup failed');
		const overlayError = new Error('overlay cleanup failed');
		state.motionControllers[0]!.destroyError = motionError;
		state.motionControllers[0]!.destroyFaultsRemaining = 1;
		state.interactionFaults.set('map:click', { error: clickError, remaining: 1 });
		state.emphasisFaults = { error: emphasisError, remaining: 1 };
		state.overlays[0]!.destroyError = overlayError;

		let thrown: unknown;
		try {
			session.release(surface.map);
		} catch (err) {
			thrown = err;
		}
		expect(thrown).toBeInstanceOf(AggregateError);
		expect((thrown as AggregateError).errors).toEqual([
			motionError,
			clickError,
			emphasisError,
			overlayError,
		]);
		// Retry pass inside releaseMapOwnerReceipts drove motion, click, and emphasis to physical zero,
		// while foreground remained reachable on map until a retry release succeeds.
		expect(state.motionControllers[0]!.destroyed).toBe(true);
		expect(surface.activeInteractionKeys.size).toBe(0);
		expect(state.stopEmphasis.size).toBe(0);
		expect(session.map).toBe(surface.map);

		session.release(surface.map);
		expect(state.overlays[0]!.destroyed).toBe(true);
		expect(session.map).toBeNull();
	});

	it('retains failed interaction registration rollbacks until disposeRuntime drives them to zero', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			reportError: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));
		state.registrationFault = {
			key: 'map:mousemove',
			error: new Error('mousemove registration failed'),
			rollbackError: new Error('mousemove rollback failed'),
		};

		expect(() => session.ready(surface.map)).toThrow(AggregateError);
		expect(surface.activeInteractionKeys.has('map:click')).toBe(false);
		expect(surface.activeInteractionKeys.has('map:mousemove')).toBe(true);

		session.disposeRuntime();
		expect(surface.activeInteractionKeys.size).toBe(0);
		expect(state.motionControllers[0]!.destroyed).toBe(true);
		expect(session.map).toBeNull();
	});

	it('keeps a failing predecessor map reachable and defers replacement until its motion owner releases', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const first = registerSurface(createFakeMapSurface('m1'));
		const second = registerSurface(createFakeMapSurface('m2'));

		session.ready(first.map);
		state.motionControllers[0]!.destroyError = new Error('motion locked');
		state.motionControllers[0]!.destroyFaultsRemaining = 2;

		expect(() => session.ready(second.map)).toThrow(AggregateError);
		expect(session.map).toBe(first.map);
		expect(second.activeInteractionKeys.size).toBe(0);
		expect(state.motionControllers).toHaveLength(1);

		session.ready(second.map);
		expect(session.map).toBe(second.map);
		expect(state.motionControllers[0]!.destroyed).toBe(true);
		expect(state.motionControllers).toHaveLength(2);
		expect(second.activeInteractionKeys.size).toBeGreaterThan(0);
	});

	it('isolates throwing sibling owners in releaseSessionOwners without skipping remaining disposers', () => {
		const released: string[] = [];
		const reported: unknown[] = [];
		const boom = new Error('live stop failed');
		let firstAttempt = true;

		releaseSessionOwners(
			[
				() => {
					if (firstAttempt) {
						firstAttempt = false;
						throw boom;
					}
					released.push('live');
				},
				() => released.push('nearMe'),
				() => released.push('url'),
			],
			(err) => reported.push(err),
		);

		expect(released).toEqual(['live', 'nearMe', 'url']);
		expect(reported).toEqual([boom]);
	});
});

describe('mapSession focus intent precedence, recovery, and camera rules', () => {
	it('lets explicit URL focus or near-me origin outrank a copied view hint on initial ready', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));

		session.ingestViewHintOnce({
			center: [-73.6, 45.52],
			zoom: 14,
			bearing: 15,
			pitch: 20,
		});
		let refocused = false;
		session.completeReady(surface.map, {
			framing: SAMPLE_FRAMING,
			hasPendingUrlFocus: true,
			nearMeOrigin: null,
			consumeSupersededUrlFocus: () => {},
			refocusNearMe: () => {
				refocused = true;
			},
			resolveTargets: () => ({ stops: [], vehicles: [], routes: [] }),
		});

		// View hint must NOT have overridden the camera when URL focus is pending.
		expect(surface.jumpHistory).toEqual([]);
		expect(refocused).toBe(true);
		expect(session.referenceReady).toBe(true);
		expect(session.hasFirstIdle).toBe(false);

		// On a clean session without focus or nearMe origin, the view hint restores the camera.
		const clean = createMapSession({
			selection: createSelectionPort(),
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const cleanSurface = registerSurface(createFakeMapSurface('m2'));
		clean.ingestViewHintOnce({
			center: [-73.6, 45.52],
			zoom: 14,
			bearing: 15,
			pitch: 20,
		});
		clean.completeReady(cleanSurface.map, {
			framing: SAMPLE_FRAMING,
			hasPendingUrlFocus: false,
			nearMeOrigin: null,
			consumeSupersededUrlFocus: () => {},
			refocusNearMe: () => {},
			resolveTargets: () => ({ stops: [], vehicles: [], routes: [] }),
		});
		expect(cleanSurface.jumpHistory.at(-1)).toMatchObject({
			center: [-73.6, 45.52],
			zoom: 14,
			bearing: 15,
			pitch: 20,
		});
		expect(state.focusedCoords).toEqual([]);
	});

	it('lets a newer explicit point intent during recovery supersede an older URL focus and strip it', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const first = registerSurface(createFakeMapSurface('m1'));
		const second = registerSurface(createFakeMapSurface('m2'));
		session.completeReady(first.map, {
			framing: SAMPLE_FRAMING,
			hasPendingUrlFocus: false,
			nearMeOrigin: null,
			consumeSupersededUrlFocus: () => {},
			refocusNearMe: () => {},
			resolveTargets: () => ({ stops: [], vehicles: [], routes: [] }),
		});

		session.beginRecovery(false);
		expect(session.recovering).toBe(true);

		// URL focus arrives while recovering.
		const urlFocus: MapFocus = { kind: 'stop', id: 'stop-1' };
		session.syncUrlFocusDuringRecovery(null, urlFocus);
		expect(session.pendingCameraIntent).toEqual({ kind: 'url' });

		// Explicit device-origin point intent supersedes URL focus while recovering.
		session.focusPoint([-73.594764, 45.525686], 14);
		expect(session.pendingCameraIntent).toEqual({
			kind: 'point',
			coord: [-73.594764, 45.525686],
			minZoom: 14,
		});
		expect(state.focusedCoords).toEqual([]);

		// On recovery completion, explicit point replays and superseded URL focus is stripped.
		let strippedUrlFocus = false;
		session.completeReady(second.map, {
			framing: SAMPLE_FRAMING,
			hasPendingUrlFocus: true,
			nearMeOrigin: null,
			consumeSupersededUrlFocus: () => {
				strippedUrlFocus = true;
			},
			refocusNearMe: () => {},
			resolveTargets: () => ({ stops: [], vehicles: [], routes: [] }),
		});
		expect(session.recovering).toBe(false);
		expect(strippedUrlFocus).toBe(true);
		expect(state.focusedCoords).toEqual([{ coord: [-73.594764, 45.525686], minZoom: 14 }]);
	});

	it('waits for readiness before consuming a one-shot URL focus and reports the focused stop', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const session = createMapSession({
			selection: createSelectionPort(),
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));
		session.ready(surface.map);

		let pending: MapFocus | null = { kind: 'stop', id: 'stop-1' };
		let ready = false;
		let focusedStopId: string | null = null;
		const order: string[] = [];
		const baseFocus = port.focusCoordinate;
		port.focusCoordinate = (map, coord, minZoom, focusOptions) => {
			order.push('focusCoordinate');
			return baseFocus(map, coord, minZoom, focusOptions);
		};
		const consumeOnce = (handle: (focus: MapFocus) => void) => {
			if (!pending) return false;
			const focus = pending;
			pending = null;
			handle(focus);
			return true;
		};
		const targets = () => ({
			stops: [{ id: 'stop-1', name: 'Sherbrooke', lat: 45.51, lon: -73.57, routes: [] }],
			vehicles: [],
			routes: [],
		});

		expect(
			session.consumeUrlFocusIfReady({
				pending,
				isFocusReady: () => ready,
				consumeOnce,
				resolveTargets: targets,
				animate: false,
				insets: 0,
				onFocusedStop: (id) => {
					order.push('onFocusedStop');
					focusedStopId = id;
				},
			}),
		).toBe(false);
		expect(state.focusedCoords).toEqual([]);

		ready = true;
		expect(
			session.consumeUrlFocusIfReady({
				pending,
				isFocusReady: () => ready,
				consumeOnce,
				resolveTargets: targets,
				animate: false,
				insets: 0,
				onFocusedStop: (id) => {
					order.push('onFocusedStop');
					focusedStopId = id;
				},
			}),
		).toBe(true);
		expect(pending).toBeNull();
		expect(state.focusedCoords).toEqual([
			{ coord: [-73.57, 45.51], minZoom: 16, animate: false, insets: 0 },
		]);
		expect(focusedStopId).toBe('stop-1');
		expect(order).toEqual(['onFocusedStop', 'focusCoordinate']);

		// Focus claims camera ownership synchronously so a subsequent padding change cannot refit.
		const fitBoundsSpy = vi.spyOn(surface.map, 'fitBounds');
		session.camera.update(surface.map, {
			bounds: [-74.1, 45.3, -73.3, 45.8],
			size: { width: 390, height: 844 },
			fitPadding: { top: 48, right: 16, bottom: 438, left: 16 },
		});
		expect(fitBoundsSpy).not.toHaveBeenCalled();
	});

	it('follows a live vehicle smoothly after first idle, fits a chosen line once, and resets north/3D perspective cleanly', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const session = createMapSession({
			selection: createSelectionPort(),
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const surface = registerSurface(createFakeMapSurface('m1'));
		session.ready(surface.map);

		const v1: Vehicle = {
			id: 'bus-1',
			lat: 45.51,
			lon: -73.57,
			status: 'on_time',
			updated_utc: UTC,
		};
		// Before first idle, following does not move the camera.
		session.syncFollowedVehicle(v1);
		expect(state.focusedCoords).toEqual([]);

		// Picking records the initial position so follow does not pan on pick, then moves jump smoothly.
		session.markIdle();
		session.markPickedVehicle('bus-1', v1);
		session.syncFollowedVehicle(v1);
		expect(state.focusedCoords).toEqual([]);
		expect(surface.jumpHistory).toEqual([]);

		session.syncFollowedVehicle({ ...v1, lat: 45.52, lon: -73.58 });
		expect(surface.jumpHistory).toEqual([{ center: [-73.58, 45.52] }]);

		// Chosen line fits route bounds once per (map, id).
		const route: RouteFile = {
			generated_utc: UTC,
			id: '24',
			directions: [
				{
					dir: 0,
					shape: {
						type: 'LineString',
						coordinates: [
							[-73.6, 45.5],
							[-73.58, 45.52],
						],
					},
				},
			],
		};
		session.syncFittedLine({ isRecordLayer: false, chosenLine: { kind: 'line', id: '24' }, route });
		session.syncFittedLine({ isRecordLayer: false, chosenLine: { kind: 'line', id: '24' }, route });
		expect(state.fittedRouteIds).toEqual(['24']);

		// 3D perspective toggles cleanly, derives state from settled pitch, preserves pitch across Live <-> Record, and clears on north reset.
		session.toggleThreeD(false);
		expect(session.threeD).toBe(true);
		session.handleOrientation({ bearing: 0, pitch: 50 }, 'Map aligned north');
		expect(session.threeD).toBe(true);
		// Switching Record <-> Live keeps pitched perspective intact (never forces pitch flat).
		session.syncRecordLayerChange(true);
		session.syncRecordLayerChange(false);
		expect(session.threeD).toBe(true);
		// Manual drag back flat turns the switch off automatically.
		session.handleOrientation({ bearing: 0, pitch: 0 }, 'Map aligned north');
		expect(session.threeD).toBe(false);
		// Manual drag-pitch above 0.5 deg turns the switch on automatically.
		session.handleOrientation({ bearing: 0, pitch: 25 }, 'Map aligned north');
		expect(session.threeD).toBe(true);
		// Clicking 3D off while pitched lowers perspective and holds false intent until pitch settles.
		session.toggleThreeD(true);
		expect(session.threeD).toBe(false);
		expect(state.perspectives).toEqual([
			{ raised: true, reducedMotion: false },
			{ raised: false, reducedMotion: true },
		]);

		// Reset north clears status until bearing and pitch return to zero.
		session.handleOrientation({ bearing: 10, pitch: 30 }, 'Map aligned north');
		expect(session.threeD).toBe(true);
		expect(session.turnNorth()).toBe(true);
		expect(session.threeD).toBe(false);
		expect(state.northResets).toBe(1);
		session.handleOrientation({ bearing: 10, pitch: 0 }, 'Map aligned north');
		expect(session.northStatus).toBe('');
		session.handleOrientation({ bearing: 0, pitch: 0 }, 'Map aligned north');
		expect(session.northStatus).toBe('Map aligned north');
		expect(session.threeD).toBe(false);
	});

	it('keeps stop emphasis independent of vehicle and route selections, preserves selected state on unhover, and clears across replacement or retry', () => {
		const { port, state, registerSurface } = createFakeMapSessionPort();
		const selection = createSelectionPort();
		const session = createMapSession({
			selection,
			readFeed: () => sampleFeed(),
			onpick: () => {},
			mapPort: port,
		});
		const first = registerSurface(createFakeMapSurface('m1'));
		const second = registerSurface(createFakeMapSurface('m2'));
		session.ready(first.map);

		// Vehicle and route selections never write stop feature state.
		selection.selected = { kind: 'vehicle', id: 'bus-1' };
		selection.setHovered({ kind: 'route', id: '24' });
		session.syncEmphasis();
		expect(state.stopEmphasis.size).toBe(0);

		// Selected stop keeps its selected state when hover clears on the same stop.
		selection.selected = { kind: 'stop', id: 'stop-1' };
		selection.setHovered({ kind: 'stop', id: 'stop-1' });
		session.syncEmphasis();
		expect([...(state.stopEmphasis.get('stop-1') ?? [])].sort()).toEqual(['hovered', 'selected']);

		selection.setHovered(null);
		session.syncEmphasis();
		expect([...(state.stopEmphasis.get('stop-1') ?? [])]).toEqual(['selected']);

		// Non-stop replacement and close clear stop feature state.
		selection.selected = { kind: 'vehicle', id: 'bus-1' };
		session.syncEmphasis();
		expect(state.stopEmphasis.size).toBe(0);

		// Map identity swap clears the predecessor map and replays active stop states on the new map.
		selection.selected = { kind: 'stop', id: 'stop-1' };
		selection.setHovered({ kind: 'stop', id: 'stop-2' });
		session.syncEmphasis();
		state.timeline.length = 0;
		session.ready(second.map);
		expect(state.timeline).toContain('emphasis:remove:stop-1:selected');
		expect(state.timeline).toContain('emphasis:remove:stop-2:hovered');
		expect([...(state.stopEmphasis.get('stop-1') ?? [])]).toEqual(['selected']);
		expect([...(state.stopEmphasis.get('stop-2') ?? [])]).toEqual(['hovered']);

		// Pre-mutation removeStopEmphasis fault keeps state retained until disposeRuntime retries to zero.
		state.emphasisFaults = { error: new Error('feature-state clear failed'), remaining: 4 };
		expect(() => session.release(second.map)).toThrow('Map runtime owner cleanup failed');
		expect(state.stopEmphasis.size).toBeGreaterThan(0);
		session.disposeRuntime();
		expect(state.stopEmphasis.size).toBe(0);
	});
});
