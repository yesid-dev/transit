<script module lang="ts">
	import type * as MapBoot from './mapBoot';
	export { collapsePopulatedAttribution, registerPmtilesProtocol, retryClassFor } from './mapBoot';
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
		customAttribution?: string | null;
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
		customAttribution = null,
		locale,
		class: className,
	}: MapStageProps = $props();

	let container = $state<HTMLDivElement | null>(null);
	let map = $state.raw<MapLibreMap | null>(null);
	let attemptKey = $state(0);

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
			customAttribution,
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
		void map;
		boot.syncAttribution(customAttribution);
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
	{#key attemptKey}
		<div
			bind:this={container}
			class={cn('map-stage', className)}
			class:map-preview={!interactive}
			role={landmark ? 'region' : undefined}
			aria-label={landmark ? label : undefined}
			data-slot="map-stage"
		></div>
	{/key}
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

	.map-stage:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.map-stage :global(.maplibregl-ctrl-bottom-right) {
		right: calc(var(--map-detail-offset, 0rem) + 1rem);
		top: auto;
		bottom: var(
			--map-attribution-bottom,
			calc(var(--map-mobile-control-bottom, 1rem) + 2.75rem + 0.75rem)
		);
		max-width: calc(100% - var(--map-detail-offset, 0rem) - 2rem);
		z-index: 12;
		transition: right var(--duration-normal) var(--ease-out);
	}

	.map-stage :global(.maplibregl-ctrl-bottom-right .maplibregl-ctrl) {
		margin: 0;
	}

	.map-stage :global(.maplibregl-ctrl-attrib) {
		background-color: var(--card);
		color: var(--muted-foreground);
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		box-sizing: border-box;
		max-width: min(32rem, 100%);
	}

	.map-stage :global(.maplibregl-ctrl-attrib-inner) {
		white-space: normal;
		overflow-wrap: anywhere;
	}

	/* Credits expand above the location control and stay clear of its touch target. */
	.map-stage
		:global(.maplibregl-ctrl-bottom-right .maplibregl-ctrl-attrib.maplibregl-compact-show) {
		padding: 0.4rem 1.85rem 0.4rem 0.55rem;
	}

	.map-stage :global(.maplibregl-ctrl-attrib a) {
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 0.2em;
	}

	.map-stage :global(.maplibregl-ctrl-attrib .maplibregl-ctrl-attrib-button) {
		background-repeat: no-repeat;
		background-position: center;
		background-size: 24px 24px;
	}

	.map-stage :global(.maplibregl-ctrl-attrib-button)::after {
		content: '';
		position: absolute;
		top: 50%;
		left: 50%;
		width: 44px;
		height: 44px;
		transform: translate(-50%, -50%);
	}

	@media (prefers-reduced-motion: reduce) {
		.map-stage :global(.maplibregl-ctrl-bottom-right) {
			transition: none;
		}
	}

	@media (--desktop-max) {
		.map-stage :global(.maplibregl-ctrl-bottom-right) {
			right: 0.75rem;
			max-width: calc(100% - 1.5rem);
		}

		.map-stage :global(.maplibregl-ctrl-attrib) {
			max-width: 100%;
			line-height: 1.25;
		}

		.map-stage :global(.maplibregl-ctrl-attrib.maplibregl-compact) {
			box-sizing: border-box;
			min-height: min(1.75rem, 28px);
			padding: min(0.25rem, 4px) min(1.85rem, 30px) min(0.25rem, 4px) min(0.55rem, 8px);
		}

		.map-stage :global(.maplibregl-ctrl-attrib.maplibregl-compact-show) {
			max-width: 100%;
		}
	}

	/* The preview needs a full-size target on the control itself, even when the credits are closed. */
	.map-preview :global(.maplibregl-ctrl-attrib.maplibregl-compact) {
		min-inline-size: 2.75rem;
		min-block-size: 2.75rem;
	}

	.map-preview :global(.maplibregl-ctrl-bottom-right) {
		transition: none;
	}

	.map-preview :global(.maplibregl-ctrl-bottom-right:has(.maplibregl-ctrl-attrib[open])) {
		inset-inline: 0;
		max-inline-size: 100%;
	}

	.map-preview :global(.maplibregl-ctrl-attrib.maplibregl-compact[open]) {
		inline-size: 100%;
		max-inline-size: 100%;
		padding: 3rem 0.55rem 0.4rem;
	}

	.map-preview :global(.maplibregl-ctrl-attrib-inner) {
		overflow-wrap: normal;
		word-break: normal;
	}

	.map-preview :global(.maplibregl-ctrl-attrib .maplibregl-ctrl-attrib-button) {
		inline-size: 2.75rem;
		block-size: 2.75rem;
	}

	.map-preview :global(.maplibregl-ctrl-attrib-button:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	.map-preview :global(.maplibregl-ctrl-attrib a) {
		display: inline-flex;
		align-items: center;
		min-inline-size: 2.75rem;
		min-block-size: 2.75rem;
	}
</style>
