<script lang="ts">
	import { ChevronToggle } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import * as Collapsible from '@yesid/ui/collapsible';
	import type { Locale } from '#lib/i18n/index.ts';
	import { agencyName, alertsNotPublished } from '#lib/site/presenter.ts';
	import type { RouteIndexEntry, Vehicle } from '#lib/schemas/index.ts';
	import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { mapCopy } from './map.copy';
	import type { MapFilterController } from './mapFilterController.svelte';
	import MapFilters from './MapFilters.svelte';
	import MapLinePicker from './MapLinePicker.svelte';
	import MapMotionControl from './MapMotionControl.svelte';
	import MapReadingFields from './MapReadingFields.svelte';

	interface Props {
		filters: MapFilterController;
		open?: boolean;
		locale: Locale;
		copy: ReturnType<typeof mapCopy>;
		occupancyAvailable: boolean;
		v1Provider: PublicCity | null | undefined;
		providerName: string;
		routesIndex: readonly RouteIndexEntry[];
		stops: readonly SlimStopEntry[];
		vehicles?: readonly Vehicle[];
		onLocateMe: () => void;
		onOpenAddress: () => void;
	}

	let {
		filters,
		open = $bindable(false),
		locale,
		copy,
		occupancyAvailable,
		v1Provider,
		providerName,
		routesIndex,
		stops,
		vehicles = [],
		onLocateMe,
		onOpenAddress,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
</script>

{#snippet readingFilterHeader()}
	<div class="grid min-w-0 grid-cols-1 gap-2">
		<div class="grid gap-1" data-map-reading-line-picker>
			<span class="text-sm font-medium" aria-hidden="true">{tr('Line', 'Ligne')}</span>
			<MapLinePicker
				routes={filters.availableLineOptions}
				{locale}
				label={tr('Add a line filter', 'Ajouter une ligne au filtre')}
				placeholder={tr('Add a line', 'Ajouter')}
				additive
				onchange={(value) => {
					if (value) filters.addReadingLine(value);
				}}
			/>
		</div>
		<MapReadingFields
			store={filters.store}
			direction={filters.isRecordLayer && filters.recordDirection === '0'
				? 0
				: filters.isRecordLayer && filters.recordDirection === '1'
					? 1
					: undefined}
			directions={filters.readingDirections}
			hasOneLine={filters.readingLineIds.length === 1}
			onDirection={filters.changeReadingDirection}
			{locale}
		/>
		{#if !filters.isRecordLayer}<MapMotionControl {locale} {copy} />{/if}
	</div>
{/snippet}

<div class="contents" data-map-controls data-ripple-exempt>
	<div class="grid w-full grid-cols-2 gap-1.5">
		<Button
			variant="outline"
			size="sm"
			class="min-h-11 px-1.5 py-1 leading-tight"
			wrap
			onclick={onLocateMe}>{copy.nearMe}</Button
		>
		<Button
			variant="outline"
			size="sm"
			class="min-h-11 px-1.5 py-1 leading-tight"
			wrap
			onclick={onOpenAddress}
		>
			{tr('Near an address', 'Près d’une adresse')}
		</Button>
	</div>
	<Collapsible.Root bind:open class="w-full" data-map-filter-disclosure>
		<Collapsible.Trigger>
			{#snippet child({ props })}
				<Button
					{...props}
					variant="ghost"
					size="sm"
					class="min-h-11 w-full justify-between"
					data-map-filter-trigger
					wrap
				>
					{tr('Map filters', 'Filtres de la carte')}
					<ChevronToggle {open} size="sm" />
				</Button>
			{/snippet}
		</Collapsible.Trigger>
		<Collapsible.Content>
			<MapFilters
				{occupancyAvailable}
				store={filters.store}
				alertsAvailable={filters.alertsAvailable}
				officialAlertsUrl={v1Provider?.alert_links[locale]}
				alertsUnavailableReason={v1Provider && !filters.alertsAvailable
					? `${tr('No notices to filter:', 'Aucun avis à filtrer\u00a0:')} ${alertsNotPublished(agencyName(providerName, v1Provider), locale, Boolean(v1Provider?.alert_links[locale]))}`
					: undefined}
				{locale}
				routes={routesIndex}
				{stops}
				{vehicles}
				record={filters.isRecordLayer}
				focusedLine={filters.focusedReadingLine}
				onremoveline={filters.removeReadingLine}
				onclear={filters.clearReadingFilters}
				header={readingFilterHeader}
			/>
			{#if !filters.isRecordLayer && filters.legendDetails.note}<p
					class="text-sm text-muted-foreground"
				>
					{filters.legendDetails.note}
				</p>{/if}
		</Collapsible.Content>
	</Collapsible.Root>
</div>

<style>
	[data-map-reading-line-picker] {
		container-type: inline-size;
	}
	/* Cap leading input inset in px so 200% text keeps room for the line placeholder. */
	[data-map-reading-line-picker] :global(.combobox-input) {
		padding-inline-start: min(0.75rem, 12px);
	}
	@container (inline-size < 14rem) {
		[data-map-reading-line-picker] :global(.combobox-input) {
			padding-inline-start: 8px;
			padding-inline-end: var(--size-tap-min);
		}
	}
</style>
