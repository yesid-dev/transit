<script module lang="ts">
	import type * as MapBoot from './mapBoot';
	export { registerPmtilesProtocol, retryClassFor } from './mapBoot';
	export type MapBootRetryClass = MapBoot.MapBootRetryClass;
	export type MapStageFailure = MapBoot.MapStageFailure;
	export type MapStageFailureKind = MapBoot.MapStageFailureKind;
	export type MapStageImporters = MapBoot.MapStageImporters;
</script>

<script lang="ts">
	import { measureMapFocusInset } from '#lib/features/map/mapFocusInset.ts';
	import { browser, dev } from '$app/env';
	import { onMount, tick, untrack } from 'svelte';
	import { cn } from '#lib/utils/index.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { BasemapFile } from '#lib/schemas/index.ts';
	import type { BasemapTheme } from './basemap';
	import { type MapFitPadding } from './viewport';
	import {
		createMapCamera,
		attachMapRenderReceipt,
		exposeCameraProbe,
		type CameraLifecycle,
	} from '#lib/features/map/mapCamera.ts';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import MapCredit from './MapCredit.svelte';
	import { createMapBoot } from './mapBoot';
	import { mapStageImports } from './mapStageImports';

	interface MapStageProps {
		camera?: CameraLifecycle;
		center?: [number, number];
		zoom?: number;
		basemap?: BasemapFile | null | undefined;
		basemapLoader?: (ctx: { signal: AbortSignal }) => Promise<BasemapFile | null>;
		importers?: MapStageImporters;
		theme?: BasemapTheme;
		bounds?: readonly number[];
		maxBounds?: readonly number[];
		fitPadding?: MapFitPadding;
		label?: string;
		/** False inside a frame that already names the map region: one landmark per map. */
		landmark?: boolean;
		interactive?: boolean;
		onready?: (map: MapLibreMap, reportSetupFailure: () => void) => void;
		onorientation?: (orientation: { bearing: number; pitch: number }) => void;
		onrecovering?: () => void;
		onidle?: (map: MapLibreMap) => void;
		onstyleload?: (map: MapLibreMap) => void;
		onthemerepaint?: (map: MapLibreMap) => void;
		onerror?: (failure: MapStageFailure | null) => void;
		onbeforeremove?: (map: MapLibreMap) => void | PromiseLike<unknown>;
		oncleanupfailure?: (error: unknown) => unknown;
		networkCredit?: string | null;
		lang?: Locale;
		creditToggleLabel?: string;
		locale?: Record<string, string>;
		class?: string;
	}

	let {
		camera = createMapCamera(),
		center,
		zoom = 11,
		basemap = undefined,
		basemapLoader,
		importers = mapStageImports,
		theme = 'dark',
		bounds,
		maxBounds,
		fitPadding = 40,
		label = 'Transit map',
		landmark = true,
		interactive = true,
		onready,
		onorientation,
		onrecovering,
		onidle,
		onstyleload,
		onthemerepaint,
		onerror,
		onbeforeremove,
		oncleanupfailure,
		networkCredit = null,
		lang = 'en',
		creditToggleLabel,
		locale,
		class: className,
	}: MapStageProps = $props();

	let container = $state<HTMLDivElement | null>(null);
	let map = $state.raw<MapLibreMap | null>(null);
	let attemptKey = $state(0);
	let creditOpen = $state(false);

	/** The inputs without a DOM read: enough to know whether the published bounds frame a camera. */
	function cameraValues() {
		void container;
		return { center, zoom, bounds, maxBounds, fitPadding };
	}

	function cameraInputs() {
		if (!container) return { center, zoom, bounds, maxBounds, fitPadding };
		const inset = measureMapFocusInset({ getContainer: () => container! });
		if (!inset.containerWidth || !inset.containerHeight)
			return { center, zoom, bounds, maxBounds, fitPadding };
		return {
			center,
			zoom,
			bounds,
			maxBounds,
			size: { width: inset.containerWidth, height: inset.containerHeight },
			fitPadding: container.closest('.map-hero') ? inset.fitPadding : fitPadding,
		};
	}

	const boot = createMapBoot({
		readProps: () => ({
			camera,
			basemap,
			basemapLoader,
			importers,
			theme,
			interactive,
			locale,
			cameraValues,
			cameraInputs,
			onready,
			onorientation,
			onrecovering,
			onidle,
			onstyleload,
			onthemerepaint,
			onerror,
			onbeforeremove,
			oncleanupfailure,
		}),
		readContainer: () => container,
		onAttemptKeyChange: (next) => {
			attemptKey = next;
		},
		onMapChange: (next) => {
			map = next;
		},
		environment: {
			afterAttemptBump: () => tick(),
			attachRenderReceipt: attachMapRenderReceipt,
			exposeCameraProbe,
			enableCameraProbe: dev || import.meta.env.MODE === 'e2e',
		},
	});

	onMount(() => {
		if (!browser) return;
		boot.mount();
		return () => boot.unmount();
	});

	$effect(() => {
		const instance = map;
		if (!instance) return;
		const closeCredit = () => {
			creditOpen = false;
		};
		instance.on('dragstart', closeCredit);
		return () => {
			instance.off('dragstart', closeCredit);
		};
	});

	$effect(() => {
		const values = cameraValues();
		void map;
		untrack(() => boot.syncCameraInputs(values, cameraInputs));
	});

	const styleIdentity = $derived(
		basemap === undefined
			? undefined
			: basemap
				? `${basemap.url}\0${basemap.attribution ?? ''}`
				: null,
	);
	const styleTheme = $derived(theme);

	$effect(() => {
		void map;
		void styleIdentity;
		const nextTheme = styleTheme;
		return untrack(() => boot.syncStyle(basemap, nextTheme));
	});
</script>

{#if browser}
	<div
		class={cn('map-stage', className)}
		class:map-preview={!interactive}
		role={landmark ? 'region' : undefined}
		aria-label={landmark ? label : undefined}
		data-slot="map-stage"
	>
		{#key attemptKey}
			<div bind:this={container} class="map-stage-host"></div>
		{/key}
		<MapCredit
			locale={lang}
			{networkCredit}
			toggleLabel={creditToggleLabel}
			bind:open={creditOpen}
		/>
	</div>
{/if}

<style>
	.map-stage {
		position: relative;
		width: 100%;
		height: 100%;
		background-color: var(--background);
		border-radius: var(--radius-lg);
		overflow: hidden;
	}

	.map-stage-host {
		position: relative;
		z-index: var(--z-map-canvas, 0);
		width: 100%;
		height: 100%;
	}

	.map-stage:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}
</style>
