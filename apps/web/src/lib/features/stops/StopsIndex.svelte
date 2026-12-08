<script lang="ts">
	import { railCardStyle, railChoiceRow } from '#lib/components/shell/railCard.ts';
	import { Skeleton } from '@yesid/ui/skeleton';
	import { onMount, tick, untrack, type Snippet } from 'svelte';
	import { SvelteURLSearchParams } from 'svelte/reactivity';
	import { page } from '$app/state';
	import { beforeNavigate, goto, invalidateAll, pushState, replaceState } from '$app/navigation';
	import { ActionButton, FilterSummary, RoutePlate, filterCountText } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { StateNotice } from '@yesid/ui/feedback';
	import { Combobox, type ComboboxOption } from '@yesid/ui/combobox';
	import type { SurfaceRailContext } from '@yesid/ui/layout';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { ShowMore, type DataTableColumn } from '@yesid/ui/table';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import { compareLineLabels, uniqueLineLabels } from '#lib/site/lineOrder.ts';
	import { routeFor } from '#lib/nav/index.ts';
	import { foldSearchText, tokenMatchScore } from '#lib/search/normalize.ts';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import { carryFrameState, recordStart } from '#lib/site/frameState.ts';
	import {
		agencyName,
		countedUnit,
		dateRange,
		methodEvidence,
		recordCitation,
		recordPercent,
		recordStamp,
		rowSentence,
		sampleWithMinimum,
		countLabels as countTemplates,
	} from '#lib/site/presenter.ts';
	import { formatTransitName, stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { nearestStops, type LatLon } from '#lib/components/map/nearbyStops.ts';
	import { isNearbyStopsIndex, isStopSearchResult } from './stopsAnswers.ts';
	import type { StopsRecord } from '#lib/server/finderRecord.ts';
	import { isSettled, type Awaitable } from '#lib/site/ready.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import { recordCounts } from '../home/overviewRecord.ts';
	import AboutFigures from '../record/AboutFigures.svelte';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordDataTable from '../record/RecordDataTable.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordTableValue from '../record/RecordTableValue.svelte';
	import RecordUnavailable from '../record/RecordUnavailable.svelte';
	import ListingScreen from '../listing/ListingScreen.svelte';
	import {
		clearStopsHref,
		stopListingView,
		stopPageSize,
		writeStopsUrl,
	} from '../listing/addressState.ts';
	import { finderCells, finderCsv, finderRecordUrl, finderShare } from '../record/finderText.ts';
	import { createSettledAwait } from '../record/settledRecord.svelte.ts';
	import { answered, recordOutcome } from '../record/recordOutcome.ts';
	import { recordAvailabilityReader } from '#lib/site/dayOneRecordContext.ts';
	import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
	import { recordState } from '../record/recordStates.ts';
	import { countedRecordDays, recordConnection, tally, timingBasis } from '../record/recordText.ts';
	import { indexCopy, stopErrorLink } from './stops.copy.ts';
	import {
		stopReading,
		stopRowState,
		type NearbyStop,
		type StopListing,
		type StopListingResult,
	} from './stopListing.ts';

	let {
		locale,
		record: initialRecord,
		listing: initialListing,
		view: initialView,
		provider,
	}: {
		locale: Locale;
		record:
			| (Omit<StopsRecord, 'punctuality'> & { punctuality: Awaitable<StopListingResult> })
			| null;
		listing: StopListing | null;
		view: ReturnType<typeof stopListingView>;
		provider: PublicCity | null;
	} = $props();
	const location = $derived(page.shallow?.url ?? page.url);
	const loadedSearch = $derived(
		page.state.stopsSearch?.href === location.pathname + location.search
			? page.state.stopsSearch.data
			: undefined,
	);
	const listing = $derived(loadedSearch ? loadedSearch.listing : initialListing);
	const view = $derived(
		loadedSearch?.view ?? initialView ?? stopListingView(new URLSearchParams(location.search)),
	);
	const record = $derived(
		loadedSearch
			? loadedSearch.finderRecord && {
					...loadedSearch.finderRecord,
					punctuality: Promise.resolve(loadedSearch.finderRecord.punctuality),
				}
			: initialRecord,
	);
	const t = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const copy = $derived(indexCopy[locale]);
	const about = $derived(overviewCopy[locale]);
	const operator = $derived(provider?.labels[locale].operator);
	const title = $derived(t('Find a stop', 'Trouver un arrêt'));
	const tableTitle = $derived(t('Stop results', 'Résultats de recherche d’arrêts'));
	const eventsHeader = $derived(t('Stop arrivals', 'Passages aux arrêts'));
	const stopHeader = $derived(t('Stop', 'Arrêt'));
	const stamp = $derived(
		record ? { kind: 'record' as const, label: recordStamp(record.period, locale) } : undefined,
	);
	const subtitle = $derived(
		listing
			? [operator, countedUnit(listing.count, 'stop', locale)]
					.filter(Boolean)
					.join(t(': ', '\u00a0: '))
			: operator,
	);
	const sentence = $derived(
		t(
			'Find a stop by its name, code or line.',
			'Trouvez un arrêt par son nom, son code ou sa ligne.',
		),
	);

	let results = $state<HTMLElement>();
	const awaitingFirstReading = untrack(
		() => initialRecord !== null && !isSettled(initialRecord.punctuality),
	);
	const reservedColumns = awaitingFirstReading
		? { lines: '8rem', onTime: '9rem', events: '10rem' }
		: undefined;
	// A reading that came drawn on the server is shown at once; a streamed one when it arrives.
	const initialResult = createSettledAwait(() => initialRecord?.punctuality);
	const result = $derived<StopListingResult | null>(
		loadedSearch ? (loadedSearch.finderRecord?.punctuality ?? null) : initialResult(),
	);
	// Day 1: the city has no Record yet, so no reading is drawn and the list has no Record columns.
	const readAvailability = recordAvailabilityReader();
	const outcome = $derived(recordOutcome(result, { availability: readAvailability() }));
	const reading = $derived(answered(outcome));
	const cells = $derived(finderCells(result, 'stop'));
	const answer = $derived(reading?.answer);
	const evidence = $derived(reading?.answer.evidence);
	const counts = $derived(result?.totals?.counts);
	const observed = $derived(result?.totals?.observed);
	const sample = $derived(
		recordCounts(
			counts?.classified,
			counts?.ran,
			evidence ? countedRecordDays(evidence, locale) : '',
			locale,
		),
	);
	const pageUrl = $derived(new URL(location.href));
	const pinned = $derived(record ? finderRecordUrl(pageUrl, record.city, record.period) : pageUrl);
	function stopHref(id: string) {
		return carryFrameState(
			localizeHref(routeFor({ kind: 'stop', id }), locale, record?.city ?? provider?.id),
			pinned,
		);
	}

	let query = $state(untrack(() => view.query));
	let enhanced = $state(false);
	onMount(() => {
		enhanced = true;
	});
	let pendingQuery = $state<string | null>(null);
	let searchTyping = $state(false);
	let searchFailed = $state(false);
	let searchRequest: AbortController | undefined;
	function cancelSearch() {
		searchRequest?.abort();
		searchRequest = undefined;
	}
	$effect(() => cancelSearch);
	beforeNavigate(() => {
		cancelSearch();
		pendingQuery = null;
		searchFailed = false;
	});
	const clearHref = $derived(clearStopsHref(location));
	const searchId = 'stops-record-search';
	async function search(value: string, route: string | null = view.route, replace = true) {
		cancelSearch();
		searchFailed = false;
		const next = writeStopsUrl(location, { query: value, route });
		if (next.href === location.href) {
			pendingQuery = null;
			return;
		}
		pendingQuery = value;
		const request = new AbortController();
		searchRequest = request;
		const params = new SvelteURLSearchParams(next.search);
		params.set('details', 'search');
		params.set('lang', locale);
		if (provider) params.set('provider', provider.id);
		try {
			const response = await fetch(`/api/stops/slim?${params}`, { signal: request.signal });
			if (!response.ok) throw new Error('Stop search unavailable');
			const data: unknown = await response.json();
			if (!isStopSearchResult(data)) throw new Error('Stop search unavailable');
			if (!request.signal.aborted) {
				const update = replace ? replaceState : pushState;
				update(next, { ...page.state, stopsSearch: { href: next.pathname + next.search, data } });
			}
		} catch {
			if (!request.signal.aborted) searchFailed = true;
		} finally {
			if (searchRequest === request) {
				searchRequest = undefined;
				pendingQuery = null;
			}
		}
	}

	const compareLines = $derived(compareLineLabels(locale));
	const lineOptions = $derived<ComboboxOption[]>(
		(listing?.lines ?? [])
			.map((line) => ({
				value: line.id,
				label: line.short,
				sublabel: line.long
					? formatTransitName(line.long, locale, provider?.name_separators)
					: undefined,
				search: foldSearchText(`${line.short} ${line.long ?? ''}`),
			}))
			.sort((a, b) => compareLines(a.label, b.label)),
	);
	const hasLines = $derived(lineOptions.length > 0);

	type NearState = 'idle' | 'asking' | 'active' | 'denied' | 'timeout' | 'unavailable' | 'insecure';
	let nearState = $state<NearState>('idle');
	let nearOrigin = $state.raw<LatLon | null>(null);
	const updatingSearch = $derived(!nearOrigin && (pendingQuery !== null || searchTyping));
	let nearStops = $state.raw<readonly NearbyStop[]>([]);
	let nearShown = $state(stopPageSize);
	let nearRequest = 0;
	const nearContext = $derived(
		`${provider?.id}|${record?.period.from}|${record?.period.to}|${pageUrl.searchParams.get('route_type') ?? ''}|${pageUrl.searchParams.get('day_type') ?? ''}|${pageUrl.searchParams.get('time_band') ?? ''}`,
	);
	function stopNear() {
		nearRequest++;
		nearOrigin = null;
		nearState = 'idle';
		nearShown = stopPageSize;
	}
	$effect(() => {
		void nearContext;
		untrack(stopNear);
		return () => {
			nearRequest++;
		};
	});
	function askNear() {
		if (!window.isSecureContext) {
			nearState = 'insecure';
			return;
		}
		if (!navigator.geolocation) {
			nearState = 'unavailable';
			return;
		}
		nearState = 'asking';
		const request = ++nearRequest;
		navigator.geolocation.getCurrentPosition(
			async ({ coords }) => {
				if (request !== nearRequest) return;
				try {
					const params = new SvelteURLSearchParams({
						provider: provider?.id ?? '',
						details: 'record',
					});
					if (record) {
						params.set('recordFrom', record.period.from);
						params.set('recordTo', record.period.to);
					}
					for (const key of ['route_type', 'day_type', 'time_band']) {
						const value = pageUrl.searchParams.get(key);
						if (value) params.set(key, value);
					}
					const response = await fetch(`/api/stops/slim?${params}`);
					const index: unknown = await response.json();
					if (!response.ok || !isNearbyStopsIndex(index)) throw new Error('Stop index unavailable');
					if (request !== nearRequest) return;
					if (view.route) await search(query, null, false);
					if (request !== nearRequest) return;
					nearStops = index.stops;
					nearOrigin = { lat: coords.latitude, lon: coords.longitude };
					nearState = 'active';
				} catch {
					if (request === nearRequest) nearState = 'unavailable';
				}
			},
			(error) => {
				if (request !== nearRequest) return;
				nearState =
					error.code === error.PERMISSION_DENIED
						? 'denied'
						: error.code === error.TIMEOUT
							? 'timeout'
							: 'unavailable';
			},
			{ enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
		);
	}
	const nearMessage = $derived(
		{
			idle: '',
			asking: copy.nearAsking,
			active: copy.nearActive,
			denied: copy.nearDenied,
			timeout: copy.nearTimeout,
			unavailable: copy.nearUnavailable,
			insecure: copy.nearInsecure,
		}[nearState],
	);
	const nearby = $derived.by(() => {
		if (!nearOrigin) return [];
		const folded = foldSearchText(query);
		const candidates = nearStops.filter(
			(stop) =>
				!folded ||
				tokenMatchScore([stop.name, stop.code, stop.id, ...stop.lineCodes], folded) != null,
		);
		return nearestStops(nearOrigin, candidates, candidates.length, 1000);
	});
	const total = $derived(nearOrigin ? nearby.length : (listing?.total ?? 0));
	const lineTypes = $derived(
		new Map((listing?.lines ?? []).map((line) => [line.id, line.type] as const)),
	);
	const stops = $derived(
		nearOrigin
			? nearby.slice(0, nearShown).map((stop) => ({
					...stop,
					detail: `${tally(Math.round(stop.distanceM / 10) * 10, locale)} m`,
				}))
			: (listing?.rows ?? []).map((stop) => ({ ...stop, detail: undefined, reading: undefined })),
	);
	const rows = $derived(
		stops.map((stop) => {
			// A nearby stop brings its own reading, which Day 1 does not draw either.
			const cell = cells.get(stop.id);
			const reading = recordColumns
				? (stop.reading ?? stopReading(cell, answer))
				: stopReading(undefined);
			const scheduleOnly =
				stop.routeIds.length > 0 &&
				stop.routeIds.every((id) => lineIsScheduleOnly(provider, id, lineTypes.get(id) ?? null));
			const { state, reason } = stopRowState(reading, {
				scheduleOnly,
				outcomeKind: outcome.kind,
				locale,
				cell,
			});
			return {
				...stop,
				label: stopDisplayName(stop.name),
				lineCodes: uniqueLineLabels(stop.lineCodes, locale),
				href: stopHref(stop.id),
				state,
				reason,
				share: reading.share,
				events: reading.events,
				onTime: reading.onTime,
				minimum: reading.minimum,
				measured: reading.state === 'measured',
			};
		}),
	);
	type Row = (typeof rows)[number];
	const leadingColumn: DataTableColumn<Row> = {
		key: 'code',
		header: 'Code',
		cell: codeCell,
		width: '8ch',
	};
	const recordColumns = $derived(readAvailability() === 'recorded');
	function rowReason(row: Row) {
		return recordColumns && row.events === null && row.share === null && outcome.kind === 'measured'
			? row.reason
			: null;
	}
	function reasonId(row: Row) {
		return `stop-reason-${encodeURIComponent(row.id)}`;
	}
	const columns = $derived<DataTableColumn<Row>[]>([
		{ key: 'lines', header: t('Lines', 'Lignes'), cell: linesCell },
		...(recordColumns
			? [
					{ key: 'onTime', header: about.onTime, numeric: true, cell: shareCell },
					{ key: 'events', header: eventsHeader, numeric: true, cell: eventsCell },
				]
			: []),
	]);
	const countLabel = $derived(
		countTemplates(
			total,
			{
				singular: t('{count} stop', '{count} arrêt'),
				plural: t('{count} stops', '{count} arrêts'),
			},
			locale,
		),
	);
	const pageLabels = $derived({
		showing: (shown: number, all: number) =>
			t(
				`Showing ${tally(shown, locale)} of ${tally(all, locale)}`,
				`${tally(shown, locale)} sur ${tally(all, locale)}`,
			),
		more: (count: number) =>
			t(`Show ${tally(count, locale)} more`, `Afficher ${tally(count, locale)} de plus`),
	});
	const archived = $derived(
		!nearOrigin && !total && view.query && cells.has(view.query) ? view.query : null,
	);
	const address = $derived(
		frameLink('/map', { locale, city: provider?.id, mode: 'live', params: { lookup: 'address' } }),
	);
	async function showMore(count: number) {
		const before = rows.length;
		if (nearOrigin) nearShown += count;
		else
			await goto(
				writeStopsUrl(location, { query: view.query, route: view.route, shown: before + count }),
				{
					reset: false,
				},
			);
		await tick();
		results?.querySelectorAll<HTMLAnchorElement>('tbody a')[before]?.focus();
	}
</script>

{#snippet filterRail(context: SurfaceRailContext)}
	{@const label = t('Line', 'Ligne')}
	<RailCard
		label={t('Filter', 'Filtrer')}
		summary={lineOptions.find((option) => option.value === view.route)?.label ?? t('All', 'Toutes')}
		persistKey="transit:rail-stops-filter"
		style={railCardStyle}
	>
		<div class="w-full {railChoiceRow}">
			<p aria-hidden="true" class="text-small text-muted-foreground">{label}</p>
			<Combobox
				options={lineOptions}
				bind:value={
					() => view.route,
					(value) => {
						stopNear();
						void search(query, value ?? null, false);
						context.closeSheet();
					}
				}
				{label}
				placeholder={t('All', 'Toutes')}
				clearLabel={copy.lineClear}
				emptyLabel={copy.lineEmpty}
				fold={foldSearchText}
			/>
		</div>
	</RailCard>
{/snippet}

{#snippet codeCell(row: Row)}<RecordTableValue
		{locale}
		text={row.code || null}
		state="not_published"
	/>{/snippet}
{#snippet linesCell(row: Row)}
	<!-- A list, so each plate is heard on its own: "90", "198", never "90 198". -->
	<ul class="m-0 inline-flex list-none flex-wrap gap-1 p-0" role="list">
		{#each row.lineCodes as code (code)}<li><RoutePlate {code} /></li>{/each}
	</ul>
{/snippet}
{#snippet phonePlates(row: Row)}{#each row.lineCodes as code, index (code)}{index ? ' ' : ''}<span
			class="inline-block whitespace-nowrap"><RoutePlate {code} /></span
		>{/each}{/snippet}
{#snippet shareValue(row: Row, describedBy?: string)}
	{#if row.share !== null}<strong>{recordPercent(row.share, locale)}</strong>
	{:else if record && (outcome.kind === 'pending' || outcome.kind === 'busy')}
		<!-- Busy waits for its turn like a reading still on its way: never "Unavailable". -->
		<Skeleton class="ms-auto h-4 w-12 max-w-full" />
	{:else}<RecordTableValue
			{locale}
			text={outcome.kind === 'unavailable' ? t('Unavailable', 'Indisponible') : null}
			state={row.state}
			{describedBy}
		/>{/if}
{/snippet}
{#snippet shareCell(row: Row)}
	{@render shareValue(row, rowReason(row) ? reasonId(row) : undefined)}
{/snippet}
{#snippet phoneShare(row: Row)}
	{@render shareValue(row)}
{/snippet}
{#snippet eventsCell(row: Row)}
	{@const reason = rowReason(row)}
	{#if row.events !== null}
		{row.minimum === null
			? tally(row.events, locale)
			: sampleWithMinimum(tally(row.events, locale), row.minimum, locale)}
	{:else if reason}
		<small
			id={reasonId(row)}
			class="block text-start font-sans font-normal whitespace-normal text-muted-foreground"
			>{reason}</small
		>
	{/if}
{/snippet}
{#snippet evidenceFoot()}
	<div class:stop-listing-evidence={awaitingFirstReading}>
		{#if record && !result}
			{#key record}<RecordPending {locale} answer={record.punctuality} />{/key}
		{:else if evidence}
			<RecordEvidenceLine
				{locale}
				{evidence}
				sample={t(
					'Each row is counted over the chosen dates',
					'Chaque rangée est comptée sur les dates choisies',
				)}
			/>
		{/if}
	</div>
{/snippet}
{#snippet resultActions()}
	{#if !result}
		{@const pendingLabels =
			locale === 'fr'
				? ['Copier le lien', 'Télécharger', 'Citer']
				: ['Copy link', 'Download', 'Cite']}
		<div class="flex flex-wrap gap-2 lg:w-max" aria-hidden="true" inert>
			{#each pendingLabels as label (label)}
				<span class="inline-grid">
					<ActionButton
						size="compact"
						class="invisible col-start-1 row-start-1 [&_.action-button-label]:[overflow-wrap:normal] [&_.action-button-label]:[word-break:normal]"
						disabled
					>
						{#snippet icon()}<span aria-hidden="true"></span>{/snippet}
						{label}
					</ActionButton>
					<Skeleton class="col-start-1 row-start-1 h-full w-full" />
				</span>
			{/each}
		</div>
	{:else if record && rows.length}
		{@const href = new URL('#stop-results', pinned).href}
		{@const headers = [
			t('Stop ID', 'Identifiant de l’arrêt'),
			'Code',
			stopHeader,
			t('On-time share', 'Part à l’heure'),
			t('Classified stop arrivals', 'Passages classés'),
			t('On-time events', 'Passages à l’heure'),
			t('Status', 'État'),
		]}
		{@const csvRows = rows.map((row) => [
			row.id,
			row.code ?? '',
			row.label,
			row.share,
			row.measured ? row.events : null,
			row.onTime,
			row.share === null
				? cells.has(row.id) || outcome.kind !== 'measured'
					? finderShare(cells.get(row.id), result, 'on_time', locale).text
					: `${recordState(row.state)[locale]}${row.reason ? `${t(': ', '\u00a0: ')}${row.reason}` : ''}`
				: '',
		])}
		{#snippet citation()}
			<CiteBlock
				{locale}
				text={recordCitation({
					subject: tableTitle,
					period: record.period,
					details: [evidence ? methodEvidence(evidence, locale) : ''],
					href,
					locale,
				})}
			/>
		{/snippet}
		<RecordActionGroup
			{locale}
			{href}
			{citation}
			files={[
				{
					label: tableTitle,
					href: finderCsv(
						headers,
						csvRows,
						locale,
						record.city,
						record.period,
						evidence ? [evidence] : [],
					),
					download: `stop-results-${record.period.from}-${record.period.to}.csv`,
				},
			]}
		/>
	{/if}
{/snippet}
{#snippet pendingEvidence()}
	<div class="grid min-h-[1lh] content-center" aria-hidden="true">
		{#if !result}<Skeleton class="h-4 w-60 max-w-full" />{/if}
	</div>
{/snippet}

{#snippet lead()}
	<RecordAnswer
		listing
		{locale}
		value={null}
		{sentence}
		actions={record && rows.length && !updatingSearch && !searchFailed ? resultActions : undefined}
		time={stamp}
		meta={record && rows.length && (!result || (awaitingFirstReading && !evidence))
			? pendingEvidence
			: undefined}
		evidence={evidence
			? {
					sample: sample ?? '',
					lastGood: reading?.lastGood,
				}
			: undefined}
	/>
{/snippet}

{#snippet nearbyActions()}
	<div class="flex flex-wrap gap-2" data-slot="stops-nearby">
		<Button
			variant="outline"
			size="cta-sm"
			wrap
			class="min-h-11"
			disabled={nearState === 'asking'}
			onclick={nearOrigin ? stopNear : askNear}>{nearOrigin ? copy.nearClear : copy.nearMe}</Button
		>
		<Button variant="outline" size="cta-sm" wrap class="min-h-11" href={address}
			>{copy.nearAddress}</Button
		>
	</div>
	<p role="status" aria-live="polite" data-slot="stops-near-status" class="empty:hidden">
		{nearMessage}
	</p>
{/snippet}

{#snippet summary()}
	{#if listing && !updatingSearch && (view.query || view.route || nearOrigin)}
		<FilterSummary
			count={total}
			{countLabel}
			{locale}
			clearLabel={copy.clearFilters}
			canClear={enhanced}
			onClear={() => {
				stopNear();
				query = '';
				void search('', null, false);
			}}
		/>
		<noscript><Button href={clearHref} variant="outline">{copy.clearFilters}</Button></noscript>
	{/if}
{/snippet}

{#snippet more()}
	<ShowMore
		shown={rows.length}
		{total}
		pageSize={stopPageSize}
		labels={pageLabels}
		onMore={(count) => void showMore(count)}
	/>
{/snippet}

{#snippet stopRows(moreAction: Snippet | undefined)}
	<section id="stop-results" class="min-w-0" aria-label={tableTitle} bind:this={results}>
		{#if updatingSearch}<p role="status">{t('Finding stops…', 'Recherche d’arrêts…')}</p>
		{:else if searchFailed}<p role="status">
				{t(
					'Stop search is temporarily unavailable.',
					'La recherche d’arrêts est temporairement indisponible.',
				)}
			</p>
			<Button variant="outline" onclick={() => void search(query)}>{t('Retry', 'Réessayer')}</Button
			>
		{:else if !listing}<p role="status">
				{t(
					'The stop list is temporarily unavailable.',
					'La liste des arrêts est temporairement indisponible.',
				)}
			</p>
			<Button variant="outline" onclick={() => void invalidateAll()}
				>{t('Retry', 'Réessayer')}</Button
			>
		{:else if archived}<p>
				{t(
					'This stop is outside the current timetable.',
					'Cet arrêt ne figure plus dans l’horaire actuel.',
				)}
				<a
					class="inline-flex min-h-11 items-center text-primary underline"
					href={stopHref(archived)}>{t('Open its record', 'Ouvrir son bilan')}</a
				>
			</p>
		{:else if !rows.length}
			<StateNotice
				presentation="frameless"
				role="status"
				title={nearOrigin && !query
					? copy.nearNone
					: view.query
						? copy.noMatch(view.query)
						: view.route
							? copy.noLineStops
							: copy.noMatchFilters}
			/>
		{:else}
			<RecordDataTable
				{locale}
				title={tableTitle}
				rowHeader={stopHeader}
				value={recordColumns ? 'onTime' : undefined}
				{leadingColumn}
				{reservedColumns}
				{columns}
				{rows}
				pageSize={0}
				phone={{
					reserveLine: awaitingFirstReading,
					code: (row) => row.code,
					after: phonePlates,
					value: recordColumns ? phoneShare : undefined,
					line: (row) =>
						rowSentence(
							[
								row.detail,
								row.events !== null
									? row.minimum === null
										? countedUnit(row.events, 'event', locale)
										: sampleWithMinimum(
												countedUnit(row.events, 'event', locale),
												row.minimum,
												locale,
											)
									: rowReason(row),
							],
							locale,
						),
				}}
			/>
			{@render moreAction?.()}
		{/if}
		{#if (outcome.kind === 'busy' || outcome.kind === 'unavailable') && !searchFailed && listing && !updatingSearch}
			{#if outcome.kind === 'busy'}
				<RecordPending {locale} busy />
			{:else if outcome.connection === 'unconfigured'}
				<p>{recordConnection.unconfigured[locale]}</p>
			{:else}
				<RecordUnavailable
					{locale}
					retry={() => void goto(location.href, { invalidateAll: true, reset: false, state: {} })}
				/>
			{/if}
		{/if}
	</section>
{/snippet}

{#snippet methodology()}
	<AboutFigures
		title={about.about}
		compact
		fields={[
			{
				key: 'period',
				label: about.period,
				text: record ? dateRange(record.period, locale) : null,
			},
			{
				key: 'counted',
				label: about.counted,
				text: evidence && sample ? `${sample}.` : null,
			},
			{
				key: 'observed',
				label: about.observed,
				text: evidence
					? [
							observed
								? about.observedShare(
										recordPercent(observed.share, locale),
										tally(observed.scheduled, locale),
									)
								: '',
							timingBasis(counts, locale),
							answer?.coverage_note?.[locale] ?? '',
						]
							.filter(Boolean)
							.join(' ')
					: null,
			},
			{ key: 'means', label: about.means, text: about.definition },
			{
				key: 'method',
				label: about.methodRow,
				text: null,
				links: [
					{ href: localizeHref('/metrics', locale, provider?.id), label: about.method },
					{
						href: localizeHref('/metrics#about-transit', locale, provider?.id),
						label: stopErrorLink[locale].label,
					},
				],
			},
			{
				key: 'source',
				label: about.source,
				text: operator
					? `${about.feeds(agencyName(operator, provider))} ${about.recordStart(dateRange({ from: recordStart(provider), to: recordStart(provider) }, locale))}`
					: null,
			},
		]}
	/>
{/snippet}

<ListingScreen
	{locale}
	head={{ title: copy.heading, subtitle }}
	answer={lead}
	introClass={awaitingFirstReading ? 'stop-listing-await' : undefined}
	filters={hasLines ? filterRail : undefined}
	{title}
	titleAside={stamp}
	search={{
		url: location,
		exclude: ['shown', 'stop', 'sort'],
		appliedValue: view.query,
		holdSync: searchFailed || pendingQuery !== null,
		label: t('Name, code or line', 'Nom, code ou ligne'),
		placeholder: t('Stop name, code or line', 'Nom d’arrêt, code ou ligne'),
		id: searchId,
		testId: 'stops-filter-input',
		onDraft: () => {
			if (nearOrigin) nearShown = stopPageSize;
			cancelSearch();
			searchFailed = false;
		},
		onApply: (value, replace) => {
			if (!nearOrigin || replace) return search(value, view.route, replace);
		},
	}}
	bind:searchValue={query}
	bind:searchPending={searchTyping}
	searchActions={nearbyActions}
	{summary}
	resultCountText={listing && !updatingSearch && !searchFailed
		? filterCountText(total, countLabel, locale)
		: ''}
	children={stopRows}
	{more}
	about={methodology}
	card={{
		evidence: record && (!result || awaitingFirstReading || evidence) ? evidenceFoot : undefined,
	}}
/>

<style>
	/* The stop names remain usable while their readings come in. */
	:global(.stop-listing-await) {
		min-block-size: calc(22.5rem - var(--listing-heading-reserve));
	}

	.stop-listing-evidence {
		min-block-size: 1.5rem;
	}

	@media (width < 24rem) {
		:global(.stop-listing-await) {
			min-block-size: calc(26rem - var(--listing-heading-reserve));
		}

		:global(.stop-listing-await [data-slot='answer-evidence']) {
			--stop-evidence-lines: 3;
		}
	}

	@media (width < 40rem) {
		.stop-listing-evidence {
			min-block-size: 2.75rem;
		}

		:global(.stop-listing-await [data-slot='answer-context']) {
			align-items: start;
		}

		:global(.stop-listing-await [data-slot='answer-evidence']) {
			flex-basis: 100%;
			min-block-size: calc(var(--stop-evidence-lines, 2) * 1lh);
		}
	}

	@media (width >= 40rem) {
		:global(.stop-listing-await) {
			min-block-size: calc(14rem - var(--listing-heading-reserve));
		}

		:global(.stop-listing-await [data-slot='answer-context']) {
			align-items: start;
		}
	}

	@media (width >= 80rem) {
		:global(.stop-listing-await) {
			min-block-size: calc(10rem - var(--listing-heading-reserve));
		}
	}
</style>
