<script lang="ts">
	import { page } from '$app/state';
	import { Card } from '@yesid/ui/card';
	import { mapCredit } from '#lib/features/map/mapCredit.ts';
	import { trackMapOpen } from '#lib/site/analytics.ts';
	import { mapCardSeen } from './mapCardSeen.ts';
	import type { MapEntry, MapEntryDrawing } from './mapEntry.ts';
	import type { MapEntryFact } from './mapEntryFacts.ts';
	import MapEntryPicture from './MapEntryPicture.svelte';
	import { frameCentre } from './posterProjection.ts';

	/*
	 * One door to the map beside a picture of the city. Its link covers the card, picture included.
	 * The picture's credit is words, not links: the map itself links both sources.
	 */
	let {
		entry,
		drawing,
		fact = null,
	}: {
		entry: MapEntry;
		/** What the picture shows of a line. A stop is ringed where it is: at the picture's centre. */
		drawing?: MapEntryDrawing;
		/** A reading that takes the static line's place under the title. */
		fact?: MapEntryFact | null;
	} = $props();

	const uid = $props.id();
	const lineId = `${uid}-line`;
	// Kept by address, so new page data for the same city doesn't ask for a failed file again.
	let failedPoster = $state<string | null>(null);
	const picture = $derived(
		entry.picture && !Object.values(entry.picture.posters).some((poster) => poster === failedPoster)
			? entry.picture
			: null,
	);

	const drawn = $derived(
		picture && entry.subject === 'stop' ? { ring: frameCentre(picture.frame) } : drawing,
	);
	// A figure stays on one line with its unit, and a comma after it hugs it.
	const figure = $derived(fact?.number?.replaceAll(' ', '\u00a0'));
	const gap = $derived(!fact?.words || fact.words.startsWith(',') ? '' : ' ');

	const address = $derived(`${page.url.pathname}?${page.data.providerId ?? ''}`);
	const view = $derived(entry.door.view);
	const placement = $derived(entry.placement);

	function open(event: MouseEvent) {
		// A middle click opens a new tab and sends auxclick; so does a right click, which opens nothing.
		if (event.type === 'auxclick' && event.button !== 1) return;
		trackMapOpen(entry.door.view, entry.placement);
	}
</script>

<div
	class="map-entry print:hidden"
	data-slot="map-entry"
	{@attach mapCardSeen({ address, view, placement })}
>
	<Card interactive textSize="inherit" class="gap-0 py-0">
		<div class="layout" class:pictured={entry.picture} class:named={entry.subject !== 'network'}>
			<div class="text">
				<h2>
					<a href={entry.door.href} aria-describedby={lineId} onclick={open} onauxclick={open}
						>{entry.door.title}</a
					>
				</h2>
				{#if fact}
					<p id={lineId} class="line fact">
						{fact.lead}
						{#if figure}<strong>{figure}</strong>{/if}{gap}{fact.words}
					</p>
				{:else}
					<p id={lineId} class="line">{entry.door.staticLine}</p>
				{/if}
			</div>
			{#if entry.picture}
				<!-- A picture that fails leaves its room, and its credit's, so nothing on the page moves. -->
				<p class="credit" style:visibility={picture ? undefined : 'hidden'}>
					<span>{mapCredit.data.label}</span>
					<span>{mapCredit.tiles.label}</span>
				</p>
			{/if}
			{#if picture}
				<div class="picture">
					<MapEntryPicture
						{...picture}
						drawing={drawn}
						onfail={(poster) => (failedPoster = poster)}
					/>
				</div>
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
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		align-content: center;
		min-inline-size: 0;
		padding: 1rem var(--side);
	}
	h2,
	p {
		margin: 0;
	}
	h2 {
		font-size: var(--text-subheading);
		font-weight: 600;
		line-height: 1.5;
	}
	/* The link is at least a finger tall on its own. The extra room is taken back by the margin, so
	   it moves nothing, and the focus ring still hugs the words. */
	a {
		--room: max(0px, (var(--size-tap-min) - 1lh) / 2);
		--room-inline: 0.5rem;
		display: inline-block;
		margin: calc(-1 * var(--room)) calc(-1 * var(--room-inline));
		padding: var(--room) var(--room-inline);
		outline-offset: calc(2px - min(var(--room), var(--room-inline)));
		color: var(--primary);
		text-decoration: underline;
		text-decoration-thickness: 1px;
		text-underline-offset: 0.2em;
	}
	a:hover {
		text-decoration-thickness: 2px;
	}
	a::after {
		content: '';
		position: absolute;
		inset: 0;
		z-index: 1;
	}
	/* Written to fit on one line; a longer one is cut rather than run over the picture. */
	.line {
		margin-block-start: 0.125rem;
		overflow: hidden;
		color: var(--muted-foreground);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* A stop's or a line's sentence has room for two lines, kept whichever sentence is shown, so the
	   card never changes height. Its number comes first, so only a stop's name is ever cut. */
	.named .line {
		--lines: 2;
		display: -webkit-box;
		min-block-size: calc(var(--lines) * 1lh);
		white-space: normal;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: var(--lines);
		line-clamp: var(--lines);
	}
	.fact {
		color: var(--foreground);
	}
	.fact strong {
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.credit {
		display: flex;
		flex-wrap: wrap;
		column-gap: 1rem;
		padding: 0.25rem 1.5rem 0.75rem;
		font-size: var(--text-micro);
		line-height: 1.5;
		color: var(--muted-foreground);
	}
	.picture {
		display: grid;
	}

	/* With a picture: words, then the credit, centred beside a picture as tall as the card, which is
	   8.5rem with its border whatever the words say. */
	.pictured {
		grid-template: 1fr auto auto 1fr / minmax(0, 1fr) min(30%, 16rem);
		min-block-size: 8.25rem;
	}
	.pictured .text {
		grid-area: 2 / 1;
		padding-block-end: 0.25rem;
	}
	.credit {
		grid-area: 3 / 1;
	}
	.picture {
		grid-area: 1 / 2 / -1 / -1;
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
		.picture {
			grid-area: 1 / 2;
		}
		.credit {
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
		.credit {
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
			padding-block-end: 1rem;
		}
		.credit,
		.picture {
			display: none;
		}
	}
	/* Enlarged text on a phone: two lines are kept for either sentence, so the height stays. */
	@container (inline-size < 16rem) {
		.line {
			min-block-size: 2lh;
			overflow: visible;
			text-overflow: clip;
			white-space: normal;
		}
		.named .line {
			--lines: 3;
			overflow: hidden;
		}
	}
</style>
