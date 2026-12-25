<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import ConfirmSubject from '#lib/features/record/ConfirmSubject.svelte';
	import AppShell from '../AppShell.svelte';

	let {
		path,
		routeId,
		subject,
	}: {
		path: string;
		routeId?: string | null;
		subject?: ComponentProps<typeof ConfirmSubject>;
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
	url={new URL(`https://transit.example${path}?provider=city-a`)}
	providerId="city-a"
	provider={null}
>
	{#snippet main()}
		{#if subject}
			<ConfirmSubject {...subject} />
		{:else}
			<h1>The next page</h1>
		{/if}
	{/snippet}
	{#snippet footer()}
		<footer><a href="/privacy">Privacy</a></footer>
	{/snippet}
</AppShell>
