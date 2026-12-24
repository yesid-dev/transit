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
	 * A line's live card, on its own page and on its departures', under an answer that pulls what
	 * follows it closer from 80rem. The route is asked for here and nowhere else, so a page that
	 * shows no card asks for none.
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
		vehicles?: readonly {
			readonly lon: number;
			readonly lat: number;
			readonly status: StatusCode;
		}[];
		fact?: MapEntryFact | null;
	} = $props();

	const project = $derived(cityProjection(page.data.provider));
	const pictured = $derived(entry.picture !== null);
	const route = lineRoute(() => ({ city, line, project: pictured ? project : null }));
	const drawn = $derived(
		entry.picture && project
			? {
					...entry,
					picture: {
						...entry.picture,
						drawing: {
							routes: route(),
							vehicles: vehicles.map((vehicle) => ({
								at: project(vehicle),
								status: vehicle.status,
							})),
						},
					},
				}
			: entry,
	);
</script>

<div class="min-w-0 min-[1280px]:mt-4 print:hidden"><MapEntryCard entry={drawn} {fact} /></div>
