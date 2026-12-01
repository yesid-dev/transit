<script lang="ts" module>
	import type { HTMLAttributes } from 'svelte/elements';

	export interface MapCameraControlsProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
		/** Accessible label for the control group. */
		groupLabel: string;
		/** Accessible label for the zoom-in button. */
		zoomInLabel: string;
		/** Accessible label for the zoom-out button. */
		zoomOutLabel: string;
		/** Accessible label for the reset-view button (also rendered as visible text when `showResetLabel` is true). */
		resetViewLabel: string;
		/** Show `resetViewLabel` beside the reset icon. Defaults to `false`. */
		showResetLabel?: boolean;
		/** Disables all camera action buttons. Defaults to `false`. */
		disabled?: boolean;
		/** Stack direction for the controls. Defaults to `'vertical'`. */
		orientation?: 'vertical' | 'horizontal';
		/** Enable the optional compass/north reset button (requires `compassLabel`). Defaults to `false`. */
		showCompass?: boolean;
		/** Map bearing in degrees used to rotate the compass dial. Defaults to `0`. */
		bearing?: number;
		/** Map pitch in degrees; non-zero pitch reveals the compass control. Defaults to `0`. */
		pitch?: number;
		/** Keep the compass visible even when bearing and pitch are 0. Defaults to `false`. */
		alwaysShowCompass?: boolean;
		/** Reserve layout space when the compass is hidden so sibling controls stay aligned. Defaults to `false`. */
		reserveCompassSpace?: boolean;
		/** Accessible label for the compass/north reset button. */
		compassLabel?: string;
		/** Polite live-region text announced when camera orientation resets. */
		compassStatus?: string;
		onZoomIn?: () => void;
		onZoomOut?: () => void;
		onResetView?: () => void;
		onResetNorth?: () => void;
		class?: string;
	}
</script>

<script lang="ts">
	import CompassIcon from '@lucide/svelte/icons/compass';
	import MinusIcon from '@lucide/svelte/icons/minus';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import { cn } from '@yesid/ui/cn';
	import { Button } from '@yesid/ui/button';

	let {
		groupLabel,
		zoomInLabel,
		zoomOutLabel,
		resetViewLabel,
		showResetLabel = false,
		disabled = false,
		orientation = 'vertical',
		showCompass = false,
		bearing = 0,
		pitch = 0,
		alwaysShowCompass = false,
		reserveCompassSpace = false,
		compassLabel,
		compassStatus = '',
		onZoomIn,
		onZoomOut,
		onResetView,
		onResetNorth,
		class: className,
		...rest
	}: MapCameraControlsProps = $props();

	const compassVisible = $derived(
		alwaysShowCompass || Math.abs(bearing) >= 1 || Math.abs(pitch) >= 1,
	);
	const renderCompass = $derived(showCompass && Boolean(compassLabel));
</script>

<div
	{...rest}
	class={cn('map-camera-controls', className)}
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
		size={showResetLabel ? 'sm' : 'icon-tap'}
		wrap={showResetLabel}
		class={cn('map-camera-button', !showResetLabel && 'map-camera-icon-button')}
		data-slot="map-reset-view"
		aria-label={resetViewLabel}
		title={resetViewLabel}
		{disabled}
		onclick={onResetView}
	>
		<RotateCcwIcon aria-hidden="true" />
		{#if showResetLabel}
			<span>{resetViewLabel}</span>
		{/if}
	</Button>
	{#if renderCompass}
		<div
			class="map-camera-compass"
			data-slot="map-camera-compass"
			hidden={!compassVisible && !reserveCompassSpace}
		>
			<Button
				type="button"
				variant="outline"
				size="icon-tap"
				class="map-camera-button map-camera-icon-button map-camera-compass-button"
				data-slot="map-compass-reset"
				aria-label={compassLabel}
				title={compassLabel}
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
		<span class="sr-only" role={compassStatus ? 'status' : undefined} aria-live="polite">
			{compassStatus}
		</span>
	{/if}
</div>

<style>
	.map-camera-controls {
		display: grid;
		justify-items: end;
		gap: 0.5rem;
	}

	.map-camera-controls[data-orientation='horizontal'] {
		grid-auto-flow: column;
		align-items: center;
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
