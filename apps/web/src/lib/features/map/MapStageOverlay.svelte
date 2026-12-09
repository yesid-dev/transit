<script lang="ts">
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { LoadingSpinner } from '@yesid/ui/dashboard';
	import { StateNotice } from '@yesid/ui/feedback';
	import type { FloatingRect } from '@yesid/ui/tooltip';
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
		/** Marks the on-map Record status as actively loading so a calm spinner paints beside it. */
		recordStatusBusy?: boolean;
		/** Calm on-map loading notice for Live / city-switch transitions on mobile. */
		mapLoading?: string | null;
		/** Asks the Record again from the phone map once retries are spent. */
		onRecordRetry?: () => void;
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
		recordStatusBusy = false,
		mapLoading = null,
		onRecordRetry,
		onCloseDetail,
		onDismissHover,
		onOpenRecordDetail,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	let overflowing = $state(false);
</script>

{#snippet retryMapAction()}
	<Button
		type="button"
		size="sm"
		class="min-h-11 min-w-11"
		onclick={() => void mapFailure?.retry()}
	>
		{copy.mapRetry}
	</Button>
{/snippet}

{#if mapFailure}
	<div class="map-stage-overlay map-stage-error" data-slot="map-stage-overlay" data-state="error">
		<Card edge="neutral" textSize="inherit" class="map-stage-overlay-card gap-3 p-4">
			<StateNotice
				title={copy.mapErrorTitle}
				body={copy.mapErrorBody}
				glyph="!"
				tone="error"
				presentation="frameless"
				role="alert"
				action={retryMapAction}
			/>
		</Card>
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
	{#if isRecordLayer && recordStatus}
		<div
			class="map-record-status"
			data-slot="map-record-status"
			data-busy={recordStatusBusy ? 'true' : undefined}
			data-with-retry={onRecordRetry ? '' : undefined}
		>
			<!-- The words scroll when very large text fills the notice; the button always shows. -->
			<p
				role="status"
				aria-live="polite"
				data-overflowing={overflowing || undefined}
				{@attach (element) => {
					// Measured again when the words change or the button comes or goes.
					void recordStatus;
					void recordStatusBusy;
					void onRecordRetry;
					const measure = () => (overflowing = element.scrollHeight > element.clientHeight + 1);
					measure();
					if (typeof ResizeObserver === 'undefined') return;
					const observer = new ResizeObserver(measure);
					observer.observe(element);
					if (element.parentElement) observer.observe(element.parentElement);
					return () => observer.disconnect();
				}}
			>
				{#if recordStatusBusy}
					<LoadingSpinner />
				{/if}
				<span>{recordStatus}</span>
			</p>
			{#if onRecordRetry}
				<Button
					variant="outline"
					size="sm"
					class="map-record-retry min-h-(--size-tap-min)"
					onclick={onRecordRetry}>{tr('Try again', 'Réessayer')}</Button
				>
			{/if}
		</div>
	{:else if mapLoading}
		<div class="map-record-status" data-slot="map-loading-status" data-busy="true">
			<p role="status" aria-live="polite">
				<LoadingSpinner />
				<span>{mapLoading}</span>
			</p>
		</div>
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
	.map-stage-overlay {
		position: absolute;
		inset: 0;
		z-index: var(--z-map-detail);
		display: grid;
		place-items: center;
		padding: 1rem;
		pointer-events: none;
	}
	.map-stage-overlay :global(.map-stage-overlay-card) {
		pointer-events: auto;
		inline-size: min(var(--measure-notice), 100%);
		max-inline-size: 100%;
		box-shadow: var(--shadow-card);
	}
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
		/* Spacing is capped in pixels, as in the mobile dock, so large text keeps its room. */
		--record-status-gap: min(0.5rem, 8px);
		display: grid;
		grid-template-rows: minmax(0, 1fr);
		justify-items: center;
		gap: var(--record-status-gap);
		position: absolute;
		z-index: var(--z-map-overlay);
		/* Centred in the open map band between the top chrome and bottom dock. */
		inset-block: calc(var(--map-frame-top, 0px) + var(--record-status-gap))
			calc(var(--map-peek-bottom, 0.75rem) + var(--map-peek-height, 0px) + var(--record-status-gap));
		inset-inline: min(0.75rem, 12px);
		inline-size: fit-content;
		block-size: fit-content;
		/* Never taller than the band: very large text scrolls inside the words instead. */
		max-block-size: calc(
			100% - var(--map-frame-top, 0px) - var(--map-peek-bottom, 0.75rem) -
				var(--map-peek-height, 0px) - 2 * var(--record-status-gap)
		);
		max-inline-size: min(var(--measure-lede), calc(100% - 2 * min(0.75rem, 12px)));
		margin: auto;
		/* Only the words scroll; the button is never clipped, even when the band is shorter
		   than the button itself (a landscape phone at very large text). */
		overflow: visible;
		padding: 0.5625rem min(1rem, 16px);
		text-align: center;
		font-size: var(--text-caption);
		font-weight: 500;
		line-height: 1.4;
		color: var(--foreground);
		background: color-mix(in srgb, var(--card) 92%, transparent);
		border: 1px solid color-mix(in srgb, var(--border-strong, var(--border)) 45%, var(--border));
		border-radius: 1.125rem;
		box-shadow:
			0 8px 24px rgb(0 0 0 / 0.24),
			0 1px 2px rgb(0 0 0 / 0.14);
		-webkit-backdrop-filter: blur(var(--glass-blur-sm));
		backdrop-filter: blur(var(--glass-blur-sm));
		pointer-events: none;
	}
	:global(:is([data-theme='light'], .theme-light)) .map-record-status {
		box-shadow:
			0 8px 24px rgb(19 25 35 / 0.12),
			0 1px 2px rgb(19 25 35 / 0.08);
	}
	.map-record-status p {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		gap: 0.5rem;
		min-block-size: 0;
		max-block-size: 100%;
		overflow-y: auto;
		overscroll-behavior: contain;
		margin: 0;
		/* Long words hyphenate rather than break anywhere on a narrow phone at large text. */
		hyphens: auto;
	}
	.map-record-status p :global([data-slot='loading-spinner']) {
		flex-shrink: 0;
	}
	/* A short landscape phone puts the zoom buttons in a row at the top right: the notice keeps
	   to their left, with its words and button side by side. */
	@media (orientation: landscape) and (max-height: 32rem) {
		.map-record-status {
			grid-template-rows: minmax(0, 1fr);
			grid-template-columns: minmax(0, 1fr);
			align-items: center;
			/* Three buttons, their two gaps and their gutter, which all follow the text size. */
			inset-inline-end: calc(3 * var(--size-tap-min) + 1.75rem + var(--record-status-gap));
			text-align: start;
		}
	}
	/* A second track, and its gap, only when the button is there: the waiting notice keeps even
	   padding on every side. */
	.map-record-status[data-with-retry] {
		grid-template-rows: minmax(0, 1fr) auto;
	}
	@media (orientation: landscape) and (max-height: 32rem) {
		.map-record-status[data-with-retry] {
			grid-template-rows: minmax(0, 1fr);
			grid-template-columns: minmax(0, 1fr) auto;
		}
	}
	/* Only the button takes taps, so the map stays draggable around the notice; when very large
	   text makes the words scroll, they take touches so they can be read to the end. */
	.map-record-status :global(.map-record-retry),
	.map-record-status p[data-overflowing] {
		pointer-events: auto;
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
</style>
