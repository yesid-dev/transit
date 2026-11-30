<script lang="ts">
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import AppShell from '../AppShell.svelte';
	import MapControlsSheetChild from './MapControlsSheetChild.svelte';

	let { locale = 'en', visible = true }: { locale?: 'en' | 'fr'; visible?: boolean } = $props();
	const navigation = createNavigationLifecycle({
		beforeNavigate: () => {},
		onNavigate: () => {},
		afterNavigate: () => {},
	});
</script>

<AppShell
	{navigation}
	fullViewport
	{locale}
	url={new URL(`https://transit.example${locale === 'fr' ? '/fr' : ''}/map?provider=stm`)}
	providerId="stm"
	provider={null}
>
	{#snippet main()}
		<MapControlsSheetChild {visible} />
	{/snippet}
</AppShell>
