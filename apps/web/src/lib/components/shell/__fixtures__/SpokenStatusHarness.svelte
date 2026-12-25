<script lang="ts">
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import AppShell from '../AppShell.svelte';
	import RecoveredReading from './RecoveredReading.svelte';

	let { path, errorPage = false }: { path: string; errorPage?: boolean } = $props();
	const navigation = createNavigationLifecycle({
		beforeNavigate: () => {},
		onNavigate: () => {},
		afterNavigate: () => {},
	});
</script>

<AppShell
	{navigation}
	locale="en"
	url={new URL(`https://transit.example${path}`)}
	providerId="city-a"
	provider={null}
	{errorPage}
>
	{#snippet main()}
		{#if errorPage}<h1>Not found</h1>{:else}<RecoveredReading />{/if}
	{/snippet}
</AppShell>
