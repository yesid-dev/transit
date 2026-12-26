<script lang="ts">
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { Combobox } from '@yesid/ui/combobox';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { LiveMapChoice } from '#lib/search/liveMapChoice.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
	import { lineName } from '#lib/site/presenter.ts';
	import { lineLabel, stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import type { RouteIndexEntry } from '#lib/schemas/index.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { LiveTripOption } from './mapReportState.svelte';
	import { MAP_SELECTION_DETAIL_COPY } from './mapSelectionDetail.copy';
	import { detailStopName } from './mapSelectionDetail.logic';
	import type { MapSelection, MapSelectionDetail } from './mapSelectionSession.svelte';
	import MapSelectionSummary from './MapSelectionSummary.svelte';

	interface Props {
		detail: MapSelectionDetail | null;
		selectionKind: MapSelection['kind'] | undefined;
		routesIndex: readonly RouteIndexEntry[];
		nextStopFeedGap: string | null;
		locale: Locale;
		timeZone: string | undefined;
		url: URL;
		city: string;
		provider: PublicCity | null | undefined;
		vehiclesInView: number | null;
		notReporting: boolean;
		detailLineId: string | null;
		chosenTrip: string | undefined;
		tripOptions: readonly LiveTripOption[];
		onclose: () => void;
		onchoose: (choice: LiveMapChoice) => void;
	}

	let {
		detail,
		selectionKind,
		routesIndex,
		nextStopFeedGap,
		locale,
		timeZone,
		url,
		city,
		provider,
		vehiclesInView,
		notReporting,
		detailLineId,
		chosenTrip,
		tripOptions,
		onclose,
		onchoose,
	}: Props = $props();

	const display = transitDisplay();
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const selectionCopy = $derived(MAP_SELECTION_DETAIL_COPY[locale]);
	const routeTitle = $derived.by(() => {
		if (!detail || detail.kind !== 'route') return '';
		const entry = routesIndex.find((r) => r.id === detail.id);
		const short = entry?.short?.trim() || '';
		const sharedShort =
			Boolean(short) && routesIndex.filter((r) => r.short?.trim() === short).length > 1;
		if (!sharedShort) return lineLabel(detail.id, routesIndex);
		const named = display.lineName(detail.id, detail.route.long);
		if (named.number) return named.label;
		const long = detail.route.long?.trim() || entry?.long?.trim() || '';
		return long
			? lineName(
					short,
					stopDisplayName(display.readName(long, locale)),
					() => lineLabel(detail.id, routesIndex),
					display.directory.spoken,
				).label
			: lineLabel(detail.id, routesIndex);
	});
</script>

<Card
	edge="neutral"
	class="gap-2 p-3 [min-inline-size:0] [&>*]:[min-inline-size:0]"
	data-slot="map-detail-overlay"
	data-selection-kind={selectionKind}
>
	<div class="flex items-baseline justify-between gap-2">
		<h2 class="text-lg font-semibold [min-inline-size:0]">
			<span class="detail-identity" data-slot="detail-identity" data-kind={detail?.kind}>
				{#if detail}
					<span class="detail-identity-kind"
						>{detail.kind === 'vehicle'
							? selectionCopy.vehicle
							: detail.kind === 'route'
								? selectionCopy.route
								: selectionCopy.stop}</span
					>
					<span class="detail-identity-title"
						>{detail.kind === 'vehicle'
							? (detail.vehicle.label ?? detail.vehicle.id)
							: detail.kind === 'route'
								? routeTitle
								: detailStopName(detail.stop, locale)}</span
					>
				{:else}
					<span class="detail-identity-title">{selectionCopy.alertLink}</span>
				{/if}
			</span>
		</h2>
		<Button
			variant="ghost"
			size="sm"
			class="min-h-11"
			data-map-detail-back
			aria-label={tr('Clear selection', 'Effacer la sélection')}
			onclick={onclose}
		>
			{tr('Clear', 'Effacer')}
		</Button>
	</div>
	{#if detail}
		<MapSelectionSummary
			{detail}
			{nextStopFeedGap}
			{locale}
			{timeZone}
			{url}
			{city}
			scheduleOnly={detail.kind === 'route' &&
				lineIsScheduleOnly(provider, detail.id, detail.route.type ?? null)}
			{vehiclesInView}
			{notReporting}
		/>
		{#if detailLineId}
			{@const line = detailLineId}
			{#if detail.kind === 'vehicle' || chosenTrip}
				<Button
					size="sm"
					variant="outline"
					class="min-h-11"
					onclick={() => onchoose({ kind: 'line', id: line })}
				>
					{tr('Show the whole line', 'Voir toute la ligne')}
				</Button>
			{/if}
			{#if tripOptions.length}
				<Combobox
					searchable
					fold={foldSearchText}
					label={tr('Trip on this line', 'Trajet sur cette ligne')}
					placeholder={tr('Choose a trip', 'Choisir un trajet')}
					clearLabel={tr('Clear trip', 'Effacer le trajet')}
					emptyLabel={tr('No matching trips', 'Aucun trajet correspondant')}
					options={tripOptions}
					value={chosenTrip ?? (detail.kind === 'vehicle' ? (detail.vehicle.trip ?? null) : null)}
					onValueChange={(trip) => onchoose({ kind: 'line', id: line, ...(trip ? { trip } : {}) })}
				/>
			{/if}
		{/if}
	{/if}
</Card>

<style>
	.detail-identity {
		display: grid;
		gap: 0.125rem;
		min-width: 0;
	}
	.detail-identity-kind {
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}
	.detail-identity-title {
		min-width: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		color: var(--foreground);
	}
	.detail-identity[data-kind='vehicle'] .detail-identity-title,
	.detail-identity[data-kind='route'] .detail-identity-title {
		font-variant-numeric: tabular-nums;
	}
</style>
