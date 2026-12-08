<script lang="ts">
	import { Card } from '@yesid/ui/card';
	import { CheckboxRow } from '@yesid/ui/dashboard';
	import FilterChip from '#lib/components/shared/FilterChip.svelte';
	import { Separator } from '@yesid/ui/separator';
	import { Button } from '@yesid/ui/button';
	import { RoutePlate } from '@yesid/ui/brand';
	import { officialAlertsLabel } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	const { line, readName } = transitDisplay();
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { intl, type Locale } from '#lib/i18n/index.ts';
	import BusFrontIcon from '@lucide/svelte/icons/bus-front';
	import RouteIcon from '@lucide/svelte/icons/route';
	import TicketIcon from '@lucide/svelte/icons/ticket';
	import XIcon from '@lucide/svelte/icons/x';
	import { tick, type Snippet } from 'svelte';
	import {
		visibleEntityKinds,
		type AlertEntityKind,
		type EntityKind,
		type FilterStore,
	} from '#lib/filters/index.ts';
	import type { RouteIndexEntry, StopIndexEntry, Vehicle } from '#lib/schemas/index.ts';
	import { OCCUPANCY_CODES, STATUS_CODES } from '#lib/schemas/types.ts';
	import { OCCUPANCY_LABELS } from '#lib/providers/enumLabels.ts';
	import { mapOccupancyColour } from '#lib/components/map/vehicleSprites.ts';
	import { mapStatusLabel } from './mapStatusLabels';
	import { mapPanelReadingCount } from '#lib/filters/mapReadings.ts';
	import { STATUS_GLYPH, occupancyGlyph, statusVar } from '#lib/components/dataviz/tokens.ts';
	import MapFilterGroup from './MapFilterGroup.svelte';
	import type { MapFilterGroupKind } from './MapFilterGroup.svelte';
	import MarkerGlyph from './MarkerGlyph.svelte';
	import { copy as MAP_COPY } from './map.copy';

	interface Props {
		store: FilterStore;
		locale: Locale;
		alertsAvailable?: boolean;
		alertsUnavailableReason?: string;
		officialAlertsUrl?: string;
		occupancyAvailable?: boolean;
		routes?: readonly RouteIndexEntry[];
		focusedLine?: string;
		onremoveline?: (id: string) => void;
		onclear?: () => void;
		stops?: readonly StopIndexEntry[];
		vehicles?: readonly Vehicle[];
		header?: Snippet;
		record?: boolean;
		class?: string;
	}

	let {
		store,
		locale,
		alertsAvailable = true,
		alertsUnavailableReason,
		officialAlertsUrl,
		occupancyAvailable = true,
		routes = [],
		focusedLine,
		onremoveline,
		onclear,
		stops = [],
		vehicles = [],
		header,
		record = false,
		class: className = '',
	}: Props = $props();

	let rootEl = $state<HTMLDivElement | null>(null);
	const groupOpen = $state<Record<MapFilterGroupKind, boolean>>({
		markers: true,
		alerts: true,
		active: false,
		status: true,
		crowding: true,
	});
	let previousSelectedCount = 0;

	const t = $derived(MAP_COPY[locale]);
	const collator = $derived(intl.collator(locale, { numeric: true, sensitivity: 'base' }));
	const routeById = $derived(new Map(routes.map((route) => [route.id, route])));
	const stopById = $derived(
		record || store.stops.size === 0 ? null : new Map(stops.map((stop) => [stop.id, stop])),
	);
	const vehicleById = $derived(
		record || store.vehicles.size === 0
			? null
			: new Map(vehicles.map((vehicle) => [vehicle.id, vehicle])),
	);
	const vehicleDisplay = (id: string) => vehicleById?.get(id)?.label ?? id;
	const selectedRouteIds = $derived(
		[...new Set([...store.routes, ...(focusedLine ? [focusedLine] : [])])].sort((a, b) =>
			collator.compare(a, b),
		),
	);
	const selectedRoutes = $derived(
		selectedRouteIds.map((id) => routeById.get(id) ?? fallbackRoute(id)),
	);
	const selectedStopIds = $derived(
		record ? [] : Array.from(store.stops).sort((a, b) => collator.compare(a, b)),
	);
	const selectedStops = $derived(
		selectedStopIds.map((id) => stopById?.get(id) ?? fallbackStop(id)),
	);
	const selectedVehicleIds = $derived(
		record
			? []
			: Array.from(store.vehicles).sort((a, b) =>
					collator.compare(vehicleDisplay(a), vehicleDisplay(b)),
				),
	);
	const selectedTripIds = $derived(
		record ? [] : Array.from(store.trips).sort((a, b) => collator.compare(a, b)),
	);
	const selectedCount = $derived(
		selectedStops.length + selectedVehicleIds.length + selectedTripIds.length,
	);
	const visibleMarkers = $derived(visibleEntityKinds(store.state));
	const readingCount = $derived(mapPanelReadingCount(store.state.mapReadings));
	const filterCount = $derived(
		readingCount +
			(record
				? selectedRoutes.length
				: selectedRoutes.length +
					store.chips.length -
					store.routes.size +
					Number(Boolean(store.state.showOutOfService)) +
					Number(visibleMarkers.length === 0)),
	);
	const entityOptions = $derived([
		{ kind: 'vehicle', label: t.entityVehicle },
		{ kind: 'stop', label: t.entityStop, stop: true },
	] satisfies { kind: EntityKind; label: string; stop?: boolean }[]);
	const alertOptions = $derived([
		{ kind: 'has_alert', label: t.alertHas, aria: t.alertHasAria },
	] satisfies { kind: AlertEntityKind; label: string; aria: string }[]);

	$effect(() => {
		const count = selectedCount;
		if (count > 0 && previousSelectedCount === 0) groupOpen.active = true;
		if (count === 0) groupOpen.active = false;
		previousSelectedCount = count;
	});

	function fallbackRoute(id: string): RouteIndexEntry {
		return { id, short: line(id), type: 3 };
	}

	function fallbackStop(id: string): StopIndexEntry {
		return { id, name: id, lat: 0, lon: 0, code: id };
	}

	function stopDisplay(stop: StopIndexEntry): string {
		if (stop.name === stop.id) return stop.code ?? stop.id;
		return stop.code ? `${stopDisplayName(stop.name)} · ${stop.code}` : stopDisplayName(stop.name);
	}

	const toggleGroup = (kind: MapFilterGroupKind) => (groupOpen[kind] = !groupOpen[kind]);

	async function focusAfterRemoval(): Promise<void> {
		await tick();
		const active = rootEl?.querySelector<HTMLElement>(
			'[data-filter-group="active"] [data-slot="map-filter-trigger"]',
		);
		const markers = rootEl?.querySelector<HTMLElement>(
			'[data-filter-group="markers"] [data-slot="map-filter-trigger"]',
		);
		(active ?? markers)?.focus();
	}

	async function clearFilters(): Promise<void> {
		if (onclear) onclear();
		else store.clear();
		await tick();
		rootEl
			?.closest('[data-map-filter-disclosure]')
			?.querySelector<HTMLElement>('[data-map-filter-trigger]')
			?.focus();
	}

	async function removeRoute(route: RouteIndexEntry): Promise<void> {
		if (onremoveline) onremoveline(route.id);
		else store.removeRoute(route.id);
		await tick();
		rootEl?.querySelector<HTMLElement>('[data-map-reading-line-picker] button')?.focus();
	}

	async function removeStop(stop: StopIndexEntry): Promise<void> {
		store.removeStop(stop.id);
		await focusAfterRemoval();
	}

	async function removeVehicle(id: string): Promise<void> {
		store.removeVehicle(id);
		await focusAfterRemoval();
	}

	async function removeTrip(id: string): Promise<void> {
		store.removeTrip(id);
		await focusAfterRemoval();
	}

	function toggleStatus(code: (typeof STATUS_CODES)[number]): void {
		store.toggleStatus(code);
	}

	function toggleOccupancy(code: (typeof OCCUPANCY_CODES)[number]): void {
		store.toggleOccupancy(code);
	}

	function toggleAlert(kind: AlertEntityKind): void {
		store.toggleAlert(kind);
	}
</script>

<Card
	bind:ref={rootEl}
	class="map-filters {className}"
	data-presentation="drawer"
	role="group"
	aria-label={t.filterTitle}
>
	<div class="mf-expanded">
		<div class="mf-controls">
			<div class="mf-head">
				<span class="mf-title">{t.filterTitle}</span>
				{#if filterCount > 0}
					<span class="mf-head-count">{filterCount}</span>
				{/if}
				{#if selectedRoutes.length > 0 || (record ? filterCount > 0 : !store.isEmpty)}
					<Button
						variant="ghost"
						size="sm"
						type="button"
						class="mf-clear"
						onclick={() => void clearFilters()}
					>
						<XIcon size={15} strokeWidth={2.35} aria-hidden="true" />
						<span>{t.filterClear}</span>
					</Button>
				{/if}
			</div>
			{#if selectedRoutes.length || header}
				<Separator decorative />
				<div class="mf-header" data-testid="map-filter-header">
					{#if selectedRoutes.length}
						<div
							class="mf-active-set"
							data-map-selected-lines
							role="group"
							aria-label={t.modeRoutes}
						>
							<span class="mf-active-label"><RouteIcon size={13} />{t.modeRoutes}</span>
							<div class="mf-chips">
								{#each selectedRoutes as route (route.id)}
									{@const name =
										route.long && route.long !== route.short ? readName(route.long, locale) : ''}
									{@const remove =
										locale === 'fr'
											? `Retirer la ligne ${route.short}`
											: `Remove line ${route.short}`}
									<Button
										type="button"
										variant="outline"
										size="sm"
										class="mf-line-chip min-h-11 min-w-11 max-w-full justify-between gap-[min(0.5rem,8px)] px-[min(0.5rem,8px)] text-start [overflow-wrap:break-word]"
										wrap
										aria-label={name ? `${remove}, ${name}` : remove}
										onclick={() => void removeRoute(route)}
									>
										<span class="mf-line-chip-main">
											<RoutePlate code={route.short} />
											{#if name}
												<span class="mf-line-chip-name">{name}</span>
											{/if}
										</span>
										<span class="shrink-0" aria-hidden="true">×</span>
									</Button>
								{/each}
							</div>
						</div>
					{/if}
					{@render header?.()}
				</div>
			{/if}
		</div>

		{#if !record || selectedCount > 0}
			<Separator decorative />
			<div class="mf-body">
				{#if !record}
					<MapFilterGroup
						kind="markers"
						label={t.legendTitle}
						open={groupOpen.markers}
						ontoggle={() => toggleGroup('markers')}
					>
						<div class="mf-chips mf-entity-chips">
							<CheckboxRow
								type="button"
								class="mf-chip"
								data-on={!!store.state.showOutOfService}
								checked={!!store.state.showOutOfService}
								onCheckedChange={() => store.toggleOutOfService()}
								>{t.outOfServiceVehicles}</CheckboxRow
							>
							{#each entityOptions as item (item.kind)}
								<CheckboxRow
									type="button"
									class="mf-chip mf-shape-chip"
									data-on={visibleMarkers.includes(item.kind)}
									aria-label={item.label}
									checked={visibleMarkers.includes(item.kind)}
									onCheckedChange={() => store.toggleMarker(item.kind)}
								>
									<span class:mf-shape-stop={item.stop} class="mf-glyph">
										<MarkerGlyph kind={item.kind} />
									</span>
									<span class="mf-chip-text">{item.label}</span>
								</CheckboxRow>
							{/each}
						</div>
					</MapFilterGroup>

					{#if alertsAvailable}
						<MapFilterGroup
							kind="alerts"
							label={t.modeAlerts}
							open={groupOpen.alerts}
							ontoggle={() => toggleGroup('alerts')}
						>
							<div class="mf-chips">
								{#each alertOptions as item (item.kind)}
									<CheckboxRow
										type="button"
										class="mf-chip mf-alert-chip"
										data-on={store.alerts.includes(item.kind)}
										checked={store.alerts.includes(item.kind)}
										style="--chip:var(--dataviz-severity-high)"
										onCheckedChange={() => toggleAlert(item.kind)}
									>
										<span class="mf-swatch"></span>
										<span class="mf-chip-text">{item.label}</span>
										<span class="sr-only"> {item.aria}</span>
									</CheckboxRow>
								{/each}
							</div>
						</MapFilterGroup>
					{:else}
						<p>{alertsUnavailableReason ?? t.alertFilterUnavailable}</p>
						{#if officialAlertsUrl}<a
								class="inline-flex min-h-11 items-center text-primary underline"
								href={officialAlertsUrl}>{officialAlertsLabel(locale)}</a
							>{/if}
					{/if}
				{/if}

				{#if selectedCount > 0}
					<MapFilterGroup
						kind="active"
						label={t.activeTitle}
						open={groupOpen.active}
						count={selectedCount}
						ontoggle={() => toggleGroup('active')}
					>
						<div class="mf-active-groups">
							{#if selectedStops.length > 0}
								<div class="mf-active-set">
									<span class="mf-active-label">{t.modeStops}</span>
									<div class="mf-chips">
										{#each selectedStops as stop (stop.id)}
											<FilterChip
												type="button"
												class="mf-chip"
												data-on="true"
												aria-label="{t.filterRemove} {stopDisplay(stop)}"
												style="--chip:var(--accent)"
												onclick={() => void removeStop(stop)}
											>
												<span class="mf-chip-text">{stopDisplay(stop)}</span><span
													aria-hidden="true">×</span
												>
											</FilterChip>
										{/each}
									</div>
								</div>
							{/if}
							{#if selectedVehicleIds.length > 0}
								<div class="mf-active-set">
									<span class="mf-active-label"><BusFrontIcon size={13} />{t.modeVehicles}</span>
									<div class="mf-chips">
										{#each selectedVehicleIds as vehicleId (vehicleId)}
											{@const displayId = vehicleDisplay(vehicleId)}
											<FilterChip
												type="button"
												class="mf-chip"
												data-on="true"
												aria-label="{t.filterRemove} {t.vehicleLabel} {displayId}"
												style="--chip:var(--primary)"
												onclick={() => void removeVehicle(vehicleId)}
											>
												<span class="mf-chip-text">{t.vehicleLabel} {displayId}</span><span
													aria-hidden="true">×</span
												>
											</FilterChip>
										{/each}
									</div>
								</div>
							{/if}
							{#if selectedTripIds.length > 0}
								<div class="mf-active-set">
									<span class="mf-active-label"><TicketIcon size={13} />{t.modeTrips}</span>
									<div class="mf-chips">
										{#each selectedTripIds as tripId (tripId)}
											<FilterChip
												type="button"
												class="mf-chip"
												data-on="true"
												aria-label="{t.filterRemove} {t.tripLabel} {tripId}"
												style="--chip:var(--primary)"
												onclick={() => void removeTrip(tripId)}
											>
												<span class="mf-chip-text">{t.tripLabel} {tripId}</span><span
													aria-hidden="true">×</span
												>
											</FilterChip>
										{/each}
									</div>
								</div>
							{/if}
						</div>
					</MapFilterGroup>
				{/if}

				{#if !record}
					<MapFilterGroup
						kind="status"
						label={t.modeStatus}
						help={t.statusHelp}
						open={groupOpen.status}
						ontoggle={() => toggleGroup('status')}
					>
						<div class="mf-chips">
							{#each STATUS_CODES as code (code)}
								<CheckboxRow
									type="button"
									class="mf-chip"
									data-on={store.status.includes(code)}
									aria-label={mapStatusLabel(locale, code)}
									checked={store.status.includes(code)}
									style="--chip:{statusVar(code)}"
									onCheckedChange={() => toggleStatus(code)}
								>
									<span class="mf-swatch"></span>
									<span
										class="mf-state-glyph"
										data-m6d-glyph-kind="status"
										data-m6d-glyph-code={code}
										aria-hidden="true">{STATUS_GLYPH[code]}</span
									>
									<span class="mf-chip-text">{mapStatusLabel(locale, code)}</span>
								</CheckboxRow>
							{/each}
						</div>
					</MapFilterGroup>

					{#if occupancyAvailable}<MapFilterGroup
							kind="crowding"
							label={t.modeOccupancy}
							open={groupOpen.crowding}
							ontoggle={() => toggleGroup('crowding')}
						>
							<div class="mf-chips">
								{#each OCCUPANCY_CODES as code (code)}
									<CheckboxRow
										type="button"
										class="mf-chip"
										data-on={store.occupancy.includes(code)}
										aria-label={OCCUPANCY_LABELS[locale][code]}
										checked={store.occupancy.includes(code)}
										style="--chip:{mapOccupancyColour(code)}"
										onCheckedChange={() => toggleOccupancy(code)}
									>
										<span class="mf-swatch"></span>
										<span
											class="mf-state-glyph"
											data-m6d-glyph-kind="crowding"
											data-m6d-glyph-code={code}
											aria-hidden="true">{occupancyGlyph(code)}</span
										>
										<span class="mf-chip-text">{OCCUPANCY_LABELS[locale][code]}</span>
									</CheckboxRow>
								{/each}
							</div>
						</MapFilterGroup>{/if}
				{/if}
			</div>
		{/if}
	</div>
</Card>

<style>
	:global(.map-filters) {
		padding: 0;
		gap: 0;
		--mf-control-size: 2rem;
		--mf-swatch-size: 0.7rem;
		position: relative;
		display: flex;
		flex-direction: column;
	}

	:global(.mf-expanded) {
		display: flex;
		min-height: 0;
		flex: none;
		flex-direction: column;
		gap: 0.75rem;
	}

	:global(.mf-chips.mf-entity-chips) {
		padding-inline: 0;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.375rem;
	}

	:global(.mf-controls) {
		display: flex;
		flex: none;
		flex-direction: column;
		gap: 0.5rem;
		min-width: 0;
		padding-bottom: 0.5rem;
	}

	:global(.mf-head) {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		min-width: 0;
	}

	:global(.mf-title) {
		min-width: 0;
		overflow: hidden;
		font-family: var(--font-sans);
		font-size: var(--text-mono);
		font-weight: 600;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	:global(.mf-head-count) {
		display: inline-grid;
		min-width: 1.4rem;
		height: 1.4rem;
		place-items: center;
		margin-left: auto;
		padding: 0 0.375rem;
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-variant-numeric: tabular-nums;
		color: var(--primary-foreground);
		background: var(--primary);
		border-radius: var(--radius-pill);
	}

	:global(.mf-clear) {
		display: inline-flex;
		flex-shrink: 0;
		white-space: nowrap;
		align-items: center;
		justify-content: flex-start;
		min-height: 44px;
		gap: 0.25rem;
		padding: 0.375rem 0;
		font-family: var(--font-sans);
		font-size: var(--text-micro);
		font-weight: 700;
		color: var(--primary);
		background: transparent;
		border: 0;
		border-radius: var(--radius-sm);
		cursor: pointer;
	}

	:global(.mf-header) {
		display: flex;
		min-width: 0;
		flex-direction: column;
		gap: 0.5rem;
		padding-top: 0.125rem;
	}

	:global(.mf-body) {
		display: flex;
		min-width: 0;
		flex-direction: column;
		gap: 0.5rem;
	}

	:global(.mf-chips) {
		display: grid;
		min-width: 0;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.375rem;
		padding: 0;
	}

	:global(.mf-chip) {
		font-family: var(--font-sans);
		display: flex;
		align-items: center;
		justify-content: flex-start;
		width: 100%;
		min-block-size: var(--size-tap-min);
		gap: 0.5rem;
		padding: 0.375rem 0.75rem 0.375rem 0.5rem;
		overflow: hidden;
		font-size: var(--text-caption);
		color: var(--muted-foreground);
		text-align: left;
		background: color-mix(in srgb, var(--muted) 70%, transparent);
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-pill);
		cursor: pointer;
		transition:
			color var(--duration-fast) var(--ease-default),
			border-color var(--duration-fast) var(--ease-default),
			background-color var(--duration-fast) var(--ease-default),
			box-shadow var(--duration-fast) var(--ease-default);
	}

	:global(.mf-chip:hover) {
		color: var(--foreground);
		background: color-mix(in srgb, var(--chip, var(--primary)) 12%, var(--muted) 88%);
		border-color: color-mix(in srgb, var(--chip, var(--primary)) 48%, var(--border) 52%);
	}

	:global(.mf-chip[data-on='true']) {
		color: var(--foreground);
		font-weight: 600;
		background: color-mix(in srgb, var(--chip, var(--primary)) 20%, var(--card));
		border-color: var(--chip, var(--primary));
		box-shadow: 0 0 0 1px color-mix(in srgb, var(--chip, var(--primary)) 28%, transparent);
	}

	:global(.mf-chip-text) {
		min-width: 0;
		white-space: normal;
		word-break: normal;
		overflow-wrap: normal;
	}

	:global(.mf-swatch) {
		width: var(--mf-swatch-size);
		height: var(--mf-swatch-size);
		flex: none;
		background: var(--chip, var(--primary));
		border-radius: 50%;
		box-shadow: 0 0 0 1px color-mix(in srgb, var(--chip, var(--primary)) 55%, transparent);
	}

	:global(.mf-glyph) {
		display: inline-grid;
		width: 1.4rem;
		height: 1.4rem;
		place-items: center;
		padding: 0.125rem;
		flex: none;
		color: var(--primary);
		--marker-glyph-cut: var(--card);
		background: color-mix(in srgb, var(--primary) 16%, transparent);
		border: 1px solid color-mix(in srgb, var(--primary) 36%, transparent);
		border-radius: var(--radius-sm);
	}

	:global(.mf-shape-stop) {
		color: var(--map-stop-fill);
		background: color-mix(in srgb, var(--map-stop-fill) 16%, transparent);
		border-color: color-mix(in srgb, var(--map-stop-fill) 36%, transparent);
	}

	:global(.mf-alert-chip) {
		--chip: var(--dataviz-severity-high);
	}

	:global(.mf-active-groups) {
		display: grid;
		gap: 0.625rem;
	}

	:global(.mf-active-set) {
		display: grid;
		gap: 0.25rem;
	}

	:global(.mf-active-label) {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		padding-left: 0;
		font-family: var(--font-sans);
		font-size: var(--text-caption);
		color: var(--muted-foreground);
	}

	:global(.map-filters[data-presentation='drawer']) {
		width: 100%;
		max-width: none;
		max-height: none;
		background: transparent;
		border: 0;
		border-radius: 0;
		box-shadow: none;
		backdrop-filter: none;
		-webkit-backdrop-filter: none;
		overflow: visible;
	}

	:global(.map-filters[data-presentation='drawer'] .mf-expanded) {
		width: 100%;
		max-width: none;
		max-height: none;
		padding: 0;
	}

	:global(.map-filters[data-presentation='drawer'] .mf-controls) {
		display: contents;
	}

	:global(.map-filters[data-presentation='drawer'] .mf-head) {
		position: sticky;
		top: 0;
		z-index: 1;
		padding: 0.75rem 0 0.625rem;
		background: color-mix(in srgb, var(--card) 96%, transparent);
	}

	:global(.map-filters[data-presentation='drawer'] .mf-header) {
		padding: 0.5rem 0 0.625rem;
	}

	:global(.map-filters[data-presentation='drawer'] .mf-body) {
		padding: calc(var(--spacing) * 2) 0;
	}

	:global(.map-filters[data-presentation='drawer'] .mf-chip[role='checkbox']) {
		min-height: 44px;
	}

	@media (prefers-reduced-motion: reduce) {
		:global(.mf-chip) {
			transition: none;
		}
	}

	:global(.mf-chip[role='checkbox']) {
		/* Match CheckboxRow's first-line alignment instead of .mf-chip's centered pill rule, and keep
		   1-line rows centered inside the 44px tap floor with border: 0. */
		align-items: flex-start;
		padding-block: max(0.375rem, calc((var(--size-tap-min) - 1lh) / 2));
		padding-inline: 0;
		border: 0;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		color: var(--foreground);
	}
	:global(.mf-chip[role='checkbox'] .mf-state-glyph) {
		align-self: flex-start;
	}
	:global(.mf-shape-chip[role='checkbox']) {
		padding-block: max(0.375rem, calc((var(--size-tap-min) - max(1lh, 1.4rem)) / 2));
	}
	:global(.mf-shape-chip[role='checkbox'] .dashboard-checkbox-box) {
		block-size: max(1lh, 1.4rem);
	}
	:global(.mf-chip[role='checkbox'] .mf-swatch) {
		display: none;
	}
	:global(.mf-active-set .mf-chips) {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.375rem;
	}

	:global(.mf-line-chip-main) {
		display: flex;
		flex: 1 1 auto;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem min(0.5rem, 8px);
		min-inline-size: 0;
	}

	:global(.mf-line-chip-name) {
		min-inline-size: 0;
		overflow-wrap: break-word;
	}

	:global(.mf-clear:focus-visible),
	:global(.mf-chip:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}
	:global(.map-filters [data-slot='button']) {
		height: auto;
	}
	:global(.map-filters .transit-filter-chip) {
		min-block-size: var(--size-tap-min);
		width: auto;
		border: 0;
		padding: 0;
		background: transparent;
		box-shadow: none;
		overflow: visible;
	}
	:global(.map-filters [data-slot='map-filter-trigger']) {
		justify-content: flex-start;
		width: 100%;
	}
</style>
