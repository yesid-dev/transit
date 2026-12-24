<script lang="ts">
	import type { ComponentProps, Snippet } from 'svelte';
	import type { NetworkFile } from '#lib/schemas/index.ts';
	import type { MapEntry } from '../mapEntry/mapEntry.ts';
	import MapEntryCard from '../mapEntry/MapEntryCard.svelte';
	import { lateVehiclesFact } from '../mapEntry/mapEntryFacts.ts';
	import OverviewIntro from './OverviewIntro.svelte';

	/*
	 * What follows the Overview's title, with or without a record: the introduction, the door to
	 * the map, then the answer cards. The door sits beside the introduction where the cards make two
	 * columns, and between the two elsewhere.
	 */
	let {
		locale,
		cities,
		cityGroups,
		entry,
		network,
		children,
	}: ComponentProps<typeof OverviewIntro> & {
		entry: MapEntry | null;
		/** The Live now card's reading while it is current. */
		network: NetworkFile | null;
		children: Snippet;
	} = $props();

	const fact = $derived(entry?.door.view === 'live' ? lateVehiclesFact(network, locale) : null);
</script>

<div class="overview-content">
	<div class="screen-content" class:with-entry={entry} data-slot="screen-content">
		<OverviewIntro {locale} {cities} {cityGroups} />
		{#if entry}<MapEntryCard {entry} {fact} />{/if}
		{@render children()}
	</div>
</div>

<style>
	.overview-content {
		container: overview / inline-size;
		min-inline-size: 0;
	}
	.screen-content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-card-gap);
		min-inline-size: 0;
	}
	/* Keep the empty second track while the browser parses the first card. */
	.screen-content :global(.overview-cards) {
		grid-template-columns: repeat(auto-fill, minmax(min(var(--min-tile), 100%), 1fr));
	}
	/* The door isn't printed, so paper keeps one column. */
	@media print {
		.overview-content {
			container-type: normal;
		}
	}
	/* Two 22rem cards and their gap. The last row of the opening takes what the door needs, so the
	   introduction keeps its place against the title. Without a door, the opening stays one column. */
	@container overview (inline-size >= 45.5rem) {
		.screen-content.with-entry {
			grid-template: auto 1fr / repeat(2, minmax(0, 1fr));
		}
		.screen-content.with-entry > :global([data-screen-intro]) {
			grid-area: 1 / 1;
		}
		.screen-content.with-entry > :global([data-slot='covered-cities']) {
			grid-area: 2 / 1;
		}
		.screen-content.with-entry > :global([data-slot='map-entry']) {
			grid-area: 1 / 2;
			align-self: start;
		}
		.screen-content.with-entry:has(> :global([data-slot='covered-cities']))
			> :global([data-slot='map-entry']) {
			grid-row-end: span 2;
		}
		.screen-content.with-entry > :global([data-slot='screen-answer']) {
			grid-column: 1 / -1;
		}
		/* The list of cities opens under both columns while its toggle stays in the first. Without
		   ::details-content it opens in the first column. */
		@supports selector(::details-content) {
			.screen-content.with-entry > :global([data-slot='covered-cities']) {
				display: grid;
				grid-template-columns: subgrid;
				grid-column: 1 / -1;
			}
			.screen-content.with-entry > :global([data-slot='covered-cities'][open]) {
				grid-template-rows: subgrid;
				grid-row-end: span 2;
				row-gap: 0;
			}
			.screen-content.with-entry > :global([data-slot='covered-cities'] > summary) {
				grid-column: 1;
				place-self: start;
			}
			.screen-content.with-entry > :global([data-slot='covered-cities']::details-content) {
				grid-area: 2 / 1 / auto / -1;
			}
		}
	}
</style>
