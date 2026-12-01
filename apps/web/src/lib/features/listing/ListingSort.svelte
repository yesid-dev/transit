<script lang="ts">
	import ArrowDown from '@lucide/svelte/icons/arrow-down';
	import ArrowUp from '@lucide/svelte/icons/arrow-up';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Select } from '@yesid/ui/input';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { RecordTableSort } from '../record/RecordDataTable.svelte';

	let {
		locale,
		sort,
	}: {
		locale: Locale;
		sort: RecordTableSort & { choices: NonNullable<RecordTableSort['choices']> };
	} = $props();

	const label = $derived(locale === 'fr' ? 'Trier par' : 'Sort by');
	const reverse = $derived(locale === 'fr' ? 'Inverser l’ordre' : 'Reverse the order');
</script>

<div class="listing-sort" data-slot="listing-sort">
	<div class="sort-row">
		<span class="sort-label" aria-hidden="true">{label}</span>
		<div class="sort-options">
			<SegmentedChoice
				{label}
				options={sort.choices.options}
				value={sort.key}
				onSelect={sort.choices.onSelect}
			/>
		</div>
		<Select
			wrapperClass="sort-select"
			class="font-sans"
			aria-label={label}
			value={sort.key}
			options={sort.choices.options.map((option) => ({ value: option.key, label: option.label }))}
			onchange={(event) => sort.choices.onSelect(event.currentTarget.value)}
		/>
		<Button
			type="button"
			variant="outline"
			class="size-11 shrink-0 p-0"
			aria-label={reverse}
			title={reverse}
			onclick={() => sort.onSort(sort.key)}
		>
			{#if sort.direction === 'asc'}<ArrowUp size={18} aria-hidden="true" />{:else}<ArrowDown
					size={18}
					aria-hidden="true"
				/>{/if}
		</Button>
	</div>
</div>

<style>
	.listing-sort {
		container-type: inline-size;
	}

	.sort-row {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-block-size: 54px;
	}

	.sort-options,
	.sort-label {
		display: none;
	}

	.sort-row :global(.sort-select) {
		flex: 1;
		min-inline-size: 0;
	}

	/* The full translated labels and direction button fit together at this card width. */
	@container (inline-size >= 34rem) {
		.sort-options {
			display: block;
			white-space: nowrap;
		}

		.sort-options :global([data-slot='segmented-choice']) {
			flex-wrap: nowrap;
		}

		.sort-options :global([role='radio']) {
			font-family: var(--font-body);
			white-space: nowrap;
			padding-inline: 0.375rem;
		}

		.sort-row :global(.sort-select) {
			display: none;
		}
	}

	@container (inline-size >= 38rem) {
		.sort-label {
			display: block;
			white-space: nowrap;
		}
	}
</style>
