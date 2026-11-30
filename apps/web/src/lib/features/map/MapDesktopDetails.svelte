<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		showHead: boolean;
		title: string;
		city: string;
		recordNotice: string | null | undefined;
		content: Snippet;
	}

	let { showHead, title, city, recordNotice, content }: Props = $props();

	function splitTail(text: string): { head: string; tail: string } {
		const clean = text.replace(/\.$/, '');
		const match = /^([\s\S]*\s)(\S+)$/.exec(clean);
		return match ? { head: match[1], tail: match[2] } : { head: '', tail: clean };
	}
	const titleParts = $derived(splitTail(title));

	let detailsScrollMore = $state(false);
	function observeDetailsScroll(node: HTMLElement) {
		const scroller = node.closest<HTMLElement>('[data-slot="map-details"]');
		if (!scroller) {
			detailsScrollMore = false;
			return;
		}
		const update = () => {
			detailsScrollMore = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 2;
		};
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(scroller);
		observer?.observe(node);
		scroller.addEventListener('scroll', update, { passive: true });
		update();
		return () => {
			observer?.disconnect();
			scroller.removeEventListener('scroll', update);
			detailsScrollMore = false;
		};
	}
</script>

<div
	class="map-details-body grid grid-cols-1 gap-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
	data-details-scroll-more={detailsScrollMore ? 'true' : undefined}
	{@attach observeDetailsScroll}
>
	{#if showHead}
		<div class="map-head">
			<div class="grid gap-1">
				<!-- The page heading itself comes before the map in reading order (see mapContent). -->
				<p aria-hidden="true" data-slot="map-title" class="text-xl font-bold">
					{titleParts.head}<span class="map-title-tail"
						>{titleParts.tail}<span
							data-slot="map-title-dot"
							class="map-title-dot"
							aria-hidden="true">.</span
						></span
					>
				</p>
				<p class="text-sm text-muted-foreground">{city}</p>
				{#if recordNotice}<p data-slot="record-start-notice">{recordNotice}</p>{/if}
			</div>
		</div>
	{/if}
	{@render content()}
	{#if detailsScrollMore}
		<div class="map-details-scroll-cue" aria-hidden="true">
			<div class="map-details-scroll-fade" data-slot="map-details-scroll-cue">
				<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
					<path
						d="M2.5 4.5 6 8l3.5-3.5"
						fill="none"
						stroke="currentColor"
						stroke-width="1.5"
						stroke-linecap="round"
						stroke-linejoin="round"
					/>
				</svg>
			</div>
		</div>
	{/if}
</div>

<style>
	.map-title-tail {
		white-space: nowrap;
	}
	.map-title-dot {
		color: var(--primary);
	}
	.map-details-scroll-cue {
		position: sticky;
		inset-block-end: -1rem;
		block-size: 0;
		margin-block-start: -0.75rem;
		overflow: visible;
		pointer-events: none;
		z-index: 2;
	}
	.map-details-scroll-fade {
		position: absolute;
		inset-inline: -0.95rem;
		inset-block-end: 0;
		block-size: 2.75rem;
		display: flex;
		align-items: flex-end;
		justify-content: center;
		padding-block-end: 0.25rem;
		background: linear-gradient(to bottom, transparent, var(--surface-2) 82%);
		color: var(--muted-foreground);
	}
</style>
