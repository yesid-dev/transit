import { untrack } from 'svelte';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { createMapSession, type MapSessionFeed, type MapSessionMapPort } from './mapSession';
import type { MapSelection, MapSelectionSession } from './mapSelectionSession.svelte';

export type MapRuntimeFeed = MapSessionFeed;

export function createMapRuntime(options: {
	selection: Pick<MapSelectionSession, 'selected' | 'hovered' | 'setHovered'>;
	readFeed: () => MapRuntimeFeed;
	onpick: (selection: MapSelection) => void;
	onhoverpoint?: (point: { x: number; y: number } | null) => void;
	mapPort?: MapSessionMapPort;
}) {
	let map = $state.raw<MapLibreMap | null>(null);
	let processedMotion = $state<{ tickKey: string; vehicleCount: number } | null>(null);
	let layerRevision = $state(0);

	const session = createMapSession({
		selection: options.selection,
		readFeed: options.readFeed,
		onpick: options.onpick,
		onhoverpoint: options.onhoverpoint,
		mapPort: options.mapPort,
		onStateChange(next) {
			map = next.map;
			processedMotion = next.processedMotion;
			layerRevision = next.layerRevision;
		},
	});

	$effect(() => () => {
		untrack(() => session.disposeRuntime());
	});

	$effect(() => {
		const m = map;
		void layerRevision;
		if (m) session.syncFeed();
		else processedMotion = null;
	});

	$effect(() => {
		const m = map;
		void options.selection.selected;
		void options.selection.hovered;
		if (m) untrack(() => session.syncEmphasis());
	});

	return {
		get map() {
			return map;
		},
		get processedMotion() {
			return processedMotion;
		},
		ready: session.ready,
		styleLoad: session.styleLoad,
		repaint: session.repaint,
		release: session.release,
	};
}
