<script lang="ts">
	import type { WithDistance } from '#lib/components/map/index.ts';
	import { choose } from '#lib/features/record/recordText.ts';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import type { MapReadingFilters } from '#lib/filters/mapReadings.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
	import type { StopIndexEntry } from '#lib/schemas/index.ts';
	import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import type { parseFrameState } from '#lib/site/frameState.ts';
	import { distanceReading } from '#lib/site/presenter.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { Badge } from '@yesid/ui/badge';
	import { SearchInput } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { Separator } from '@yesid/ui/separator';
	import type { Map as MapLibreMap } from 'maplibre-gl';
	import type { Snippet } from 'svelte';
	import type { MapHoverPoint, RecordHoverPeek } from './mapHoverPeek';
	import type { NearMeOrigin } from './mapNearMeController.svelte';
	import MapPanelAnswer from './MapPanelAnswer.svelte';
	import MapPanelRow from './MapPanelRow.svelte';
	import type { MapReportCamera } from './mapReportCamera';
	import type { RecordMapLayer } from './recordMap';
	import { createRecordMapSession, type RecordMapStatus } from './recordMapSession.svelte';

	interface Props {
		map: MapLibreMap | null;
		layer: RecordMapLayer;
		line: string;
		lines?: readonly string[];
		readings?: MapReadingFilters;
		direction: string;
		city: string;
		period: ReturnType<typeof parseFrameState>['period'];
		url: URL;
		locale: Locale;
		stops: readonly StopIndexEntry[];
		routes: readonly RouteIndexEntry[];
		routeDirections?: ScheduleEdition['route_directions'];
		onlinefilters: () => void;
		onsourcedate: (date: string | null) => void;
		ondata?: (settled: boolean) => void;
		scheduleCache?: Map<string, unknown>;
		reportCamera?: MapReportCamera | null;
		threeD?: boolean;
		pitch?: number;
		oncount?: (count: number | null) => void;
		onapproximate?: (shown: boolean) => void;
		pinOnClick?: boolean;
		pinnedId?: string | null;
		onhover?: (
			hover: { peek: RecordHoverPeek; point: MapHoverPoint; pinned?: boolean } | null,
		) => void;
		onselectionchange?: (id: string | null, fromFocus?: boolean) => void;
		/**
		 * What the map itself says while the Record is loading, waiting, building 3D geometry,
		 * or unavailable, and, once asking again is welcome, the way to ask again.
		 */
		onstatus?: (status: RecordMapStatus | null) => void;
		clearSelectionNonce?: number;
		focusedStopRequest?: { readonly id: string; readonly nonce: number } | null;
		nearOrigin?: NearMeOrigin | null;
		usingDeviceLocation?: boolean;
		nearbyStops?: readonly WithDistance<SlimStopEntry>[];
		nearbyDetails?: ReadonlyMap<string, string>;
		nearMeClearLabel?: string;
		nearMeNoResultsLabel?: string;
		onClearNearby?: () => void;
		onpanel?: (
			content: Snippet<[Snippet | undefined]> | undefined,
			headline: string | null,
		) => void;
		children?: Snippet<[Snippet<[Snippet | undefined]> | undefined, string | null]>;
	}

	let {
		map,
		layer,
		line,
		lines = [],
		readings,
		direction,
		city,
		period,
		url,
		locale,
		stops,
		routes,
		routeDirections,
		onlinefilters,
		onsourcedate,
		ondata,
		scheduleCache,
		reportCamera,
		threeD = false,
		pitch = 0,
		oncount,
		onapproximate,
		pinOnClick = false,
		pinnedId = null,
		onhover,
		onselectionchange,
		onstatus,
		clearSelectionNonce = 0,
		focusedStopRequest = null,
		nearOrigin = null,
		usingDeviceLocation = false,
		nearbyStops = [],
		nearbyDetails = new Map(),
		nearMeClearLabel,
		nearMeNoResultsLabel,
		onClearNearby,
		onpanel,
		children,
	}: Props = $props();

	const tr = (en: string, fr: string) => choose(locale, en, fr);
	let searchInput = $state<HTMLInputElement | null>(null);
	let panelEl = $state<HTMLDivElement | null>(null);

	function scrollPanelToTop() {
		const scroller = panelEl?.closest<HTMLElement>(
			'[data-slot="map-details"], [data-slot="bottom-sheet-body"]',
		);
		if (scroller) scroller.scrollTop = 0;
	}

	const session = createRecordMapSession({
		get map() {
			return map;
		},
		get layer() {
			return layer;
		},
		get line() {
			return line;
		},
		get lines() {
			return lines;
		},
		get readings() {
			return readings;
		},
		get direction() {
			return direction;
		},
		get city() {
			return city;
		},
		get period() {
			return period;
		},
		get url() {
			return url;
		},
		get locale() {
			return locale;
		},
		get stops() {
			return stops;
		},
		get routes() {
			return routes;
		},
		get routeDirections() {
			return routeDirections;
		},
		get scheduleCache() {
			return scheduleCache;
		},
		get reportCamera() {
			return reportCamera;
		},
		get threeD() {
			return threeD;
		},
		get pitch() {
			return pitch;
		},
		get pinOnClick() {
			return pinOnClick;
		},
		get pinnedId() {
			return pinnedId;
		},
		get clearSelectionNonce() {
			return clearSelectionNonce;
		},
		get focusedStopRequest() {
			return focusedStopRequest;
		},
		get nearOrigin() {
			return nearOrigin;
		},
		get nearbyStops() {
			return nearbyStops;
		},
		get onsourcedate() {
			return onsourcedate;
		},
		get ondata() {
			return ondata;
		},
		get oncount() {
			return oncount;
		},
		get onapproximate() {
			return onapproximate;
		},
		get onhover() {
			return onhover;
		},
		get onselectionchange() {
			return onselectionchange;
		},
		get onstatus() {
			return onstatus;
		},
		onScrollToTop: scrollPanelToTop,
	});

	$effect(() => {
		onpanel?.(layer === 'live' ? undefined : recordContent, session.answerView.headline);
		return () => onpanel?.(undefined, null);
	});
</script>

{#snippet findMark()}
	<SearchInput
		type="search"
		name="record-map-find"
		visibleLabel
		clearable
		clearLabel={tr('Clear search', 'Effacer la recherche')}
		label={session.pointLayer
			? tr('Find a stop', 'Trouver un arrêt')
			: tr('Find a segment', 'Trouver un segment')}
		placeholder={session.pointLayer
			? tr('Stop name or code', 'Nom ou code d’arrêt')
			: tr('Stop or street name', 'Nom d’arrêt ou de rue')}
		class="font-sans"
		bind:ref={searchInput}
		bind:value={session.search}
	/>
	{#if session.matching.length > 0}
		<ul class="results">
			{#each session.matching as mark (mark.id)}
				<li>
					<button
						type="button"
						onclick={() => {
							session.selectMark(mark.id, true);
							session.search = '';
						}}>{mark.name}</button
					>
				</li>
			{/each}
		</ul>
	{/if}
{/snippet}

{#snippet recordBody(stamp: Snippet | undefined)}
	{#if nearOrigin}
		<div class="record-near-bar" data-slot="record-near-bar">
			<p class="record-near-label">
				{usingDeviceLocation
					? tr('Near your location', 'Près de votre position')
					: `${tr('Near', 'Près de')} ${nearOrigin.label}`}
			</p>
			{#if onClearNearby}
				<Button
					variant="ghost"
					size="sm"
					type="button"
					class="min-h-11 shrink-0"
					aria-label={nearMeClearLabel ?? tr('Clear location', 'Effacer le lieu')}
					onclick={onClearNearby}
				>
					{tr('Clear', 'Effacer')}
				</Button>
			{/if}
		</div>
	{/if}
	{#if session.selectedView}
		{@const selectedView = session.selectedView}
		<Card
			edge="neutral"
			class="gap-2 p-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
			data-slot="record-map-selection"
			role="status"
			aria-atomic="true"
		>
			<div class="flex items-start justify-between gap-2">
				<div class="record-detail-identity">
					<span class="record-detail-kind">{selectedView.kindLabel}</span>
					<h2 class="record-detail-title">{selectedView.name}</h2>
				</div>
				<Button
					variant="ghost"
					size="sm"
					class="min-h-11 shrink-0"
					data-map-detail-back
					onclick={session.clearSelection}
				>
					{tr('Back', 'Retour')}
				</Button>
			</div>
			{#if selectedView.stopCode || selectedView.lineSubtitle}
				<p class="record-detail-sub">
					{#if selectedView.stopCode}
						<Badge variant="tag" size="xs" class="record-detail-tag"
							>{tr('Stop', 'Arrêt')} {selectedView.stopCode}</Badge
						>
					{/if}
					{#if selectedView.lineSubtitle}
						<span>{selectedView.lineSubtitle}</span>
					{/if}
				</p>
			{/if}
			{#if selectedView.metricValue}
				<p class="record-detail-metric text-xl font-bold tabular-nums">
					{selectedView.metricValue}
				</p>
			{/if}
			<p class="text-muted-foreground">{selectedView.statusLine}</p>
			{#if selectedView.sampleText}
				<p class="text-muted-foreground">{selectedView.sampleText}</p>
			{/if}
			{#if selectedView.approximateNote}
				<p class="text-muted-foreground">{selectedView.approximateNote}</p>
			{/if}
			{#if selectedView.detailLines.length > 0}
				<div class="record-detail-lines">
					{#each selectedView.detailLines as detailLine (detailLine.id)}
						<p>{detailLine.text}</p>
					{/each}
				</div>
			{/if}
			{#if selectedView.servingLines.length > 0}
				<Separator decorative />
				<div class="grid gap-1">
					<p class="record-detail-kind">
						{tr('Lines serving this segment', 'Lignes qui desservent ce segment')}
					</p>
					<ul
						class="record-serving-lines"
						aria-label={tr('Lines serving this segment', 'Lignes qui desservent ce segment')}
					>
						{#each selectedView.servingLines as servingLine (servingLine.id)}
							<li>
								<a class="record-line-pill text-primary underline" href={servingLine.href}
									>{servingLine.label}</a
								>
							</li>
						{/each}
					</ul>
				</div>
			{/if}
			{#if selectedView.recordLink || selectedView.stopLink}
				<Separator decorative />
				<div class="record-detail-links">
					{#if selectedView.recordLink}
						<a class="record-link text-primary underline" href={selectedView.recordLink.href}
							>{selectedView.recordLink.label}</a
						>
					{/if}
					{#if selectedView.stopLink}
						<a class="record-link text-primary underline" href={selectedView.stopLink.href}
							>{selectedView.stopLink.label}</a
						>
					{/if}
				</div>
			{/if}
		</Card>
		{@render stamp?.()}
		{#if !session.chooseLine && !session.pending && session.answer && session.marks.length > 0}
			{@render findMark()}
		{/if}
	{:else if session.focusedStopView}
		{@const focusedStopView = session.focusedStopView}
		<Card
			edge="neutral"
			class="gap-2 p-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
			data-slot="record-map-selection"
			role="status"
			aria-atomic="true"
		>
			<div class="flex items-start justify-between gap-2">
				<div class="record-detail-identity">
					<span class="record-detail-kind">{tr('Stop', 'Arrêt')}</span>
					<h2 class="record-detail-title">{focusedStopView.name}</h2>
				</div>
				<Button
					variant="ghost"
					size="sm"
					class="min-h-11 shrink-0"
					data-map-detail-back
					onclick={session.clearSelection}
				>
					{tr('Back', 'Retour')}
				</Button>
			</div>
			{#if focusedStopView.stopCode}
				<p class="record-detail-sub">
					<Badge variant="tag" size="xs" class="record-detail-tag"
						>{tr('Stop', 'Arrêt')} {focusedStopView.stopCode}</Badge
					>
				</p>
			{/if}
			<p class="text-muted-foreground">
				{tr(
					'Not measured as a single stop on this layer.',
					'Non mesuré comme arrêt individuel sur cette couche.',
				)}
			</p>
			<Separator decorative />
			<a class="record-link text-primary underline" href={focusedStopView.href}
				>{tr('Stop Record', 'Bilan de l’arrêt')}</a
			>
		</Card>
		{@render stamp?.()}
		{#if !session.chooseLine && !session.pending && session.answer && session.marks.length > 0}
			{@render findMark()}
		{/if}
	{:else}
		{#if nearOrigin}
			<section
				aria-label={tr('Nearby stops', 'Arrêts à proximité')}
				data-slot="map-nearby-stops"
				class="grid gap-1"
			>
				<h2 class="map-record-list-title" tabindex="-1">
					{tr('Nearby stops', 'Arrêts à proximité')}
				</h2>
				{#if nearbyStops.length > 0}
					<ul>
						{#each nearbyStops as stop (stop.id)}
							{@const reading = Object.hasOwn(session.nearbyRecordValues, stop.id)
								? session.nearbyRecordValues[stop.id]
								: undefined}
							{@const dist = distanceReading(stop.distanceM, locale)}
							{@const linesDetail = nearbyDetails.get(stop.id)}
							<MapPanelRow
								code={stop.code ?? stop.id}
								name={stopDisplayName(stop.name)}
								detail={reading ? [dist, linesDetail].filter(Boolean).join(' · ') : linesDetail}
								href={session.presentation.recordLink(stop.id, null, 'stop')}
							>
								{#snippet value()}{reading ?? dist}{/snippet}
							</MapPanelRow>
						{/each}
					</ul>
				{:else}
					<p role="status" class="text-muted-foreground">
						{nearMeNoResultsLabel ?? tr('No nearby stops', 'Aucun arrêt proche')}
					</p>
				{/if}
			</section>
			<Separator decorative />
		{/if}
		{#if session.leader?.value != null}
			<MapPanelAnswer
				value={session.answerView.headline ?? ''}
				sentence={session.answerView.sentence}
			/>
		{/if}
		{@render stamp?.()}
		{#if session.chooseLine}
			<p>
				{tr(
					'Choose a line to see time lost between its stops.',
					'Choisissez une ligne pour voir le temps perdu entre ses arrêts.',
				)}
			</p>
			<Button variant="outline" size="sm" class="min-h-11" onclick={onlinefilters}>
				{tr('Choose a line', 'Choisir une ligne')}
			</Button>
		{:else if session.waiting}
			<p role="status" class="text-muted-foreground" data-slot="map-record-waiting">
				{session.waitingText}
			</p>
		{:else if session.pending}
			<p role="status" class="text-muted-foreground" data-slot="map-record-loading">
				{session.loadingLabel}
			</p>
			{#key session.scope}<RecordPending {locale} />{/key}
		{:else if !session.answer}
			<p role="status" data-slot="map-record-unavailable">{session.unavailableText}</p>
			<Button
				variant="outline"
				size="sm"
				class="min-h-11"
				disabled={!session.retryOpen}
				onclick={session.tryAgain}
			>
				{tr('Try again', 'Réessayer')}
			</Button>
		{:else}
			{#if session.answer.stale}
				<p>{tr('Showing the last available answer.', 'Dernier résultat disponible.')}</p>
			{/if}
			{#if session.gapNotes.length > 0}
				<div role="status" data-slot="map-record-gaps">
					{#each session.gapNotes as note (note)}<p>{note}</p>{/each}
				</div>
			{/if}
			{#if session.marks.length > 0}
				{#if session.additionalReading || reportCamera}
					<Separator decorative />
					<section aria-label={session.presentation.listLabel} data-slot="map-in-view">
						<div class="flex items-baseline justify-between gap-2">
							<h2 class="map-record-list-title">{session.presentation.listLabel}</h2>
							<span class="shrink-0 whitespace-nowrap tabular-nums text-muted-foreground"
								>{session.presentation.shownCount(session.listed.length)}</span
							>
						</div>
						<ul>
							{#each session.listed.slice(0, session.limit) as mark (mark.id)}
								{@const row = session.presentation.row(mark)}
								<MapPanelRow
									code={row.code}
									routePlate={row.routePlate}
									multiLineCount={row.multiLineCount}
									multiLineLabel={row.multiLineLabel}
									name={row.name}
									accessibleName={row.accessibleName}
									href={row.href}
									onselect={() => session.selectMark(mark.id)}
									detail={row.detail}
								>
									{#snippet value()}{row.value}{/snippet}
								</MapPanelRow>
							{/each}
						</ul>
						{#if session.listed.length > session.limit}
							<Button variant="outline" size="cta-sm" class="min-h-11" onclick={session.showMore}
								>{tr('Show 12 more', 'Afficher 12 de plus')}</Button
							>
						{/if}
					</section>
				{/if}
				{#if session.presentation.methodNote}
					<p class="text-muted-foreground" data-record-method>
						{session.presentation.methodNote}
					</p>
				{/if}
				{@render findMark()}
			{:else if !session.noMeasuredDays}
				<p>
					{tr(
						'No locations are available for this selection.',
						'Aucun emplacement disponible pour cette sélection.',
					)}
				</p>
			{/if}
		{/if}
	{/if}
{/snippet}

{#snippet recordContent(stamp: Snippet | undefined)}
	<div
		class="record-panel"
		bind:this={panelEl}
		data-record-selection-open={session.hasSelection ? 'true' : undefined}
	>
		{@render recordBody(stamp)}
	</div>
{/snippet}

{@render children?.(layer === 'live' ? undefined : recordContent, session.answerView.headline)}

<style>
	.record-panel {
		display: grid;
		gap: calc(var(--spacing) * 2);
		color: var(--foreground);
		font-size: var(--text-small);
		line-height: 1.35;
	}
	.record-panel .map-record-list-title {
		font-size: var(--text-control);
	}
	.record-near-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		padding: 0.25rem 0.5rem 0.25rem 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		background: var(--muted);
	}
	.record-near-label {
		min-width: 0;
		font-weight: 600;
		overflow-wrap: anywhere;
	}
	.record-detail-identity {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.record-detail-kind {
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}
	.record-detail-title {
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		color: var(--foreground);
	}
	.record-detail-sub {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		color: var(--muted-foreground);
	}
	.record-detail-sub :global(.record-detail-tag) {
		font-family: var(--font-mono);
		white-space: nowrap;
	}
	.record-detail-metric {
		font-family: var(--font-heading);
		line-height: 1.1;
	}
	.record-detail-lines {
		display: grid;
		gap: 0.125rem;
		font-variant-numeric: tabular-nums;
	}
	.record-serving-lines,
	.record-detail-links {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem 0.75rem;
	}
	.record-line-pill {
		display: inline-flex;
		align-items: center;
		min-height: var(--size-tap-min);
		padding-inline: 0.5rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--muted);
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 600;
	}
	p,
	h2,
	ul {
		margin: 0;
	}
	h2 {
		font-size: inherit;
		font-weight: 700;
	}
	ul {
		list-style: none;
		padding: 0;
	}
	button,
	.record-link {
		min-height: var(--size-tap-min);
		text-align: start;
	}
	.record-link {
		display: inline-flex;
		align-items: center;
		width: fit-content;
	}
	.results {
		max-height: 8rem;
		overflow: auto;
		overscroll-behavior: contain;
	}
	.results button {
		width: 100%;
		padding-inline: 0.25rem;
	}
</style>
