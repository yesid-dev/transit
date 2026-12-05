<script lang="ts">
	import { RoutePlate } from '@yesid/ui/brand';
	import type { Snippet } from 'svelte';
	import type { RecordTableRow } from './RecordDataTable.svelte';

	let {
		row,
		plates,
		columnCount,
		inlinePlate = false,
		plateOnName = false,
		compact = false,
		detailContent,
	}: {
		row: RecordTableRow;
		plates: boolean;
		columnCount: number;
		inlinePlate?: boolean;
		/** Keep the plate on the name's line at every width, the detail under the name. */
		plateOnName?: boolean;
		/** Size an unplated label column intrinsically so compact IDs never spill past width: 1%. */
		compact?: boolean;
		detailContent?: Snippet;
	} = $props();
	const hasTrack = $derived(plates || !!row.plate || !!row.leadingCode);
</script>

{#snippet contents()}
	{#if hasTrack}
		<span class="plate">
			{#if row.plate}<RoutePlate {...row.plate} />
			{:else if row.leadingCode}<span
					class="font-mono text-sm"
					class:outlined={row.leadingCode.outline}>{row.leadingCode.text}</span
				>{/if}
		</span>
	{/if}
	<span class="name-label">{row.label}</span>
	{#if detailContent || row.detail}
		<span class="detail text-muted-foreground">
			{#if detailContent}{@render detailContent()}{:else}{row.detail}{/if}
		</span>
	{/if}
{/snippet}

{#if row.href}
	<a
		class="name-cell"
		class:with-plate={hasTrack}
		class:inline-plate={inlinePlate}
		class:plate-on-name={plateOnName}
		class:compact
		class:schedule-only={row.plate?.scheduleOnly}
		data-many-columns={columnCount > 2 || undefined}
		href={row.href}
	>
		{@render contents()}
	</a>
{:else}
	<div
		class="name-cell"
		class:with-plate={hasTrack}
		class:inline-plate={inlinePlate}
		class:plate-on-name={plateOnName}
		class:compact
		data-many-columns={columnCount > 2 || undefined}
	>
		{@render contents()}
	</div>
{/if}

<style>
	.name-cell {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-content: center;
		column-gap: calc(var(--space-card-gap) / 2);
	}
	.name-cell.compact:not(.with-plate) {
		grid-template-columns: max-content;
	}
	.with-plate {
		grid-template-columns: 3.75em minmax(0, 1fr);
	}
	.with-plate:not([data-many-columns]) {
		grid-template-columns: minmax(min-content, min(3.75em, 31%)) minmax(0, 1fr);
	}
	.plate {
		grid-column: 1;
		grid-row: 1 / span 2;
		align-self: center;
	}
	.name-cell:not([data-many-columns]) .plate {
		align-self: start;
		white-space: nowrap;
	}
	.outlined {
		display: inline-block;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		padding-inline: 0.25em;
	}
	.name-label,
	.detail {
		grid-column: -2;
		min-inline-size: 0;
		overflow-wrap: normal;
	}
	.name-cell:not([data-many-columns]) .detail {
		font-size: var(--text-small);
		font-weight: 400;
		line-height: 1.35;
	}
	@container (inline-size <= 18rem) {
		.name-cell.with-plate[data-many-columns] {
			grid-template-columns: minmax(0, 1fr);
		}
		.name-cell.with-plate[data-many-columns] .plate {
			grid-row: 1;
		}
	}
	@container (28rem < inline-size <= 46rem) {
		.name-cell.with-plate[data-many-columns]:not(.schedule-only) {
			grid-template-columns: minmax(min-content, 1fr);
		}
		.name-cell.with-plate[data-many-columns]:not(.schedule-only) .plate {
			grid-row: 1;
		}
		.name-cell.with-plate[data-many-columns]:not(.schedule-only) :is(.name-label, .detail) {
			font-size: var(--text-caption);
		}
	}
	@media (max-width: 40rem) {
		.name-cell[data-many-columns] .plate {
			grid-row: 1;
		}
		.name-cell[data-many-columns] .detail {
			grid-column: 1 / -1;
		}
		.schedule-only[data-many-columns] {
			grid-template-columns: minmax(0, 1fr);
		}
	}
	.name-cell.with-plate.inline-plate {
		grid-template-columns: 3.75em minmax(0, 1fr);
		column-gap: calc(var(--space-card-gap) / 2);
	}
	.name-cell.with-plate.inline-plate .plate {
		grid-row: 1 / span 2;
		align-self: center;
	}
	@media (max-width: 40rem) {
		.name-cell.with-plate.inline-plate {
			grid-template-columns: max-content minmax(0, 1fr);
			column-gap: 0.375em;
			row-gap: 0.25rem;
		}
		.name-cell.with-plate.inline-plate .plate {
			grid-row: 1;
			align-self: center;
		}
		.name-cell.with-plate.inline-plate .detail {
			grid-column: 1 / -1;
		}
		.name-cell.with-plate.inline-plate .name-label {
			font-size: var(--text-caption);
			letter-spacing: var(--tracking-tight);
		}
	}
	/* After every width rule above, so it wins at each width. */
	.name-cell.with-plate.plate-on-name:not(.schedule-only) {
		grid-template-columns: minmax(min-content, 3.75em) minmax(0, 1fr);
		align-items: baseline;
	}
	.name-cell.with-plate.plate-on-name:not(.schedule-only) .plate {
		grid-row: 1;
		align-self: baseline;
	}
	.name-cell.with-plate.plate-on-name:not(.schedule-only) .name-label {
		grid-row: 1;
	}
	.name-cell.with-plate.plate-on-name:not(.schedule-only) .detail {
		grid-column: 2;
	}
	/* A short name (a vehicle number) is still a whole touch target: the column grows to it. */
	a.name-cell {
		min-block-size: var(--size-tap-min);
		min-inline-size: var(--size-tap-min);
	}
	a .name-label {
		color: var(--primary);
		text-decoration: underline;
	}
	a.name-cell:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}
</style>
