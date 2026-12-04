<script lang="ts">
	import { getLocale } from '#lib/i18n/index.ts';
	import BlockExplorerScreen from '#lib/features/blocks/BlockExplorerScreen.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = getLocale();
	const routes = $derived(data.schedule?.routes ?? []);
</script>

<BlockExplorerScreen
	city={data.city}
	provider={data.provider}
	date={data.date}
	mode={data.mode}
	block={data.block}
	vehicle={data.vehicle}
	line={data.line}
	invalidSelector={data.invalidSelector}
	shifts={data.shifts}
	{routes}
	{locale}
/>
