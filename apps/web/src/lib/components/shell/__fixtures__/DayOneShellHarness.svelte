<script lang="ts">
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import AppShell from '../AppShell.svelte';

	let {
		locale = 'en',
		path,
		provider,
	}: { locale?: 'en' | 'fr'; path: string; provider: PublicCity } = $props();
	const navigation = createNavigationLifecycle({
		beforeNavigate: () => {},
		onNavigate: () => {},
		afterNavigate: () => {},
	});
</script>

<AppShell
	{navigation}
	{locale}
	url={new URL(`https://transit.example${path}`)}
	providerId={provider.id}
	{provider}
>
	{#snippet main()}
		<ScreenTitle title="Network" />
	{/snippet}
</AppShell>
