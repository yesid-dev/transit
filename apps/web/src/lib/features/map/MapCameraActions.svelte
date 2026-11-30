<script lang="ts">
	import MaximizeIcon from '@lucide/svelte/icons/maximize';
	import { Button } from '@yesid/ui/button';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { mapCopy } from './map.copy';
	import MapNorthControl from './MapNorthControl.svelte';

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

<div
	class="map-camera-actions"
	aria-label={tr('Map navigation', 'Navigation de la carte')}
	role="group"
>
	{#if wide && !hasFailure}
		<MapNorthControl {copy} {bearing} {pitch} status={northStatus} onreset={onResetNorth} docked />
	{/if}
	<Button
		variant="outline"
		size="icon-tap"
		class="border-foreground bg-card hover:border-foreground hover:bg-card"
		style="width: var(--size-tap-min); height: var(--size-tap-min);"
		aria-label={tr('Zoom in', 'Zoom avant')}
		{disabled}
		onclick={onZoomIn}>+</Button
	>
	<Button
		variant="outline"
		size="icon-tap"
		class="border-foreground bg-card hover:border-foreground hover:bg-card"
		style="width: var(--size-tap-min); height: var(--size-tap-min);"
		aria-label={tr('Zoom out', 'Zoom arrière')}
		{disabled}
		onclick={onZoomOut}>−</Button
	>
	<Button
		variant="outline"
		size={wide ? 'sm' : 'icon-tap'}
		wrap
		class="map-whole-network min-h-[var(--size-tap-min)] border-foreground bg-card hover:border-foreground hover:bg-card"
		style={wide ? undefined : 'width: var(--size-tap-min); height: var(--size-tap-min);'}
		aria-label={tr('Whole network', 'Tout le réseau')}
		{disabled}
		onclick={onWholeNetwork}
		>{#if wide}{tr('Whole network', 'Tout le réseau')}{:else}<MaximizeIcon
				aria-hidden="true"
			/>{/if}</Button
	>
	{#if !wide && !hasFailure}
		<MapNorthControl
			{copy}
			{bearing}
			{pitch}
			status={northStatus}
			onreset={onResetNorth}
			docked
			reserveSpace={false}
		/>
	{/if}
</div>

<style>
	.map-camera-actions {
		position: absolute;
		inset-block-start: 0.75rem;
		inset-inline-end: 0.75rem;
		display: grid;
		justify-items: end;
		gap: 0.5rem;
		z-index: 1;
	}
	:global(.map-hero[data-map-wide='false']) .map-camera-actions :global([data-slot='map-north']) {
		position: absolute;
		inset-block-start: calc(100% + 0.5rem);
		inset-inline-end: 0;
	}
	@media (orientation: landscape) and (max-height: 32rem) {
		:global(.map-hero[data-map-wide='false']) .map-camera-actions {
			grid-auto-flow: column;
		}
	}
	:global(.map-hero[data-map-wide='true']) .map-camera-actions {
		grid-auto-flow: column;
		inset-block-start: auto;
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: 0.75rem;
	}
</style>
