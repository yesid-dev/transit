<script lang="ts">
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { StateNotice } from '@yesid/ui/feedback';
	import type { MapStageFailure } from '#lib/components/map/MapStage.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { observedSize } from '#lib/utils/observedSize.ts';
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
		hoverPeekPosition: { readonly x: number; readonly y: number } | null;
		feedGap: string | null;
		onPeekWidth: (width: number) => void;
		onPeekHeight: (height: number) => void;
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
		hoverPeekPosition,
		feedGap,
		onPeekWidth,
		onPeekHeight,
		onCloseDetail,
		onDismissHover,
		onOpenRecordDetail,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
</script>

{#snippet mapRetry()}
	<Button type="button" size="sm" class="min-h-11" onclick={() => void mapFailure?.retry()}>
		{copy.mapRetry}
	</Button>
{/snippet}

{#if mapFailure}
	<div class="map-stage-error">
		<StateNotice
			title={copy.mapErrorTitle}
			body={copy.mapErrorBody}
			glyph="!"
			tone="error"
			presentation="card"
			role="alert"
			action={mapRetry}
		/>
	</div>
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
	{#if activeHover}
		<div
			class="map-peek"
			data-slot="map-hover-peek"
			data-placed={hoverPeekPosition ? 'cursor' : undefined}
			data-pinned={activeHover.pinned ? 'true' : undefined}
			style={hoverPeekPosition
				? `transform: translate3d(${hoverPeekPosition.x}px, ${hoverPeekPosition.y}px, 0)`
				: undefined}
			{@attach observedSize('clientWidth', onPeekWidth)}
			{@attach observedSize('clientHeight', onPeekHeight)}
		>
			<Card edge="neutral" class="p-3"
				><MapHoverPeek
					peek={activeHover.peek}
					{locale}
					{feedGap}
					pinned={Boolean(activeHover.pinned)}
					ondismiss={onDismissHover}
					onopendetail={activeHover.pinned && activeHover.peek.kind === 'record'
						? onOpenRecordDetail
						: undefined}
				/></Card
			>
		</div>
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
	.map-peek {
		position: absolute;
		z-index: var(--z-map-detail);
		inset-inline-end: calc(min(20rem, 31%) + 1.5rem);
		inset-block-end: var(--map-north-clearance);
		max-width: min(20rem, 38%);
		pointer-events: none;
	}
	:global(.map-hero[data-map-wide='false']) .map-peek {
		max-width: min(20rem, calc(100% - 1.5rem));
	}
	.map-peek[data-pinned='true'] {
		pointer-events: auto;
	}
	.map-peek[data-placed='cursor'] {
		inset-block-start: 0;
		inset-inline-start: 0;
		inset-inline-end: auto;
		inset-block-end: auto;
		will-change: transform;
	}
	.map-stage-error {
		position: absolute;
		z-index: var(--z-map-detail);
		inset: 0;
		display: grid;
		place-items: center;
	}
</style>
