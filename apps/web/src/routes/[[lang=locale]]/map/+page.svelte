<script module lang="ts">
	import { browser } from '$app/env';
	import { mapStageImports } from '#lib/components/map/mapStageImports.ts';
	import { prefetchCorridorPaths } from '#lib/features/map/corridorMap.ts';
	import { isStretchLayer, mapLayerFor } from '#lib/site/mapFrame.ts';

	// Start fetching the map as soon as the route module arrives. The poster still owns
	// rendering and can catch a failed import through its existing retry flow.
	let prefetchedHero = browser ? import('#lib/features/map/MapHero.svelte') : undefined;
	void prefetchedHero?.catch(() => {});
	function prefetchRecordForParams(params: Pick<URLSearchParams, 'get'>) {
		const initialLayer = mapLayerFor(params);
		if (initialLayer === 'live') return;
		void import('#lib/features/map/MapRecordPanel.svelte').catch(() => {});
		const initialCity = params.get('provider');
		if (
			initialCity &&
			!params.get('line') &&
			(initialLayer === 'corridors' || isStretchLayer(initialLayer))
		) {
			prefetchCorridorPaths(initialCity);
		}
	}

	if (browser) {
		void Promise.all([
			mapStageImports.maplibre(),
			mapStageImports.css(),
			mapStageImports.pmtiles(),
		]).catch(() => {});
		// Only read window.location at module load on direct /map visits; client-side navigations
		// still hold the previous route's URL here and prefetch inside onMount from `page.url`.
		if (window.location.pathname.endsWith('/map')) {
			prefetchRecordForParams(new URLSearchParams(window.location.search));
		}
	}

	function importHero() {
		const prefetched = prefetchedHero;
		prefetchedHero = undefined;
		return prefetched ?? import('#lib/features/map/MapHero.svelte');
	}
</script>

<script lang="ts">
	import { page } from '$app/state';
	import MapProgressive from '#lib/features/map/MapProgressive.svelte';
	import { onMount } from 'svelte';
	import type { PageProps } from './$types';

	let { data }: { data?: PageProps['data'] } = $props();
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
		prefetchRecordForParams((page.shallow?.url ?? page.url).searchParams);
	});
	const record = $derived(
		mounted
			? mapLayerFor((page.shallow?.url ?? page.url).searchParams) !== 'live'
			: (data?.record ?? false),
	);
</script>

<MapProgressive {record} {importHero} />
