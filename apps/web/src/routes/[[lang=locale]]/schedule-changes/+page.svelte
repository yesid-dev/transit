<script lang="ts">
	import { getLocale } from '#lib/i18n/index.ts';
	import ScheduleChangesScreen from '#lib/features/scheduleDiff/ScheduleChangesScreen.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = getLocale();
	const routes = $derived(data.schedule?.routes ?? []);
	const stops = $derived(data.schedule?.stops ?? []);
	const routeDirections = $derived(data.schedule?.route_directions ?? {});
</script>

<ScheduleChangesScreen
	city={data.city}
	provider={data.provider}
	before={data.before}
	after={data.after}
	line={data.line}
	direction={data.direction}
	diff={data.diff}
	{routes}
	{stops}
	{routeDirections}
	{locale}
/>
