<script lang="ts">
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import AppShell from '../AppShell.svelte';
	import SurfaceRailChild from './SurfaceRailChild.svelte';

	// `record` is typed as the ranking's, as the page that lends the controls sees it.
	let { routeId, record }: { routeId: string; record: { selection: { kind: string } } } = $props();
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
	url={new URL(`https://transit.example${routeId}?provider=stm`)}
	providerId="stm"
	provider={null}
>
	{#snippet main()}
		{#if routeId === '/rankings'}
			<SurfaceRailChild {record} />
		{:else}
			<h1>Network</h1>
		{/if}
	{/snippet}
</AppShell>
