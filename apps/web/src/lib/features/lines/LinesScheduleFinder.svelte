<script lang="ts">
	import { untrack } from 'svelte';
	import { FilterSummary, filterCountText } from '@yesid/ui/brand';
	import { StateNotice } from '@yesid/ui/feedback';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
	import { routeFor } from '#lib/nav/index.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
	import { publishesLiveFeeds } from '#lib/site/dayOneRecord.ts';
	import { carryFrameState } from '#lib/site/frameState.ts';
	import { countLabels as countTemplates, countedUnit } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import ListingScreen from '../listing/ListingScreen.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordDataTable from '../record/RecordDataTable.svelte';
	import { recordState } from '../record/recordStates.ts';
	import { choose } from '../record/recordText.ts';
	import { lineMatches, lineQuery, lineRecordRows } from './linesRecord.ts';

	/*
	 * The Lines list of a city that has no record period yet, as on its first capture day: every
	 * line of the current timetable, found by number or name. It shows no reading, sort, download
	 * or citation, since nothing has been measured. Each line opens in Live now when the city
	 * publishes live feeds.
	 */
	let {
		locale,
		url,
		routes,
		provider,
		setQuery,
	}: {
		locale: Locale;
		url: URL;
		routes: RouteIndexEntry[];
		provider: PublicCity | null;
		/** Writes the field's text to the address; `replace` keeps typing out of the history. */
		setQuery: (text: string, replace: boolean) => void;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const display = transitDisplay();
	const operator = $derived(provider?.labels[locale].operator);
	const title = $derived(t('Lines', 'Lignes'));
	const listTitle = $derived(t('Lines in the current timetable', 'Lignes de l’horaire actuel'));
	const subtitle = $derived.by(() => {
		if (!routes.length) return operator;
		const count = countedUnit(routes.length, 'line', locale);
		return operator ? `${operator}${locale === 'fr' ? '\u00a0' : ''}: ${count}` : count;
	});
	// With no record to open, a line's page is worth reading in Live now.
	const lineSource = $derived.by(() => {
		const source = new URL(url);
		if (publishesLiveFeeds(provider)) source.searchParams.set('frameMode', 'live');
		return source;
	});
	const all = $derived(
		lineRecordRows(routes, provider, null, null, locale).map((row) => {
			const { number, name, label } = display.lineName(row.id);
			return {
				id: row.id,
				href: carryFrameState(
					localizeHref(routeFor({ kind: 'line', id: row.id }), locale, provider?.id),
					lineSource,
				),
				label: name ?? number ?? label,
				// Every row carries its plate, the route ID when the timetable gives no number.
				plate: { code: number ?? row.id, scheduleOnly: row.noLive },
				detail:
					[display.directory.subtitle(row.id), row.noLive && recordState('no_live_data')[locale]]
						.filter(Boolean)
						.join(' · ') || undefined,
			};
		}),
	);
	const appliedQuery = $derived(lineQuery(url.searchParams));
	let query = $state(untrack(() => appliedQuery));
	let typing = $state(false);
	const shown = $derived(
		all.filter((row) => lineMatches({ number: row.plate.code, label: row.label }, appliedQuery)),
	);
	const countLabels = $derived(
		countTemplates(
			shown.length,
			{
				singular: t('{count} line', '{count} ligne'),
				plural: t('{count} lines', '{count} lignes'),
			},
			locale,
		),
	);
	const clearHref = $derived.by(() => {
		const next = new URL(url);
		next.searchParams.delete('q');
		return next.pathname + next.search;
	});
</script>

{#snippet lead()}
	<RecordAnswer
		listing
		{locale}
		value={null}
		sentence={t(
			'Find a line by its number or name.',
			'Trouvez une ligne par son numéro ou son nom.',
		)}
	/>
{/snippet}

{#snippet summary()}
	{#if appliedQuery && !typing}
		<div>
			<FilterSummary
				count={shown.length}
				countLabel={countLabels}
				{locale}
				clearLabel={t('Clear filters', 'Effacer les filtres')}
				onClear={() => {
					query = '';
					setQuery('', false);
				}}
			/>
			<noscript><a href={clearHref}>{t('Clear filters', 'Effacer les filtres')}</a></noscript>
		</div>
	{/if}
{/snippet}

{#snippet lineRows()}
	{#if shown.length}
		<RecordDataTable
			{locale}
			title={listTitle}
			rowHeader={transitTerms[locale].line}
			rows={shown}
			phone={{ line: (row) => row.detail }}
		/>
	{:else}
		<StateNotice
			presentation="frameless"
			role="status"
			title={all.length
				? t(
						'No line in this list matches this number or name.',
						'Aucune ligne de cette liste ne correspond à ce numéro ou à ce nom.',
					)
				: t(
						'The line list is temporarily unavailable.',
						'La liste des lignes est temporairement indisponible.',
					)}
		/>
	{/if}
{/snippet}

<ListingScreen
	{locale}
	head={{ title, subtitle }}
	answer={lead}
	title={listTitle}
	search={all.length
		? {
				url,
				appliedValue: appliedQuery,
				label: t('Line number or name', 'Numéro ou nom de ligne'),
				placeholder: t('Line number or name', 'Numéro ou nom'),
				hint: t('The list narrows as you type.', 'La liste se précise pendant la saisie.'),
				testId: 'lines-filter-input',
				onApply: setQuery,
			}
		: undefined}
	bind:searchValue={query}
	bind:searchPending={typing}
	resultCountText={appliedQuery && !typing
		? filterCountText(shown.length, countLabels, locale)
		: ''}
	{summary}
	children={lineRows}
	card={{ id: 'line-list', interactive: all.length > 0 }}
/>
