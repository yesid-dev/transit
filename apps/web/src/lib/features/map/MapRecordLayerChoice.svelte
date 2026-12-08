<script lang="ts">
	import { SegmentedChoice } from '@yesid/ui/brand';
	import SwitchRow from '#lib/components/shared/SwitchRow.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { MapRecordLayerChoice } from './mapFilterController.svelte';
	import { recordLayerTitle } from './mapLegend';
	import type { RecordMapLayer } from './recordMap';

	interface Props {
		layer: RecordMapLayer;
		options: readonly { readonly key: MapRecordLayerChoice; readonly label: string }[];
		threeD: boolean;
		disabled: boolean;
		locale: Locale;
		onSelectLayer: (layer: MapRecordLayerChoice) => void;
		onToggleThreeD: () => void;
	}

	let { layer, options, threeD, disabled, locale, onSelectLayer, onToggleThreeD }: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
</script>

{#if layer !== 'live'}
	<div class="record-layer-choice-frame">
		<SegmentedChoice
			class="record-layer-choice"
			{options}
			value={layer}
			label={tr('Layer', 'Couche')}
			onSelect={onSelectLayer}
			variant="joined-grid"
		/>
	</div>
	<p class="record-layer-title text-sm text-muted-foreground" data-record-layer-title>
		{recordLayerTitle(layer, locale)}
	</p>
	<SwitchRow
		type="button"
		class="w-full min-h-11 justify-between"
		checked={threeD}
		{disabled}
		onclick={onToggleThreeD}
	>
		{tr('3D view', 'Vue 3D')}
	</SwitchRow>
{/if}

<style>
	/* The desktop rail shows the legend, titled with the same words, right under the choice. */
	:global([data-frame-controls='desktop']) .record-layer-title {
		display: none;
	}
	/*
	 * Two equal columns while the longest layer word fits in one ("Ralentissements" is about
	 * 15.5em across two columns at the rail's text size); below that, one choice per row. The
	 * frame is the query container, so 200% text or a 320 px phone falls back to one column.
	 */
	.record-layer-choice-frame {
		container-type: inline-size;
		inline-size: 100%;
		min-inline-size: 0;
	}
	/* The frame's scoped class outranks the shared grid's own scoped rules. */
	.record-layer-choice-frame
		:global(
			.segmented-choice--joined-grid.record-layer-choice .segmented-choice-segment:nth-child(n)
		) {
		padding-inline: 0.25rem;
	}
	/* One column: the two-column edges give way to a 1 px gap that shows the grid's line colour. */
	@container (inline-size < 15.5em) {
		.record-layer-choice-frame :global(.segmented-choice--joined-grid.record-layer-choice) {
			grid-template-columns: minmax(0, 1fr);
			gap: 1px;
			background: var(--border);
		}
		.record-layer-choice-frame
			:global(
				.segmented-choice--joined-grid.record-layer-choice .segmented-choice-segment:nth-child(n)
			) {
			border: 0;
		}
		.record-layer-choice-frame
			:global(
				.segmented-choice--joined-grid.record-layer-choice
					.segmented-choice-segment:not(.segmented-choice-segment--active)
			) {
			background-color: color-mix(in srgb, var(--primary) 6%, var(--card));
		}
	}
	:global(.record-layer-choice[data-segment-count='5'] .segmented-choice-segment:last-child) {
		grid-column: 1 / -1;
	}
	:global([data-frame-controls='desktop'] .record-layer-choice) {
		grid-auto-rows: minmax(var(--size-tap-min), auto);
	}
	:global([data-frame-controls='desktop'] .record-layer-choice .segmented-choice-segment) {
		min-height: var(--size-tap-min);
		padding-block: 0.25rem;
	}
	@media (max-height: 58rem) {
		:global([data-frame-controls='desktop'] .controls-rail__body:has(.record-layer-choice)) {
			gap: 0.375rem;
		}
	}
	@media (max-height: 52rem) {
		:global([data-frame-controls='desktop'] .controls-rail__body:has(.record-layer-choice)) {
			gap: 0.25rem;
		}
	}
</style>
