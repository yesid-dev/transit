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
	 * Two columns, each at least as wide as its longest word, sharing the rest equally: labels wrap
	 * only between words, and a font that sets "Ralentissements" wider widens its column instead of
	 * breaking the word. The inherited `word-break: break-word` would shrink a word's min-content
	 * to one letter, so it is reset here. Two columns need about 191 px (116 + 4 for the longest
	 * word, 66 + 5 for the other column's), well under the 15em (240 px) breakpoint, which a Windows
	 * desktop rail with a classic scrollbar (244 px) clears. Below 15em (200% text, a 320 px phone)
	 * each choice takes its own row.
	 */
	.record-layer-choice-frame {
		container-type: inline-size;
		inline-size: 100%;
		min-inline-size: 0;
	}
	/* The frame's scoped class outranks the shared grid's own scoped rules. */
	.record-layer-choice-frame :global(.segmented-choice--joined-grid.record-layer-choice) {
		grid-template-columns: repeat(2, minmax(min-content, 1fr));
	}
	.record-layer-choice-frame
		:global(
			.segmented-choice--joined-grid.record-layer-choice .segmented-choice-segment:nth-child(n)
		) {
		padding-inline: 0.125rem;
		overflow-wrap: normal;
		word-break: normal;
	}
	/*
	 * One column: the second-column edge goes, and every row after the first gets the line above it,
	 * drawn as a real border so forced colours keep it. Temporary, until yesid.design v0.73.4
	 * (yesid-dev/yesid.design#467) gives the shared grid its one-column fallback: the bump that
	 * adopts it removes this container block, its divider allowance in
	 * tools/record-divider-allowlist.json, and the five-choice span rule below.
	 */
	@container (inline-size < 15em) {
		.record-layer-choice-frame :global(.segmented-choice--joined-grid.record-layer-choice) {
			grid-template-columns: minmax(0, 1fr);
		}
		.record-layer-choice-frame
			:global(
				.segmented-choice--joined-grid.record-layer-choice .segmented-choice-segment:nth-child(n)
			) {
			border-inline-start: 0;
			/* One column can be narrower than a word at 200% text: break it rather than clip it. */
			overflow-wrap: anywhere;
		}
		.record-layer-choice-frame
			:global(
				.segmented-choice--joined-grid.record-layer-choice
					.segmented-choice-segment:nth-child(n + 2)
			) {
			border-block-start: 1px solid var(--border);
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
