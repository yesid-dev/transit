<script lang="ts">
	import { getLocale } from '#lib/i18n/index.ts';
	import FleetSupplyScreen from '#lib/features/fleetSupply/FleetSupplyScreen.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = getLocale();
</script>

<FleetSupplyScreen
	city={data.city}
	provider={data.provider}
	date={data.date}
	step={data.step}
	supply={data.supply}
	{locale}
/>
