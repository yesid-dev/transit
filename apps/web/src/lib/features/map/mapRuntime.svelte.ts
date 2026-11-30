import { untrack } from 'svelte';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import {
	createVehicleMotionController,
	createVehicleOverlay,
	type VehicleMotionController,
	type VehicleOverlay,
} from '#lib/components/map/index.ts';
import { createMapEmphasisController } from './mapEmphasisController.svelte';
import {
	createMapLayerFeedController,
	installMapInteractions,
	PICKABLE_MAP_LAYERS,
	retintMapLayers,
	type MapLayerFeedContext,
} from './mapLayerModules';
import * as ownerCleanup from './mapOwnerCleanup';
import { pickMapSelection } from './mapPicking';
import type { MapSelection } from './mapSelectionSession.svelte';
import type { MapSelectionSession } from './mapSelectionSession.svelte';

export type MapRuntimeFeed = Omit<MapLayerFeedContext, 'vehicles'> & {
	readonly vehicles: Omit<MapLayerFeedContext['vehicles'], 'motion'>;
};

export function createMapRuntime(options: {
	selection: Pick<MapSelectionSession, 'selected' | 'hovered' | 'setHovered'>;
	readFeed: () => MapRuntimeFeed;
	onpick: (selection: MapSelection) => void;
	onhoverpoint?: (point: { x: number; y: number } | null) => void;
}) {
	let map = $state.raw<MapLibreMap | null>(null);
	let vehicleMotion = $state<VehicleMotionController | null>(null);
	let foreground: VehicleOverlay | null = null;
	let processedMotion = $state<{ tickKey: string; vehicleCount: number } | null>(null);
	let expectedMotion: { tickKey: string; vehicleCount: number } | null = null;
	let layerRevision = $state(0);
	let vehicleMotionMap: MapLibreMap | null = null;
	let interactionsMap: MapLibreMap | null = null;
	let interactionDisposers: readonly (() => void)[] = [];
	let restorationPending: MapLibreMap | null = null;
	let reportSetupFailure: (() => void) | null = null;
	let stopObservingPalette: (() => void) | undefined;
	const emphasis = createMapEmphasisController(options.selection);
	const layers = createMapLayerFeedController();

	function repaint(m: MapLibreMap): void {
		if (map !== m) return;
		const { sprites, pin } = retintMapLayers(m);
		foreground?.setSprites(sprites, pin);
		foreground?.redraw();
	}

	function observePalette(m: MapLibreMap): () => void {
		const forcedColors = window.matchMedia('(forced-colors: active)');
		const darkScheme = window.matchMedia('(prefers-color-scheme: dark)');
		const onForcedChange = () => repaint(m);
		const onSchemeChange = () => {
			if (forcedColors.matches) repaint(m);
		};
		forcedColors.addEventListener('change', onForcedChange);
		darkScheme.addEventListener('change', onSchemeChange);
		return () => {
			forcedColors.removeEventListener('change', onForcedChange);
			darkScheme.removeEventListener('change', onSchemeChange);
		};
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
		restorationPending = null;
		reportSetupFailure = null;
		vehicleMotionMap = released.motion ? m : null;
		interactionDisposers = released.disposers;
		interactionsMap = released.disposers.length > 0 ? m : null;
		map =
			released.motion || released.disposers.length > 0 || released.emphasisPending || foreground
				? m
				: null;
		ownerCleanup.throwCleanupErrors(errors, 'Map runtime owner cleanup failed');
	}

	$effect(() => () => {
		const ownedMap = untrack(() => map);
		if (!ownedMap) return;
		try {
			release(ownedMap);
		} catch (error) {
			ownerCleanup.reportCleanupFailure('Map runtime cleanup failed', error);
		}
	});

	function pick(m: MapLibreMap, event: MapMouseEvent): MapSelection | null {
		const vehicleId = foreground?.pick(event.point);
		if (vehicleId) return { kind: 'vehicle', id: vehicleId };
		const pickable = PICKABLE_MAP_LAYERS.filter((layer) => m.getLayer(layer));
		return pickable.length > 0
			? pickMapSelection(m.queryRenderedFeatures(event.point, { layers: pickable }))
			: null;
	}

	function ensureInteractions(m: MapLibreMap): void {
		if (interactionsMap === m) return;
		const previousMap = interactionsMap;
		const released = ownerCleanup.releaseCleanupReceipts(interactionDisposers);
		interactionDisposers = released.pending;
		interactionsMap = released.pending.length > 0 ? previousMap : null;
		ownerCleanup.throwCleanupErrors(released.errors, 'Map interaction replacement cleanup failed');
		let touchPointer = false;
		const onPointerType = (event: PointerEvent) => {
			touchPointer = event.pointerType === 'touch' || event.pointerType === 'pen';
			if (touchPointer) {
				if (options.selection.setHovered(null)) m.getCanvas().style.cursor = '';
				options.onhoverpoint?.(null);
			}
		};
		interactionDisposers = ownerCleanup.installCleanupReceipts(
			() =>
				installMapInteractions(m, {
					click: (event) => {
						const next = pick(m, event);
						if (next) {
							options.onpick(next);
						} else {
							if (options.selection.setHovered(null)) m.getCanvas().style.cursor = '';
							options.onhoverpoint?.(null);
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
							if (options.selection.setHovered(null)) m.getCanvas().style.cursor = '';
							options.onhoverpoint?.(null);
							return;
						}
						const next = pick(m, event);
						if (options.selection.setHovered(next)) {
							m.getCanvas().style.cursor = next ? 'pointer' : '';
						}
						options.onhoverpoint?.(next ? { x: event.point.x, y: event.point.y } : null);
					},
					mouseleave: () => {
						if (options.selection.setHovered(null)) m.getCanvas().style.cursor = '';
						options.onhoverpoint?.(null);
					},
					pointerdown: onPointerType,
					pointermove: onPointerType,
					movestart: () => {
						if (options.selection.setHovered(null)) m.getCanvas().style.cursor = '';
						options.onhoverpoint?.(null);
					},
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

	function restoreAfterContextLoss(m: MapLibreMap): void {
		if (restorationPending !== m || map !== m) return;
		try {
			reinstallAfterStyleLoad(m);
		} catch (error) {
			ownerCleanup.reportCleanupFailure('Map context restoration failed', error);
			reportSetupFailure?.();
		}
	}

	function reinstallAfterStyleLoad(m: MapLibreMap): void {
		restorationPending = m;
		foreground?.hold();
		try {
			install(m);
			foreground?.resume();
			foreground?.redraw();
			restorationPending = null;
		} catch (error) {
			foreground?.hold();
			throw error;
		}
	}

	function install(m: MapLibreMap): void {
		const { sprites, pin } = retintMapLayers(m);
		if (!foreground) {
			try {
				foreground = createVehicleOverlay(
					m,
					sprites,
					pin,
					(receipt) => {
						if (
							expectedMotion &&
							receipt.drawable &&
							receipt.projectedCount === expectedMotion.vehicleCount
						) {
							processedMotion = expectedMotion;
						}
					},
					() => {
						processedMotion = null;
					},
				);
			} catch (error) {
				foreground = (error as { overlay?: VehicleOverlay }).overlay ?? null;
				throw error;
			}
		} else foreground.setSprites(sprites, pin);
		if (vehicleMotionMap !== m) {
			vehicleMotion?.destroy();
			const overlay = foreground;
			vehicleMotion = createVehicleMotionController({}, (features) => overlay.draw(features));
			vehicleMotionMap = m;
		}
		ensureInteractions(m);
		layerRevision += 1;
		feedNow(m);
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
		processedMotion =
			expectedMotion &&
			overlay?.receipt.drawable &&
			overlay.receipt.projectedCount === expectedMotion.vehicleCount
				? expectedMotion
				: null;
	}

	$effect(() => {
		const m = map;
		void layerRevision;
		if (m) feedNow(m);
		else processedMotion = null;
	});

	$effect(() => {
		const m = map;
		void options.selection.selected;
		void options.selection.hovered;
		if (m) untrack(() => emphasis.apply(m));
	});

	let replayMap: MapLibreMap | null = null;
	let replayRevision = -1;
	$effect(() => {
		const m = map;
		const revision = layerRevision;
		if (!m) return;
		const shouldReplay = replayMap === m && replayRevision !== revision;
		replayMap = m;
		replayRevision = revision;
		if (shouldReplay) untrack(() => emphasis.replay(m));
	});

	return {
		get map() {
			return map;
		},
		get processedMotion() {
			return processedMotion;
		},
		ready(m: MapLibreMap, reportFailure?: () => void) {
			if (map && map !== m) release(map);
			map = m;
			reportSetupFailure = reportFailure ?? null;
			install(m);
			stopObservingPalette ??= observePalette(m);
		},
		styleLoad(m: MapLibreMap) {
			if (map === m) reinstallAfterStyleLoad(m);
		},
		repaint,
		release,
	};
}
