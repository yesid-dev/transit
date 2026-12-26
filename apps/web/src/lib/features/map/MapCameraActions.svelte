<script lang="ts">
	import CompassIcon from '@lucide/svelte/icons/compass';
	import MaximizeIcon from '@lucide/svelte/icons/maximize';
	import MinusIcon from '@lucide/svelte/icons/minus';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import { Button } from '@yesid/ui/button';
	import { cn } from '@yesid/ui/cn';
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
	const groupLabel = $derived(tr('Map navigation', 'Navigation de la carte'));
	const zoomInLabel = $derived(tr('Zoom in', 'Zoom avant'));
	const zoomOutLabel = $derived(tr('Zoom out', 'Zoom arrière'));
	const resetViewLabel = $derived(tr('Whole network', 'Tout le réseau'));
	const orientation = $derived(wide ? 'horizontal' : 'vertical');
	const compassVisible = $derived(Math.abs(bearing) >= 1 || Math.abs(pitch) >= 1);
	const renderCompass = $derived(!hasFailure && Boolean(copy.northControl));
</script>

<div
	class="map-camera-controls map-camera-actions"
	data-slot="map-camera-controls"
	data-orientation={orientation}
	role="group"
	aria-label={groupLabel}
>
	<Button
		type="button"
		variant="outline"
		size="icon-tap"
		class="map-camera-button map-camera-icon-button"
		data-slot="map-zoom-in"
		aria-label={zoomInLabel}
		title={zoomInLabel}
		{disabled}
		onclick={onZoomIn}
	>
		<PlusIcon aria-hidden="true" />
	</Button>
	<Button
		type="button"
		variant="outline"
		size="icon-tap"
		class="map-camera-button map-camera-icon-button"
		data-slot="map-zoom-out"
		aria-label={zoomOutLabel}
		title={zoomOutLabel}
		{disabled}
		onclick={onZoomOut}
	>
		<MinusIcon aria-hidden="true" />
	</Button>
	<Button
		type="button"
		variant="outline"
		size={wide ? 'sm' : 'icon-tap'}
		wrap={wide}
		class={cn('map-camera-button', !wide && 'map-camera-icon-button')}
		data-slot="map-reset-view"
		aria-label={resetViewLabel}
		title={resetViewLabel}
		{disabled}
		onclick={onWholeNetwork}
	>
		<MaximizeIcon aria-hidden="true" />
		{#if wide}
			<span>{resetViewLabel}</span>
		{/if}
	</Button>
	{#if renderCompass}
		<div
			class="map-camera-compass"
			data-slot="map-camera-compass"
			hidden={!compassVisible && !wide}
		>
			<Button
				type="button"
				variant="outline"
				size="icon-tap"
				class="map-camera-button map-camera-icon-button map-camera-compass-button"
				data-slot="map-compass-reset"
				aria-label={copy.northControl}
				title={copy.northControl}
				aria-hidden={!compassVisible || undefined}
				tabindex={compassVisible ? 0 : -1}
				disabled={disabled || !compassVisible}
				style={`visibility: ${compassVisible ? 'visible' : 'hidden'}`}
				onclick={onResetNorth}
			>
				<span
					class="map-camera-compass-dial"
					style:transform={`rotate(${-bearing}deg)`}
					aria-hidden="true"
				>
					<CompassIcon aria-hidden="true" />
				</span>
			</Button>
		</div>
		<span class="sr-only" role={northStatus ? 'status' : undefined} aria-live="polite">
			{northStatus}
		</span>
	{/if}
</div>

<style>
	.map-camera-controls {
		position: absolute;
		inset-block-start: min(0.75rem, 12px);
		inset-inline-end: min(0.75rem, 12px);
		z-index: 1;
		display: grid;
		justify-items: end;
		gap: min(0.5rem, 8px);
	}

	.map-camera-controls[data-orientation='horizontal'] {
		grid-auto-flow: column;
		align-items: center;
	}

	:global(.map-hero[data-map-wide='false']) .map-camera-compass {
		position: absolute;
		inset-block-start: calc(100% + 0.5rem);
		inset-inline-end: 0;
	}

	@media (orientation: landscape) and (max-height: 32rem) {
		:global(.map-hero[data-map-wide='false']) .map-camera-controls {
			grid-auto-flow: column;
		}
	}

	:global(.map-hero[data-map-wide='true']) .map-camera-controls {
		grid-auto-flow: column;
		inset-block-start: auto;
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: 0.75rem;
	}

	:global(.map-hero[data-map-wide='true']) .map-camera-compass {
		order: -1;
	}

	.map-camera-controls :global(.map-camera-button) {
		min-block-size: var(--size-tap-min);
		min-inline-size: var(--size-tap-min);
		border-color: var(--border-strong, var(--border));
		background: var(--card);
		color: var(--foreground);
		box-shadow: var(--shadow-card);
	}

	.map-camera-controls :global(.map-camera-icon-button) {
		inline-size: var(--size-tap-min);
		block-size: var(--size-tap-min);
	}

	.map-camera-controls :global(.map-camera-button:hover:not(:disabled)) {
		border-color: var(--primary);
		background: var(--muted);
		color: var(--foreground);
	}

	.map-camera-controls :global(.map-camera-button:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.map-camera-compass {
		min-inline-size: var(--size-tap-min);
		min-block-size: var(--size-tap-min);
	}

	.map-camera-controls :global(.map-camera-compass-button) {
		border-radius: var(--radius-pill);
	}

	.map-camera-compass-dial {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		transition: transform var(--duration-normal) var(--ease-out);
	}

	@media (prefers-reduced-motion: reduce) {
		.map-camera-compass-dial {
			transition: none;
		}
	}
</style>
