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
	 * Intentional compact layout for the map's desktop sidebar (244 px with a classic scrollbar):
	 * the shared joined grid keeps two equal columns when both fit or drops to one column when the
	 * longest word does not, whereas "Ralentissements" needs more than half the 244 px rail. From
	 * 15em (240 px) up, let each column take at least its longest word and share the rest so the
	 * five layers stay compact in two unequal columns; below 15em (200% text or a narrow phone),
	 * the shared grid takes over and drops cleanly to one column on its own.
	 */
	.record-layer-choice-frame {
		container-type: inline-size;
		inline-size: 100%;
		min-inline-size: 0;
	}
	@container (inline-size >= 15em) {
		/* The frame's scoped class outranks the shared grid's own scoped rules. */
		.record-layer-choice-frame :global(.segmented-choice--joined-grid.record-layer-choice) {
			grid-template-columns: repeat(2, minmax(min-content, 1fr));
		}
		.record-layer-choice-frame
			:global(
				.segmented-choice--joined-grid.record-layer-choice .segmented-choice-segment:nth-child(n)
			) {
			grid-template-columns: auto;
			padding-inline: 0.125rem;
			overflow-wrap: normal;
			word-break: normal;
		}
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
