<script lang="ts">
	import { MapCameraControls } from '#lib/components/map/chrome/index.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { mapCopy } from './map.copy';

	interface Props {
		wide: boolean;
		hasFailure: boolean;
		disabled: boolean;
		locale: Locale;
		copy: ReturnType<typeof mapCopy>;
		bearing: number;
		pitch: number;
		northStatus: string;
		onZoomIn: () => void;
		onZoomOut: () => void;
		onWholeNetwork: () => void;
		onResetNorth: () => void;
	}

	let {
		wide,
		hasFailure,
		disabled,
		locale,
		copy,
		bearing,
		pitch,
		northStatus,
		onZoomIn,
		onZoomOut,
		onWholeNetwork,
		onResetNorth,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
</script>

<MapCameraControls
	class="map-camera-actions"
	groupLabel={tr('Map navigation', 'Navigation de la carte')}
	zoomInLabel={tr('Zoom in', 'Zoom avant')}
	zoomOutLabel={tr('Zoom out', 'Zoom arrière')}
	resetViewLabel={tr('Whole network', 'Tout le réseau')}
	showResetLabel={wide}
	{disabled}
	orientation={wide ? 'horizontal' : 'vertical'}
	showCompass={!hasFailure}
	{bearing}
	{pitch}
	reserveCompassSpace={wide}
	compassLabel={copy.northControl}
	compassStatus={northStatus}
	{onZoomIn}
	{onZoomOut}
	onResetView={onWholeNetwork}
	{onResetNorth}
/>

<style>
	:global(.map-camera-actions) {
		position: absolute;
		inset-block-start: 0.75rem;
		inset-inline-end: 0.75rem;
		z-index: 1;
	}
	:global(.map-hero[data-map-wide='false'] .map-camera-actions [data-slot='map-camera-compass']) {
		position: absolute;
		inset-block-start: calc(100% + 0.5rem);
		inset-inline-end: 0;
	}
	@media (orientation: landscape) and (max-height: 32rem) {
		:global(.map-hero[data-map-wide='false'] .map-camera-actions) {
			grid-auto-flow: column;
		}
	}
	:global(.map-hero[data-map-wide='true'] .map-camera-actions) {
		grid-auto-flow: column;
		inset-block-start: auto;
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: 0.75rem;
	}
	:global(.map-hero[data-map-wide='true'] .map-camera-actions [data-slot='map-camera-compass']) {
		order: -1;
	}
</style>
