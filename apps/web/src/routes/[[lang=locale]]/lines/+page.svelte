<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { getLocale } from '#lib/i18n/index.ts';
	import LinesRecordFinder from '#lib/features/lines/LinesRecordFinder.svelte';
	import LinesScheduleFinder from '#lib/features/lines/LinesScheduleFinder.svelte';
	import {
		firstLineSort,
		lineSort,
		lineSortKeys,
		type LineSort,
	} from '#lib/features/lines/linesRecord.ts';
	import { recoverReadings } from '#lib/features/record/recordRecovery.svelte.ts';
	import { parseFrameRouteType, resolveCityRouteType } from '#lib/site/frameState.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = getLocale();
	const url = $derived(new URL(page.shallow?.url.href ?? page.url.href));
	const routeType = $derived(
		resolveCityRouteType(parseFrameRouteType(url.searchParams.get('route_type')), data.routeTypes),
	);
	const routes = $derived(
		routeType === undefined
			? (data.schedule?.routes ?? [])
			: (data.schedule?.routes ?? []).filter((route) => route.type === routeType),
	);
	const sort = $derived(page.shallow ? lineSort(url.searchParams) : data.sort);
	const readings = recoverReadings(
		() => data.finderRecord,
		({ period: { from, to }, city }) => ({
			screen: 'lines',
			from,
			to,
			city,
			page: url.searchParams.toString() || undefined,
		}),
	);
	const record = $derived(readings());

	function setSort(key: string, toggle: boolean) {
		const choice = lineSortKeys.find((option) => option === key);
		if (!choice) return;
		const target: LineSort =
			toggle && sort.key === choice
				? { key: choice, direction: sort.direction === 'asc' ? 'desc' : 'asc' }
				: firstLineSort(choice);
		if (sort.key === target.key && sort.direction === target.direction) return;
		const next = new URL(url);
		next.searchParams.set('sort', target.key);
		next.searchParams.set('direction', target.direction);
		void goto(next, { shallow: true, state: page.state });
	}

	function setQuery(text: string, replace: boolean) {
		const next = new URL(url);
		if (text.trim()) next.searchParams.set('q', text.trim());
		else next.searchParams.delete('q');
		if (next.href === url.href) return;
		void goto(next, { shallow: true, replace, state: page.state });
	}
</script>

{#if record}
	<LinesRecordFinder
		{locale}
		{url}
		{sort}
		{setSort}
		{setQuery}
		{record}
		{routes}
		provider={data.provider}
	/>
{:else}
	<!-- No record period yet, as on a city's first capture day: the timetable's lines alone. -->
	<LinesScheduleFinder {locale} {url} {routes} provider={data.provider} {setQuery} />
{/if}
