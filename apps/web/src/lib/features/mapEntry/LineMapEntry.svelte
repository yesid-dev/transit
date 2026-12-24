<script lang="ts">
	import { page } from '$app/state';
	import type { CityId } from '#lib/engine/cityId.ts';
	import type { StatusCode } from '#lib/schemas/index.ts';
	import { lineRoute } from './lineRoute.svelte.ts';
	import type { MapEntry } from './mapEntry.ts';
	import MapEntryCard from './MapEntryCard.svelte';
	import type { MapEntryFact } from './mapEntryFacts.ts';
	import { cityProjection } from './posterProjection.ts';

	/*
	 * A line's live card, on its own page and on its departures', spaced for the answer above it. Only
	 * this asks for the route, so a page that shows no card asks for none.
	 */
	let {
		entry,
		city,
		line,
		vehicles = [],
		fact = null,
	}: {
		entry: MapEntry;
		city: CityId;
		line: string;
		vehicles?: readonly { lon: number; lat: number; status: StatusCode }[];
		fact?: MapEntryFact | null;
	} = $props();

	const project = $derived(cityProjection(page.data.provider));
	const pictured = $derived(entry.picture !== null);
	const route = lineRoute(() => ({ city, line, project: pictured ? project : null }));
	const drawing = $derived(
		entry.picture && project
			? { routes: route(), vehicles: vehicles.map((v) => ({ at: project(v), status: v.status })) }
			: undefined,
	);
</script>

<div class="min-w-0 min-[1280px]:mt-4 print:hidden"><MapEntryCard {entry} {drawing} {fact} /></div>
