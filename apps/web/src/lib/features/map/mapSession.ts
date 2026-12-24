import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import {
	createVehicleMotionController,
	createVehicleOverlay,
	STOPS_SOURCE,
	type VehicleMotionController,
	type VehicleOverlay,
	type VehicleSpriteReceipt,
} from '#lib/components/map/index.ts';
import type { MapFitPadding } from '#lib/components/map/viewport.ts';
import type { LiveStore } from '#lib/live/store.svelte.ts';
import type * as StaticRepositories from '#lib/providers/repositories/static.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { BasemapFile, RouteFile, Vehicle } from '#lib/schemas/index.ts';
import type { LiveMapChoice } from '#lib/search/liveMapChoice.ts';
import type { MapFocus } from '#lib/search/mapFocus.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import {
	createMapCamera,
	fitRouteBounds,
	focusCoordinate,
	resetNorth,
	setRecordPerspective,
	type CameraInputs,
} from './mapCamera';
import { measureMapFocusInset, type MapFocusInset } from './mapFocusInset';
import {
	createMapLayerFeedController,
	installMapInteractions,
	PICKABLE_MAP_LAYERS,
	retintMapLayers,
	type MapLayerFeedContext,
	type MapLayerFeedController,
} from './mapLayerModules';
import type { NearMeOrigin } from './mapNearMeController.svelte';
import * as ownerCleanup from './mapOwnerCleanup';
import { pickMapSelection } from './mapPicking';
import type { MapSelection } from './mapSelectionSession.svelte';
import { vehicleFrame } from './mapVehicleFrame';
import { mapViewHintWithinRuntime, type MapViewHint } from './mapViewHint';
import { MAP_3D_PITCH_START } from './recordLayerIds';

export type MapSessionFeed = Omit<MapLayerFeedContext, 'vehicles'> & {
	readonly vehicles: Omit<MapLayerFeedContext['vehicles'], 'motion'>;
};

export interface MapSessionSelectionSnapshot {
	readonly selected: MapSelection | null;
	readonly hovered: MapSelection | null;
}

export interface MapSessionSelectionPort extends MapSessionSelectionSnapshot {
	setHovered(next: MapSelection | null): boolean;
}

export interface MapSessionInteractionHandlers {
	readonly click: (event: MapMouseEvent) => void;
	readonly mousemove: (event: MapMouseEvent) => void;
	readonly mouseleave: () => void;
	readonly pointerdown?: (event: PointerEvent) => void;
	readonly pointermove?: (event: PointerEvent) => void;
	readonly movestart?: () => void;
	readonly webglcontextrestored?: () => void;
	readonly styleload?: () => void;
}

export interface MapSessionFocusOptions {
	readonly animate?: boolean;
	readonly insets?: MapFitPadding;
}

export interface MapSessionMapPort {
	retint(map: MapLibreMap): { sprites: VehicleSpriteReceipt; pin: ImageData };
	createLayerFeed(): MapLayerFeedController;
	createMotionController(
		publish: Parameters<typeof createVehicleMotionController>[1],
	): VehicleMotionController;
	createOverlay(
		map: MapLibreMap,
		sprites: VehicleSpriteReceipt,
		pin: ImageData,
		onPaint: Parameters<typeof createVehicleOverlay>[3],
		onInvalidate: Parameters<typeof createVehicleOverlay>[4],
	): VehicleOverlay;
	installInteractions(
		map: MapLibreMap,
		handlers: MapSessionInteractionHandlers,
	): readonly (() => void)[];
	observePalette(onRepaint: () => void): () => void;
	pickRendered(map: MapLibreMap, point: MapMouseEvent['point']): MapSelection | null;
	setStopEmphasis(map: MapLibreMap, stopId: string, property: 'hovered' | 'selected'): void;
	removeStopEmphasis(map: MapLibreMap, stopId: string, property: 'hovered' | 'selected'): void;
	focusCoordinate(
		map: MapLibreMap | null,
		coord: [number, number],
		minZoom: number,
		options?: MapSessionFocusOptions,
	): boolean;
	fitRouteBounds(map: MapLibreMap | null, route: RouteFile): boolean;
	resetNorth(map: MapLibreMap | null): void;
	setRecordPerspective(map: MapLibreMap, raised: boolean, reducedMotion: boolean): void;
	measureFocusInset(
		map: MapLibreMap,
	): Pick<MapFocusInset, 'containerWidth' | 'containerHeight' | 'fitPadding'>;
	viewHintWithinRuntime(hint: MapViewHint, map: MapLibreMap): boolean;
}

export interface MapSessionLivePort {
	readonly live: Pick<
		LiveStore,
		| 'index'
		| 'vehicles'
		| 'alerts'
		| 'familyStates'
		| 'sourceDate'
		| 'start'
		| 'stop'
		| 'setTripScope'
		| 'subscribeFamilies'
	>;
	readonly clock: {
		readonly serverNow: number;
		serverNowContinuousMs(): number;
		subscribe(): () => void;
	};
	readonly repositories: Pick<
		typeof StaticRepositories,
		'getRoute' | 'getStopsIndexSlim' | 'getRoutesIndex'
	> & {
		getMapRoutes(ids: readonly string[]): Promise<(RouteFile | null)[]>;
		getMapRouteDirections(): Promise<ScheduleEdition['route_directions'] | undefined>;
		getBasemap(ctx: { signal: AbortSignal }): Promise<BasemapFile | null>;
	};
}

export function createMapLibreSessionPort(): MapSessionMapPort {
	return {
		retint: (map) => retintMapLayers(map),
		createLayerFeed: () => createMapLayerFeedController(),
		createMotionController: (publish) => createVehicleMotionController({}, publish),
		createOverlay: (map, sprites, pin, onPaint, onInvalidate) =>
			createVehicleOverlay(map, sprites, pin, onPaint, onInvalidate, { enable3d: true }),
		installInteractions: (map, handlers) => installMapInteractions(map, handlers),
		observePalette: (onRepaint) => {
			if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
				return () => {};
			}
			const forcedColors = window.matchMedia('(forced-colors: active)');
			const darkScheme = window.matchMedia('(prefers-color-scheme: dark)');
			const onForcedChange = () => onRepaint();
			const onSchemeChange = () => {
				if (forcedColors.matches) onRepaint();
			};
			forcedColors.addEventListener('change', onForcedChange);
			darkScheme.addEventListener('change', onSchemeChange);
			return () => {
				forcedColors.removeEventListener('change', onForcedChange);
				darkScheme.removeEventListener('change', onSchemeChange);
			};
		},
		pickRendered: (map, point) => {
			const pickable = PICKABLE_MAP_LAYERS.filter((layer) => map.getLayer(layer));
			return pickable.length > 0
				? pickMapSelection(map.queryRenderedFeatures(point, { layers: pickable }))
				: null;
		},
		setStopEmphasis: (map, stopId, property) => {
			map.setFeatureState({ source: STOPS_SOURCE, id: stopId }, { [property]: true });
		},
		removeStopEmphasis: (map, stopId, property) => {
			map.removeFeatureState({ source: STOPS_SOURCE, id: stopId }, property);
		},
		focusCoordinate: (map, coord, minZoom, options) =>
			focusCoordinate(map, coord, minZoom, options?.insets, options?.animate ?? true),
		fitRouteBounds: (map, route) => fitRouteBounds(map, route),
		resetNorth: (map) => resetNorth(map),
		setRecordPerspective: (map, raised, reducedMotion) =>
			setRecordPerspective(map, raised, reducedMotion),
		measureFocusInset: (map) => measureMapFocusInset(map),
		viewHintWithinRuntime: (hint, map) => mapViewHintWithinRuntime(hint, map),
	};
}

interface StopEmphasisTracker {
	readonly hoveredId: string | null;
	readonly selectedId: string | null;
	apply(map: MapLibreMap, selection: MapSessionSelectionSnapshot): void;
	clear(map?: MapLibreMap | null): void;
	replay(map: MapLibreMap): void;
}

function createStopEmphasisTracker(
	port: Pick<MapSessionMapPort, 'setStopEmphasis' | 'removeStopEmphasis'>,
): StopEmphasisTracker {
	let hoveredId: string | null = null;
	let selectedId: string | null = null;
	let activeMap: MapLibreMap | null = null;

	function clearMap(map: MapLibreMap): void {
		const errors: unknown[] = [];
		if (hoveredId !== null) {
			try {
				port.removeStopEmphasis(map, hoveredId, 'hovered');
				hoveredId = null;
			} catch (error) {
				errors.push(error);
			}
		}
		if (selectedId !== null) {
			try {
				port.removeStopEmphasis(map, selectedId, 'selected');
				selectedId = null;
			} catch (error) {
				errors.push(error);
			}
		}
		ownerCleanup.throwCleanupErrors(errors, 'Map emphasis cleanup failed');
	}

	function apply(map: MapLibreMap, selection: MapSessionSelectionSnapshot): void {
		const nextHovered = selection.hovered?.kind === 'stop' ? selection.hovered.id : null;
		const nextSelected = selection.selected?.kind === 'stop' ? selection.selected.id : null;
		const mapChanged = activeMap !== null && activeMap !== map;
		if (mapChanged && activeMap) clearMap(activeMap);

		if (!mapChanged && activeMap === map) {
			if (hoveredId !== null && hoveredId !== nextHovered) {
				port.removeStopEmphasis(map, hoveredId, 'hovered');
			}
			if (selectedId !== null && selectedId !== nextSelected) {
				port.removeStopEmphasis(map, selectedId, 'selected');
			}
		}

		const hoverChanged = mapChanged || hoveredId !== nextHovered;
		const selectedChanged = mapChanged || selectedId !== nextSelected;

		hoveredId = nextHovered;
		selectedId = nextSelected;
		activeMap = map;

		if (selectedChanged && selectedId !== null) {
			port.setStopEmphasis(map, selectedId, 'selected');
		}
		if (hoverChanged && hoveredId !== null) {
			port.setStopEmphasis(map, hoveredId, 'hovered');
		}
	}

	function clear(map: MapLibreMap | null = activeMap): void {
		if (!map) return;
		clearMap(map);
		if (map === activeMap && hoveredId === null && selectedId === null) {
			activeMap = null;
		}
	}

	function replay(map: MapLibreMap): void {
		if (activeMap && activeMap !== map) clearMap(activeMap);
		activeMap = map;
		if (selectedId !== null) port.setStopEmphasis(map, selectedId, 'selected');
		if (hoveredId !== null) port.setStopEmphasis(map, hoveredId, 'hovered');
	}

	return {
		get hoveredId() {
			return hoveredId;
		},
		get selectedId() {
			return selectedId;
		},
		apply,
		clear,
		replay,
	};
}

export interface MapSessionFocusTargets {
	readonly stops: readonly SlimStopEntry[];
	readonly vehicles: readonly Vehicle[];
	readonly routes: readonly RouteFile[];
}

export interface MapSessionFraming extends CameraInputs {
	readonly center: [number, number];
	readonly bounds: readonly number[];
	readonly maxBounds?: readonly number[];
	readonly zoom: number;
	readonly fitPadding: MapFitPadding;
}

export interface MapSessionReadyContext {
	readonly reportSetupFailure?: () => void;
	readonly framing: MapSessionFraming | null;
	readonly hasPendingUrlFocus: boolean;
	readonly nearMeOrigin: NearMeOrigin | null;
	readonly consumeSupersededUrlFocus: () => void;
	readonly refocusNearMe: () => void;
	readonly resolveTargets: () => MapSessionFocusTargets;
}

export interface MapSessionStateSnapshot {
	readonly map: MapLibreMap | null;
	readonly recovering: boolean;
	readonly hasFirstIdle: boolean;
	readonly referenceReady: boolean;
	readonly processedMotion: { readonly tickKey: string; readonly vehicleCount: number } | null;
	readonly layerRevision: number;
	readonly orientation: { readonly bearing: number; readonly pitch: number };
	readonly threeD: boolean;
	readonly northStatus: string;
	readonly vehicleBounds: [number, number, number, number] | null;
}

export interface MapSessionOptions {
	readonly selection: MapSessionSelectionPort;
	readonly readFeed: () => MapSessionFeed;
	readonly onpick: (selection: MapSelection) => void;
	readonly onclearpick?: () => void;
	readonly onhoverpoint?: (point: { x: number; y: number } | null) => void;
	readonly onStateChange?: (state: MapSessionStateSnapshot) => void;
	readonly reportError?: (message: string, error: unknown) => void;
	readonly mapPort?: MapSessionMapPort;
	readonly camera?: ReturnType<typeof createMapCamera<MapSelection>>;
}

export function releaseSessionOwners(
	owners: readonly (() => void)[],
	reportError: (error: unknown) => void = (error) =>
		ownerCleanup.reportCleanupFailure('MapHero cleanup failed', error),
): void {
	for (const dispose of owners) {
		ownerCleanup.releaseWithRetry(dispose, reportError);
	}
}

/**
 * Owns map runtime replay rules (ready, style load, theme repaint, filter/data feed, emphasis
 * replay), owner release order and fault aggregation, focus intent precedence (URL focus,
 * explicit pick, device origin, view hint), camera follow/line-fit state, and vehicle framing.
 */
export function createMapSession(options: MapSessionOptions) {
	const port = options.mapPort ?? createMapLibreSessionPort();
	const camera = options.camera ?? createMapCamera<MapSelection>();
	const reportError = options.reportError ?? ownerCleanup.reportCleanupFailure;
	const layers = port.createLayerFeed();
	const emphasis = createStopEmphasisTracker(port);

	let map: MapLibreMap | null = null;
	let vehicleMotion: VehicleMotionController | null = null;
	let foreground: VehicleOverlay | null = null;
	let processedMotion: { readonly tickKey: string; readonly vehicleCount: number } | null = null;
	let expectedMotion: { readonly tickKey: string; readonly vehicleCount: number } | null = null;
	let layerRevision = 0;
	let vehicleMotionMap: MapLibreMap | null = null;
	let interactionsMap: MapLibreMap | null = null;
	let interactionDisposers: readonly (() => void)[] = [];
	let restorationPending: MapLibreMap | null = null;
	let reportSetupFailure: (() => void) | null = null;
	let stopObservingPalette: (() => void) | undefined;

	let recovering = false;
	let hasFirstIdle = false;
	let referenceReady = false;
	let orientation = { bearing: 0, pitch: 0 };
	let threeDIntent: boolean | null = null;
	let northPending = false;
	let northStatus = '';
	let pendingViewHint: MapViewHint | null = null;
	let ingestedViewHint = false;
	let vehicleBounds: [number, number, number, number] | null = null;
	let vehicleFrameDecided = false;
	let appliedChoice: string | null = null;
	let followedPosition: { map: MapLibreMap; id: string; lat: number; lon: number } | null = null;
	let fittedLine: { map: MapLibreMap; id: string } | null = null;
	let previousRecordView: boolean | undefined;

	function isThreeD(): boolean {
		return threeDIntent ?? orientation.pitch > MAP_3D_PITCH_START;
	}

	function snapshot(): MapSessionStateSnapshot {
		return {
			map,
			recovering,
			hasFirstIdle,
			referenceReady,
			processedMotion,
			layerRevision,
			orientation,
			threeD: isThreeD(),
			northStatus,
			vehicleBounds,
		};
	}

	function notify(): void {
		options.onStateChange?.(snapshot());
	}

	function setProcessedMotion(
		next: { readonly tickKey: string; readonly vehicleCount: number } | null,
	): void {
		if (
			processedMotion?.tickKey === next?.tickKey &&
			processedMotion?.vehicleCount === next?.vehicleCount
		) {
			return;
		}
		processedMotion = next;
		notify();
	}

	function pick(m: MapLibreMap, event: MapMouseEvent): MapSelection | null {
		const vehicleId = foreground?.pick(event.point);
		if (vehicleId) return { kind: 'vehicle', id: vehicleId };
		return port.pickRendered(m, event.point);
	}

	function ensureInteractions(m: MapLibreMap): void {
		if (interactionsMap === m) return;
		const previousMap = interactionsMap;
		const released = ownerCleanup.releaseCleanupReceipts(interactionDisposers);
		interactionDisposers = released.pending;
		interactionsMap = released.pending.length > 0 ? previousMap : null;
		ownerCleanup.throwCleanupErrors(released.errors, 'Map interaction replacement cleanup failed');

		let touchPointer = false;
		const clearHover = () => {
			if (options.selection.setHovered(null)) m.getCanvas().style.cursor = '';
			options.onhoverpoint?.(null);
		};
		const onPointerType = (event: PointerEvent) => {
			touchPointer = event.pointerType === 'touch' || event.pointerType === 'pen';
			if (touchPointer) clearHover();
		};

		interactionDisposers = ownerCleanup.installCleanupReceipts(
			() =>
				port.installInteractions(m, {
					click: (event) => {
						const next = pick(m, event);
						if (next) options.onpick(next);
						else {
							clearHover();
							options.onclearpick?.();
						}
					},
					mousemove: (event) => {
						const original = event.originalEvent as
							| (Partial<PointerEvent> & {
									sourceCapabilities?: { firesTouchEvents?: boolean };
							  })
							| undefined;
						if (
							touchPointer ||
							original?.pointerType === 'touch' ||
							original?.pointerType === 'pen' ||
							original?.sourceCapabilities?.firesTouchEvents
						) {
							clearHover();
							return;
						}
						const next = pick(m, event);
						if (options.selection.setHovered(next)) {
							m.getCanvas().style.cursor = next ? 'pointer' : '';
						}
						options.onhoverpoint?.(next ? { x: event.point.x, y: event.point.y } : null);
					},
					mouseleave: clearHover,
					pointerdown: onPointerType,
					pointermove: onPointerType,
					movestart: clearHover,
					webglcontextrestored: () => {
						if (map !== m) return;
						restorationPending = m;
						if (m.isStyleLoaded()) restoreAfterContextLoss(m);
					},
					styleload: () => {
						if (restorationPending === m && map === m) restoreAfterContextLoss(m);
					},
				}),
			(partial) => {
				interactionDisposers = partial;
				interactionsMap = null;
			},
		);
		interactionsMap = m;
	}

	function feedNow(m: MapLibreMap): void {
		const revision = layerRevision;
		const feed = options.readFeed();
		expectedMotion = feed.vehicles.tickKey
			? { tickKey: feed.vehicles.tickKey, vehicleCount: feed.vehicles.items.length }
			: null;
		const selected = options.selection.selected;
		const hovered = options.selection.hovered;
		const overlay = foreground;
		const before = overlay?.receipt.drawSequence ?? 0;
		const sceneChanged = overlay?.setScene(
			feed.vehicles.stale,
			feed.nearTarget.target,
			hovered?.kind === 'vehicle' ? hovered.id : null,
			selected?.kind === 'vehicle' ? selected.id : null,
		);
		layers.feed(m, { ...feed, vehicles: { ...feed.vehicles, motion: vehicleMotion } }, revision);
		if (sceneChanged && overlay?.receipt.drawSequence === before) overlay.redraw();
		setProcessedMotion(
			expectedMotion &&
				overlay?.receipt.drawable &&
				overlay.receipt.projectedCount === expectedMotion.vehicleCount
				? expectedMotion
				: null,
		);
	}

	function install(m: MapLibreMap): void {
		const { sprites, pin } = port.retint(m);
		if (!foreground) {
			try {
				foreground = port.createOverlay(
					m,
					sprites,
					pin,
					(receipt) => {
						if (
							expectedMotion &&
							receipt.drawable &&
							receipt.projectedCount === expectedMotion.vehicleCount
						) {
							setProcessedMotion(expectedMotion);
						}
					},
					() => {
						setProcessedMotion(null);
					},
				);
			} catch (error) {
				foreground = (error as { overlay?: VehicleOverlay }).overlay ?? null;
				throw error;
			}
		} else {
			foreground.setSprites(sprites, pin);
		}
		if (vehicleMotionMap !== m) {
			vehicleMotion?.destroy();
			const overlay = foreground;
			vehicleMotion = port.createMotionController((features) => overlay.draw(features));
			vehicleMotionMap = m;
		}
		ensureInteractions(m);
		layerRevision += 1;
		feedNow(m);
	}

	function reinstallAfterStyleLoad(m: MapLibreMap): void {
		restorationPending = m;
		foreground?.hold();
		try {
			install(m);
			foreground?.resume();
			foreground?.redraw();
			emphasis.replay(m);
			restorationPending = null;
			notify();
		} catch (error) {
			foreground?.hold();
			throw error;
		}
	}

	function restoreAfterContextLoss(m: MapLibreMap): void {
		if (restorationPending !== m || map !== m) return;
		try {
			reinstallAfterStyleLoad(m);
		} catch (error) {
			reportError('Map context restoration failed', error);
			reportSetupFailure?.();
		}
	}

	function repaint(m: MapLibreMap): void {
		if (map !== m) return;
		const { sprites, pin } = port.retint(m);
		foreground?.setSprites(sprites, pin);
		foreground?.redraw();
	}

	function release(m: MapLibreMap): void {
		if (map !== m) return;
		stopObservingPalette?.();
		stopObservingPalette = undefined;
		const released = ownerCleanup.releaseMapOwnerReceipts(vehicleMotion, interactionDisposers, () =>
			emphasis.clear(m),
		);
		const errors = [...released.errors];
		try {
			foreground?.destroy();
			foreground = null;
		} catch (error) {
			errors.push(error);
		}
		vehicleMotion = released.motion;
		expectedMotion = null;
		threeDIntent = null;
		restorationPending = null;
		reportSetupFailure = null;
		vehicleMotionMap = released.motion ? m : null;
		interactionDisposers = released.disposers;
		interactionsMap = released.disposers.length > 0 ? m : null;
		map =
			released.motion || released.disposers.length > 0 || released.emphasisPending || foreground
				? m
				: null;
		if (!map) processedMotion = null;
		notify();
		ownerCleanup.throwCleanupErrors(errors, 'Map runtime owner cleanup failed');
	}

	function readyRuntime(m: MapLibreMap, reportFailure?: () => void): void {
		if (map && map !== m) release(map);
		map = m;
		reportSetupFailure = reportFailure ?? null;
		install(m);
		emphasis.apply(m, options.selection);
		stopObservingPalette ??= port.observePalette(() => repaint(m));
		notify();
	}

	function styleLoad(m: MapLibreMap): void {
		if (map === m) reinstallAfterStyleLoad(m);
	}

	function syncFeed(): void {
		if (map) feedNow(map);
		else setProcessedMotion(null);
	}

	function syncEmphasis(): void {
		if (map) emphasis.apply(map, options.selection);
	}

	function disposeRuntime(): void {
		if (!map) return;
		try {
			release(map);
		} catch (error) {
			reportError('Map runtime cleanup failed', error);
		}
	}

	function focusSelection(
		selection: MapSelection,
		targets: MapSessionFocusTargets,
		targetMap: MapLibreMap | null = map,
		focusOptions?: MapSessionFocusOptions,
	): boolean {
		if (recovering) {
			camera.intents.state({ kind: 'selection', selection });
			return true;
		}
		let focused: boolean;
		if (selection.kind === 'stop') {
			const stop = targets.stops.find((entry) => entry.id === selection.id);
			focused = stop
				? port.focusCoordinate(targetMap, [stop.lon, stop.lat], 16, focusOptions)
				: false;
		} else if (selection.kind === 'vehicle') {
			const vehicle = targets.vehicles.find((entry) => entry.id === selection.id);
			focused = vehicle
				? port.focusCoordinate(targetMap, [vehicle.lon, vehicle.lat], 16, focusOptions)
				: false;
		} else {
			const route = targets.routes.find((entry) => entry.id === selection.id);
			focused = route ? port.fitRouteBounds(targetMap, route) : false;
		}
		// Claim focus ownership immediately so an opening sheet cannot trigger a fit-owned refit
		// while deferMapFocusInset waits for layout.
		if (focused) camera.claim({ cameraIntent: 'focus' });
		return focused;
	}

	function focusPoint(
		coord: [number, number],
		minZoom: number,
		focusOptions?: MapSessionFocusOptions,
	): void {
		if (recovering) camera.intents.state({ kind: 'point', coord, minZoom });
		else if (port.focusCoordinate(map, coord, minZoom, focusOptions)) {
			camera.claim({ cameraIntent: 'focus' });
		}
	}

	function ingestViewHintOnce(hint: MapViewHint | null): void {
		if (ingestedViewHint) return;
		ingestedViewHint = true;
		pendingViewHint = hint;
	}

	function syncUrlFocusDuringRecovery(previous: MapFocus | null, next: MapFocus | null): void {
		if (!recovering || next === previous) return;
		if (next) camera.intents.state({ kind: 'url' });
		else if (camera.intents.pending?.kind === 'url') camera.intents.state(null);
	}

	function beginRecovery(hasPendingUrlFocus: boolean): void {
		recovering = true;
		camera.intents.state(hasPendingUrlFocus ? { kind: 'url' } : null);
		notify();
	}

	function completeReady(m: MapLibreMap, context: MapSessionReadyContext): void {
		const wasRecovering = recovering;
		hasFirstIdle = false;
		readyRuntime(m, context.reportSetupFailure);
		referenceReady = true;
		if (wasRecovering) {
			recovering = false;
			camera.intents.replay((intent) => {
				if (context.hasPendingUrlFocus) context.consumeSupersededUrlFocus();
				if (intent.kind === 'point') port.focusCoordinate(m, intent.coord, intent.minZoom);
				else focusSelection(intent.selection, context.resolveTargets(), m);
			});
		} else {
			const hint = pendingViewHint;
			pendingViewHint = null;
			// An explicit focus or near-me search is this page's own intent and outranks the link.
			if (
				hint &&
				context.framing &&
				!context.hasPendingUrlFocus &&
				!context.nearMeOrigin &&
				port.viewHintWithinRuntime(hint, m)
			) {
				const canvas = m.getCanvas();
				const inputs = {
					...context.framing,
					size: { width: canvas.clientWidth, height: canvas.clientHeight },
					fitPadding: port.measureFocusInset(m).fitPadding,
				};
				// Restore constraints around the copied view before setting its centre.
				// A different initial title height must not clamp the link to the new fit.
				camera.attach(m, inputs, {
					...camera.capture(m, inputs),
					center: [hint.center[0], hint.center[1]],
					zoom: hint.zoom,
					bearing: hint.bearing,
					pitch: hint.pitch,
					owner: 'user',
				});
				orientation = { bearing: hint.bearing, pitch: hint.pitch };
				threeDIntent = null;
			}
			context.refocusNearMe();
		}
		if (
			orientation.pitch > MAP_3D_PITCH_START ||
			(typeof m.getPitch === 'function' && m.getPitch() > MAP_3D_PITCH_START)
		) {
			foreground?.warm3d?.();
		}
		notify();
	}

	function markIdle(): void {
		if (hasFirstIdle) return;
		hasFirstIdle = true;
		notify();
	}

	function handleOrientation(
		next: { bearing: number; pitch: number },
		northStatusText: string,
	): void {
		const previousPitch = orientation.pitch;
		const orientationChanged =
			orientation.bearing !== next.bearing || orientation.pitch !== next.pitch;
		const previousThreeD = isThreeD();
		const previousNorthStatus = northStatus;
		if (orientationChanged) orientation = next;
		if (threeDIntent !== null) {
			const settled = next.pitch > MAP_3D_PITCH_START === threeDIntent;
			const interrupted =
				(threeDIntent === false && next.pitch > previousPitch + MAP_3D_PITCH_START) ||
				(threeDIntent === true && next.pitch < previousPitch - MAP_3D_PITCH_START);
			if (settled || interrupted) threeDIntent = null;
		}
		if (previousPitch <= MAP_3D_PITCH_START && next.pitch > MAP_3D_PITCH_START) {
			foreground?.warm3d?.();
		}
		if (next.bearing !== 0 || next.pitch !== 0) northStatus = '';
		if (northPending && next.bearing === 0 && next.pitch === 0) {
			northPending = false;
			northStatus = northStatusText;
		}
		if (
			orientationChanged ||
			isThreeD() !== previousThreeD ||
			northStatus !== previousNorthStatus
		) {
			notify();
		}
	}

	function turnNorth(): boolean {
		if (!map || recovering) return false;
		threeDIntent = orientation.pitch > MAP_3D_PITCH_START ? false : null;
		northStatus = '';
		northPending = true;
		port.resetNorth(map);
		notify();
		return true;
	}

	function toggleThreeD(reducedMotion: boolean): void {
		if (!map || recovering) return;
		const next = !isThreeD();
		threeDIntent = next;
		if (next) foreground?.warm3d?.();
		camera.interact();
		port.setRecordPerspective(map, next, reducedMotion);
		notify();
	}

	function syncRecordLayerChange(isRecordLayer: boolean): void {
		// Changing views keeps the current camera and pitch through the new layer and panel layout.
		if (previousRecordView !== undefined && previousRecordView !== isRecordLayer) {
			camera.interact();
		}
		previousRecordView = isRecordLayer;
	}

	function markPickedVehicle(id: string, vehicle: Vehicle | undefined): void {
		if (map && vehicle) {
			followedPosition = { map, id, lat: vehicle.lat, lon: vehicle.lon };
		}
		appliedChoice = JSON.stringify([{ kind: 'vehicle', id }, null]);
	}

	function markPickedRoute(id: string): void {
		appliedChoice = JSON.stringify([{ kind: 'line', id }, null]);
	}

	function syncLiveChoice(args: {
		isRecordLayer: boolean;
		choice: LiveMapChoice | null;
		tripVehicle: Vehicle | undefined;
		followedVehicle: Vehicle | undefined;
		select: (next: MapSelection) => void;
	}): void {
		if (args.isRecordLayer) return;
		if (args.choice && (!map || !hasFirstIdle)) return;
		if (args.choice?.kind === 'vehicle' && !args.followedVehicle) return;
		const identity = args.choice ? JSON.stringify([args.choice, args.tripVehicle?.id]) : null;
		if (identity === appliedChoice) return;
		appliedChoice = identity;
		if (args.choice) {
			args.select(
				args.choice.kind === 'vehicle'
					? { kind: 'vehicle', id: args.choice.id }
					: args.tripVehicle
						? { kind: 'vehicle', id: args.tripVehicle.id }
						: { kind: 'route', id: args.choice.id },
			);
		} else {
			followedPosition = null;
		}
	}

	function syncFollowedVehicle(vehicle: Vehicle | undefined): void {
		const target = map;
		if (!vehicle || !target || recovering || !hasFirstIdle) return;
		const previous = followedPosition;
		const { id, lat, lon } = vehicle;
		if (
			previous?.map === target &&
			previous.id === id &&
			previous.lat === lat &&
			previous.lon === lon
		) {
			return;
		}
		followedPosition = { map: target, id, lat, lon };
		camera.interact();
		if (previous?.map !== target || previous.id !== id) {
			port.focusCoordinate(target, [lon, lat], 16);
		} else {
			target.jumpTo({ center: [lon, lat] });
		}
	}

	function syncFittedLine(args: {
		isRecordLayer: boolean;
		chosenLine: Extract<LiveMapChoice, { kind: 'line' }> | null;
		route: RouteFile | undefined;
	}): void {
		if (args.isRecordLayer) return;
		const target = map;
		if (
			!args.chosenLine ||
			args.chosenLine.trip ||
			!target ||
			recovering ||
			!hasFirstIdle ||
			!args.route
		) {
			fittedLine = null;
			return;
		}
		if (fittedLine?.map === target && fittedLine.id === args.chosenLine.id) return;
		if (port.fitRouteBounds(target, args.route)) {
			fittedLine = { map: target, id: args.chosenLine.id };
		}
	}

	function decideVehicleFrame(args: {
		isRecordLayer: boolean;
		baseBounds: readonly number[] | null | undefined;
		vehicles: readonly Vehicle[] | undefined;
	}): void {
		if (vehicleFrameDecided || args.isRecordLayer) return;
		if (!args.baseBounds || !args.vehicles?.length) return;
		vehicleFrameDecided = true;
		vehicleBounds = vehicleFrame(args.vehicles, args.baseBounds);
		notify();
	}

	function wholeNetwork(fitFraming: MapSessionFraming | null): void {
		if (!map || !fitFraming) return;
		vehicleBounds = null;
		const inset = port.measureFocusInset(map);
		camera.update(
			map,
			{
				...fitFraming,
				size: { width: inset.containerWidth, height: inset.containerHeight },
				fitPadding: inset.fitPadding,
			},
			true,
		);
		notify();
	}

	function consumeUrlFocusIfReady(args: {
		pending: MapFocus | null;
		isFocusReady: (focus: MapFocus) => boolean;
		consumeOnce: (handle: (focus: MapFocus) => void) => boolean;
		resolveTargets: () => MapSessionFocusTargets;
		onFocusedStop?: (stopId: string) => void;
		animate?: boolean;
		insets?: MapFitPadding;
	}): boolean {
		if (recovering || !map || !args.pending) return false;
		if (!args.isFocusReady(args.pending)) return false;
		const focusOptions: MapSessionFocusOptions | undefined =
			args.animate === undefined && args.insets === undefined
				? undefined
				: {
						...(args.animate !== undefined ? { animate: args.animate } : {}),
						...(args.insets !== undefined ? { insets: args.insets } : {}),
					};
		return args.consumeOnce((focus) => {
			if (focus.kind === 'stop') args.onFocusedStop?.(focus.id);
			focusSelection(focus, args.resolveTargets(), map, focusOptions);
		});
	}

	return {
		camera,
		get map() {
			return map;
		},
		get recovering() {
			return recovering;
		},
		get hasFirstIdle() {
			return hasFirstIdle;
		},
		get referenceReady() {
			return referenceReady;
		},
		get processedMotion() {
			return processedMotion;
		},
		get layerRevision() {
			return layerRevision;
		},
		get orientation() {
			return orientation;
		},
		get threeD() {
			return isThreeD();
		},
		get northStatus() {
			return northStatus;
		},
		get vehicleBounds() {
			return vehicleBounds;
		},
		get pendingCameraIntent() {
			return camera.intents.pending;
		},
		get pendingViewHint() {
			return pendingViewHint;
		},
		snapshot,
		ready: readyRuntime,
		completeReady,
		styleLoad,
		repaint,
		release,
		disposeRuntime,
		syncFeed,
		syncEmphasis,
		focusSelection,
		focusPoint,
		ingestViewHintOnce,
		syncUrlFocusDuringRecovery,
		beginRecovery,
		markIdle,
		handleOrientation,
		turnNorth,
		toggleThreeD,
		syncRecordLayerChange,
		markPickedVehicle,
		markPickedRoute,
		syncLiveChoice,
		syncFollowedVehicle,
		syncFittedLine,
		decideVehicleFrame,
		wholeNetwork,
		consumeUrlFocusIfReady,
	};
}
