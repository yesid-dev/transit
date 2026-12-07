<script lang="ts">
	import type { MapStage } from '#lib/components/map/index.ts';
	import { page } from '$app/state';
	import MapHero from '#lib/features/map/__fixtures__/MapHeroRailHarness.svelte';
	import type { MapSessionLivePort, MapSessionMapPort } from '#lib/features/map/mapSession.ts';

	interface Props {
		stage?: typeof MapStage;
		mapPort?: MapSessionMapPort;
		livePort?: Partial<MapSessionLivePort>;
	}

	let props: Props = $props();
	const isMap = $derived(/^\/(?:fr\/)?map\/?$/u.test(page.url.pathname));
</script>

<main id="main-flow" class:overflow-hidden={isMap} class:h-dvh={isMap} class:min-h-dvh={!isMap}>
	{#if isMap}
		<MapHero {...props} />
	{:else}
		<h1>Lines</h1>
	{/if}
</main>
