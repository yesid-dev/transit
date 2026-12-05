<script lang="ts">
	import type { Locale } from '#lib/i18n/index.ts';
	import { CITY_SEARCH_FROM, isProvince } from '#lib/site/cityChoices.ts';
	import { cityList } from '#lib/site/presenter.ts';
	import { overviewCopy } from './overviewRecord.copy.ts';

	/** The picker's province groups, read for their city names only. */
	type CoveredGroup = {
		readonly key: string;
		readonly name: string;
		readonly choices: readonly { readonly city: string }[];
	};

	/*
	 * What Transit is and which cities it covers. A short catalog is named in the sentence. From
	 * the size where the header offers a searchable picker, the sentence counts the cities and a
	 * native disclosure lists every one, under its province when the catalog declares them. The
	 * disclosure and its two labels need no script, so they work before the page hydrates.
	 */
	let {
		locale,
		cities = [],
		cityGroups,
	}: {
		locale: Locale;
		cities?: readonly string[];
		cityGroups?: readonly CoveredGroup[];
	} = $props();

	const t = $derived(overviewCopy[locale]);
	const unique = (names: readonly string[]) => [
		...new Set(names.map((name) => name.trim()).filter(Boolean)),
	];
	const regions = $derived(
		(cityGroups ?? [])
			.map(({ key, name, choices }) => ({
				key,
				name,
				cities: unique(choices.map(({ city }) => city)),
			}))
			.filter((region) => region.cities.length),
	);
	const names = $derived(
		regions.length ? regions.flatMap((region) => region.cities) : unique(cities),
	);
	const long = $derived(names.length >= CITY_SEARCH_FROM);
	// Provinces are counted only when every city sits in one.
	const provinces = $derived(
		regions.length && regions.every(({ key }) => isProvince(key)) ? regions.length : null,
	);
</script>

{#if long}
	<p data-screen-intro>{t.intro(t.covered(names.length, provinces))}</p>
	<details class="covered-cities" data-slot="covered-cities">
		<summary class="min-h-11 w-fit min-w-11 cursor-pointer content-center text-primary">
			<span class="underline"
				><span data-when="closed">{t.seeMore}</span><span data-when="open">{t.seeLess}</span></span
			><span class="sr-only">{t.seeAbout}</span>
		</summary>
		{#if regions.length}
			<dl class="grid gap-1 pt-1">
				{#each regions as region (region.key)}
					<div data-region={region.key}>
						<dt class="inline font-semibold">{region.name}{locale === 'fr' ? '\u00a0:' : ':'}</dt>
						<dd class="inline">{cityList(region.cities, locale)}</dd>
					</div>
				{/each}
			</dl>
		{:else}
			<p class="pt-1">{cityList(names, locale)}</p>
		{/if}
	</details>
{:else}
	<p data-screen-intro>{t.intro(cityList(names, locale))}</p>
{/if}

<style>
	/* The toggle belongs to the sentence above it: no card gap stands between the two. */
	.covered-cities {
		margin-block-start: calc(-1 * var(--space-card-gap));
		min-inline-size: 0;
	}
	/* One label per state, chosen by the element itself. */
	.covered-cities:not([open]) [data-when='open'],
	.covered-cities[open] [data-when='closed'] {
		display: none;
	}
</style>
