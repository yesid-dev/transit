<script lang="ts">
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import AppShell from '../AppShell.svelte';
	import SurfaceRailChild from './SurfaceRailChild.svelte';

	// `record` is typed as the page that lends its controls sees it.
	let {
		lender,
		lends = 'rail',
		routeId,
		record,
	}: {
		lender: string;
		lends?: 'rail' | 'extension';
		routeId: string;
		record: { selection: { kind: string } };
	} = $props();
	const navigation = createNavigationLifecycle({
		beforeNavigate: () => {},
		onNavigate: () => {},
		afterNavigate: () => {},
	});
</script>

<AppShell
	{navigation}
	{routeId}
	locale="en"
	url={new URL(`https://transit.example${routeId}?provider=city-a`)}
	providerId="city-a"
	provider={null}
>
	{#snippet main()}
		{#if routeId === lender}
			<SurfaceRailChild {record} {lends} />
		{:else}
			<h1>The next page</h1>
		{/if}
	{/snippet}
</AppShell>
