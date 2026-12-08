<script lang="ts">
	import { Button } from '@yesid/ui/button';
	import {
		MapStageOverlay as UiMapStageOverlay,
		type FloatingRect,
	} from '#lib/components/map/chrome/index.ts';
	import type { MapStageFailure } from '#lib/components/map/MapStage.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { livePresentation } from '#lib/live/livePresentation.ts';
	import type { mapCopy } from './map.copy';
	import MapFeedStallBanner from './MapFeedStallBanner.svelte';
	import MapHoverPeek from './MapHoverPeek.svelte';
	import type {
		MapHoverPeek as MapHoverPeekData,
		MapHoverPoint,
		RecordHoverPeek,
	} from './mapHoverPeek';

	interface ActiveHover {
		readonly peek: MapHoverPeekData | RecordHoverPeek;
		readonly point: MapHoverPoint | null;
		readonly pinned?: boolean;
	}

	interface Props {
		mapFailure: MapStageFailure | null;
		vehicleMissing: boolean;
		isRecordLayer: boolean;
		wide: boolean;
		locale: Locale;
		copy: ReturnType<typeof mapCopy>;
		presentation: ReturnType<typeof livePresentation>;
		activeHover: ActiveHover | null;
		hoverPeekBounds: FloatingRect | null;
		feedGap: string | null;
		/** On a phone the results sit in a closed sheet: the map itself says why it is empty. */
		recordStatus?: string | null;
		onCloseDetail: () => void;
		onDismissHover: () => void;
		onOpenRecordDetail?: () => void;
	}

	let {
		mapFailure,
		vehicleMissing,
		isRecordLayer,
		wide,
		locale,
		copy,
		presentation,
		activeHover,
		hoverPeekBounds,
		feedGap,
		recordStatus = null,
		onCloseDetail,
		onDismissHover,
		onOpenRecordDetail,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
</script>

{#if mapFailure}
	<UiMapStageOverlay
		state="error"
		title={copy.mapErrorTitle}
		body={copy.mapErrorBody}
		actionLabel={copy.mapRetry}
		onAction={() => void mapFailure?.retry()}
		class="map-stage-error"
	/>
{:else}
	{#if vehicleMissing}
		<div class="map-missing-vehicle" role="status">
			<p>
				{tr(
					'This vehicle is not reporting a position right now.',
					'Ce véhicule ne transmet pas sa position en ce moment.',
				)}
			</p>
			<Button size="sm" variant="ghost" onclick={onCloseDetail}
				>{tr('Clear selection', 'Effacer la sélection')}</Button
			>
		</div>
	{/if}
	{#if !isRecordLayer && wide}
		<MapFeedStallBanner {presentation} />
	{/if}
	{#if isRecordLayer && recordStatus}
		<p class="map-record-status" role="status" data-slot="map-record-status">{recordStatus}</p>
	{/if}
	{#if activeHover}
		<MapHoverPeek
			peek={activeHover.peek}
			{locale}
			{feedGap}
			pinned={Boolean(activeHover.pinned)}
			anchor={activeHover.point && hoverPeekBounds
				? { x: activeHover.point.x, y: activeHover.point.y, radius: 14 }
				: null}
			bounds={hoverPeekBounds}
			class="map-peek"
			ondismiss={onDismissHover}
			onopendetail={activeHover.pinned && activeHover.peek.kind === 'record'
				? onOpenRecordDetail
				: undefined}
		/>
	{/if}
{/if}

<style>
	.map-missing-vehicle {
		position: absolute;
		z-index: var(--z-map-detail);
		inset-block-start: 4.25rem;
		inset-inline: 0;
		inline-size: fit-content;
		max-inline-size: min(22rem, calc(100% - 7rem));
		margin-inline: auto;
		padding: 0.75rem;
		border-radius: var(--radius-md);
		background: var(--card);
		color: var(--foreground);
	}
	.map-record-status {
		position: absolute;
		z-index: var(--z-map-overlay);
		inset-block-end: var(--map-north-clearance);
		inset-inline: 0.75rem;
		margin: 0;
		padding: 0.5rem 0.875rem;
		text-align: center;
		font-size: var(--text-caption);
		line-height: 1.4;
		color: var(--foreground);
		background: color-mix(in srgb, var(--card) 88%, transparent);
		border: 1px solid var(--border-hairline);
		border-radius: var(--radius-md);
		box-shadow: var(--shadow-card);
		-webkit-backdrop-filter: blur(var(--glass-blur-sm));
		backdrop-filter: blur(var(--glass-blur-sm));
		pointer-events: none;
	}
	:global(.map-surface .map-peek) {
		z-index: var(--z-map-detail);
		max-width: min(20rem, 38%);
	}
	:global(.map-surface .map-peek:not([data-placed])) {
		position: absolute;
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: var(--map-north-clearance);
	}
	:global(.map-hero[data-map-wide='false'] .map-surface .map-peek) {
		max-width: min(20rem, calc(100% - 1.5rem));
	}
	:global(.map-surface .map-stage-error) {
		z-index: var(--z-map-detail);
	}
</style>
