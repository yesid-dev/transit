<script lang="ts">
	import { setContext, type Snippet } from 'svelte';
	import AboutFigures from '#lib/features/record/AboutFigures.svelte';
	import AboutFiguresWaiting from '#lib/features/home/AboutFiguresWaiting.svelte';
	import { aboutRailContext, type AboutRailContext } from '../shellContext.ts';

	let {
		active = true,
		renderInline = true,
		waiting = false,
		compactPrint = false,
		show = true,
		title = 'About these figures',
	}: {
		active?: boolean;
		renderInline?: boolean;
		waiting?: boolean;
		compactPrint?: boolean;
		show?: boolean;
		title?: string;
	} = $props();

	let cards = $state.raw<{ card: Snippet }[]>([]);
	setContext<AboutRailContext>(aboutRailContext, {
		active: () => active,
		renderInline: () => renderInline,
		register: (card) => {
			const entry = { card };
			cards = [...cards, entry];
			return () => {
				cards = cards.filter((item) => item !== entry);
			};
		},
	});
	const activeCard = $derived(cards.at(-1)?.card);
</script>

<main data-testid="main-column">
	{#if show}
		{#if waiting}
			<AboutFiguresWaiting
				{title}
				fields={[
					{ key: 'period', label: 'Period', text: '8 to 14 Nov 2026' },
					{ key: 'counted', label: 'Counted', text: null, waiting: 2 },
				]}
			/>
		{:else}
			<AboutFigures
				{title}
				{compactPrint}
				fields={[
					{ key: 'period', label: 'Period', text: '8 to 14 Nov 2026' },
					{ key: 'source', label: 'Source', text: 'STM GTFS and real-time feeds.' },
				]}
			/>
		{/if}
	{/if}
</main>
<aside data-testid="right-rail">
	{#if activeCard}
		{@render activeCard()}
	{:else}
		<p data-testid="rail-empty">placeholder</p>
	{/if}
</aside>
