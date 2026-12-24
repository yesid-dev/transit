<script lang="ts">
	import { Card } from '@yesid/ui/card';
	import { mapCredit } from '#lib/features/map/mapCredit.ts';
	import { trackMapOpen } from '#lib/site/analytics.ts';
	import type { MapEntry, MapEntryDoor, MapEntryPicture as Picture } from './mapEntry.ts';
	import type { MapEntryFact } from './mapEntryFacts.ts';
	import MapEntryPicture from './MapEntryPicture.svelte';

	/*
	 * One or two doors to the map beside a picture of the city. The first door's link covers the
	 * card, picture included; the second door and the credit stay above it.
	 */
	let {
		entry,
		fact = null,
	}: {
		entry: MapEntry;
		/** A live reading that takes the static line's place under the first door. */
		fact?: MapEntryFact | null;
	} = $props();

	const uid = $props.id();
	const lineId = `${uid}-line`;
	const first = $derived(entry.doors[0]);
	const second = $derived(entry.doors[1]);
	let failedPicture = $state.raw<Picture | null>(null);
	const pictureFailed = $derived(entry.picture === failedPicture);

	function open(event: MouseEvent, { view }: MapEntryDoor) {
		// A middle click opens a new tab and sends auxclick; so does a right click, which opens nothing.
		if (event.type === 'auxclick' && event.button !== 1) return;
		trackMapOpen(view, entry.placement);
	}
</script>

{#snippet door(target: MapEntryDoor, describedBy?: string)}
	<a
		class="target"
		href={target.href}
		aria-describedby={describedBy}
		onclick={(event) => open(event, target)}
		onauxclick={(event) => open(event, target)}>{target.title}</a
	>
{/snippet}

<div class="map-entry print:hidden" data-slot="map-entry">
	<Card interactive textSize="inherit" class="gap-0 py-0">
		<div class="layout" class:pictured={entry.picture} class:picture-failed={pictureFailed}>
			<div class="text">
				<div class="door first">
					<h2>{@render door(first, lineId)}</h2>
					{#if fact}
						<p id={lineId} class="line fact">
							{#if fact.number}<strong>{fact.number}</strong>{/if}
							{fact.words}
						</p>
					{:else}
						<p id={lineId} class="line">{first.staticLine}</p>
					{/if}
				</div>
				{#if second}<p class="door second">{@render door(second)}</p>{/if}
			</div>
			{#if entry.picture}
				<figure>
					{#if !pictureFailed}
						<MapEntryPicture {...entry.picture} onfail={() => (failedPicture = entry.picture)} />
					{/if}
					<figcaption>
						{#each [mapCredit.data, mapCredit.tiles] as { href, label } (href)}
							<a class="target" {href}>{label}</a>
						{/each}
					</figcaption>
				</figure>
			{/if}
		</div>
	</Card>
</div>

<style>
	.map-entry {
		container-type: inline-size;
		min-inline-size: 0;
	}
	.layout {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
	}
	.text {
		--side: 1.5rem;
		min-inline-size: 0;
		padding: 0.75rem var(--side);
	}
	.door {
		display: flex;
		flex-direction: column;
		align-items: flex-start;
		justify-content: center;
		min-block-size: var(--size-tap-min);
		padding-block: 0.25rem;
	}
	h2,
	p,
	figure {
		margin: 0;
	}
	h2 {
		font-size: var(--text-subheading);
		font-weight: 600;
		line-height: 1.5;
	}
	/* Each link is at least a finger tall on its own. The extra room is taken back by the margin, so
	   it moves nothing, and the focus ring still hugs the words. */
	.target {
		--room: max(0px, (var(--size-tap-min) - 1lh) / 2);
		--room-inline: 0.5rem;
		display: inline-block;
		margin: calc(-1 * var(--room)) calc(-1 * var(--room-inline));
		padding: var(--room) var(--room-inline);
		outline-offset: calc(2px - min(var(--room), var(--room-inline)));
	}
	.door .target {
		color: var(--primary);
		text-decoration: underline;
		text-decoration-thickness: 1px;
		text-underline-offset: 0.2em;
	}
	.door .target:hover {
		text-decoration-thickness: 2px;
	}
	.door .target::after {
		content: '';
		position: absolute;
		inset: 0;
		z-index: 1;
	}
	.second {
		position: relative;
		z-index: 3;
	}
	.line {
		margin-block-start: 0.125rem;
		color: var(--muted-foreground);
		white-space: nowrap;
	}
	.fact {
		color: var(--foreground);
	}
	.fact strong {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	figcaption {
		position: relative;
		z-index: 2;
		display: flex;
		flex-wrap: wrap;
		column-gap: 1rem;
		padding: 0.25rem 1.5rem 0.75rem;
		font-size: var(--text-micro);
		line-height: 1.5;
		color: var(--muted-foreground);
	}
	figcaption .target {
		color: inherit;
		text-decoration: none;
	}
	figcaption .target:hover {
		text-decoration: underline;
	}

	/* With a picture: words, then the credit, centred beside a picture as tall as the card. */
	.pictured {
		grid-template: 1fr auto auto 1fr / minmax(0, 1fr) min(30%, 16rem);
		min-block-size: 8.5rem;
	}
	.pictured .text {
		grid-area: 2 / 1;
		padding-block-end: 0;
	}
	figure {
		display: grid;
		grid-area: 1 / 1 / -1 / -1;
		grid-template: subgrid / subgrid;
	}
	figure > :global([aria-hidden]) {
		grid-area: 1 / 2 / -1 / -1;
	}
	figcaption {
		grid-area: 3 / 1;
	}
	@container (inline-size >= 48rem) {
		.pictured {
			grid-template-columns: minmax(0, 1fr) min(42%, 24rem);
		}
	}
	@container (inline-size < 34rem) {
		.pictured {
			grid-template: 1fr auto / minmax(0, 1fr) 7.5rem;
		}
		.pictured .text {
			grid-area: 1 / 1;
		}
		figure > :global([aria-hidden]) {
			grid-area: 1 / 2;
		}
		figcaption {
			grid-area: 2 / 1 / auto / -1;
			padding: 0.375rem 1rem 0.5rem;
		}
		.text {
			--side: 1rem;
		}
		.line {
			font-size: var(--text-small);
			line-height: 1.4;
		}
	}
	@container (inline-size < 23rem) {
		.pictured {
			grid-template-columns: minmax(0, 1fr) 6rem;
		}
		.text {
			--side: 0.75rem;
		}
		figcaption {
			padding-inline: 0.75rem;
		}
	}
	/* Words only: no picture, no credit. */
	@container (inline-size < 20rem) {
		.pictured {
			display: block;
			min-block-size: 0;
		}
		.pictured .text {
			padding-block-end: 0.75rem;
		}
		figure {
			display: none;
		}
	}
	/* Enlarged text on a phone: two lines are kept for either sentence, so the height stays. */
	@container (inline-size < 16rem) {
		.line {
			min-block-size: 2lh;
			white-space: normal;
		}
	}
	/* A picture that fails leaves the words. The card was already on screen, so its height stays. */
	.picture-failed.pictured {
		grid-template-columns: minmax(0, 1fr) 0;
	}
	.picture-failed figcaption {
		visibility: hidden;
	}
</style>
