<script lang="ts">
	import type { HTMLButtonAttributes } from 'svelte/elements';
	import { tick, type Snippet } from 'svelte';
	import { ChevronToggle, RoutePlate } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import * as Collapsible from '@yesid/ui/collapsible';
	import { Combobox } from '@yesid/ui/combobox';
	import { CheckboxRow } from '@yesid/ui/dashboard';
	import { Separator } from '@yesid/ui/separator';
	import { prefersReducedMotion } from '@yesid/motion/stores/reducedMotion';
	import BusFrontIcon from '@lucide/svelte/icons/bus-front';
	import GaugeIcon from '@lucide/svelte/icons/gauge';
	import MapPinnedIcon from '@lucide/svelte/icons/map-pinned';
	import RouteIcon from '@lucide/svelte/icons/route';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import TicketIcon from '@lucide/svelte/icons/ticket';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import UsersRoundIcon from '@lucide/svelte/icons/users-round';
	import WavesIcon from '@lucide/svelte/icons/waves';
	import XIcon from '@lucide/svelte/icons/x';
	import FilterChip from '#lib/components/shared/FilterChip.svelte';
	import SwitchRow from '#lib/components/shared/SwitchRow.svelte';
	import { STATUS_GLYPH, occupancyGlyph, statusVar } from '#lib/components/dataviz/tokens.ts';
	import { mapOccupancyColour } from '#lib/components/map/vehicleSprites.ts';
	import { visibleEntityKinds, type AlertEntityKind, type EntityKind } from '#lib/filters/index.ts';
	import { getLocalizeHref, intl, type Locale } from '#lib/i18n/index.ts';
	import { OCCUPANCY_LABELS } from '#lib/providers/enumLabels.ts';
	import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { RouteIndexEntry, StopIndexEntry, Vehicle } from '#lib/schemas/index.ts';
	import { OCCUPANCY_CODES, STATUS_CODES } from '#lib/schemas/types.ts';
	import { agencyName, alertsNotPublished, officialAlertsLabel } from '#lib/site/presenter.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { livePause } from '#lib/live/livePause.ts';
	import { motionMode } from '#lib/stores/index.ts';
	import { copy as MAP_COPY, type MapCopy } from './map.copy';
	import type { MapFilterController } from './mapFilterController.svelte';
	import MapLinePicker from './MapLinePicker.svelte';
	import { mapStatusLabel } from './mapStatusLabels';
	import MarkerGlyph from './MarkerGlyph.svelte';

	type MapFilterGroupKind = 'markers' | 'alerts' | 'active' | 'status' | 'crowding';

	interface Props {
		filters: MapFilterController;
		open?: boolean;
		locale: Locale;
		copy?: MapCopy;
		occupancyAvailable?: boolean;
		v1Provider?: PublicCity | null;
		providerName?: string;
		routesIndex?: readonly RouteIndexEntry[];
		stops?: readonly SlimStopEntry[];
		vehicles?: readonly Vehicle[];
		onLocateMe: () => void;
		onOpenAddress: () => void;
		class?: string;
	}

	let {
		filters,
		open = $bindable(false),
		locale,
		copy: copyProp,
		occupancyAvailable = true,
		v1Provider,
		providerName = '',
		routesIndex = [],
		stops = [],
		vehicles = [],
		onLocateMe,
		onOpenAddress,
		class: className = '',
	}: Props = $props();

	const { line, readName } = transitDisplay();
	const localizeHref = getLocalizeHref();
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const t = $derived(copyProp ?? MAP_COPY[locale]);
	const uid = $props.id();
	const directionHintId = `${uid}-direction`;
	const motionHintId = `${uid}-motion`;

	let rootEl = $state<HTMLDivElement | null>(null);
	const groupOpen = $state<Record<MapFilterGroupKind, boolean>>({
		markers: true,
		alerts: true,
		active: false,
		status: true,
		crowding: true,
	});
	let previousSelectedCount = 0;

	const store = $derived(filters.store);
	const record = $derived(filters.isRecordLayer);
	const collator = $derived(intl.collator(locale, { numeric: true, sensitivity: 'base' }));
	const routeById = $derived(new Map(routesIndex.map((route) => [route.id, route])));
	const stopById = $derived(
		record || store.stops.size === 0 ? null : new Map(stops.map((stop) => [stop.id, stop])),
	);
	const vehicleById = $derived(
		record || store.vehicles.size === 0
			? null
			: new Map(vehicles.map((vehicle) => [vehicle.id, vehicle])),
	);
	const vehicleDisplay = (id: string) => vehicleById?.get(id)?.label ?? id;

	const selectedRoutes = $derived(
		[...filters.readingLineIds]
			.sort((a, b) => collator.compare(a, b))
			.map((id) => routeById.get(id) ?? { id, short: line(id), type: 3 }),
	);
	const selectedStops = $derived(
		record
			? []
			: Array.from(store.stops)
					.sort((a, b) => collator.compare(a, b))
					.map(
						(id) =>
							stopById?.get(id) ?? ({ id, name: id, lat: 0, lon: 0, code: id } as StopIndexEntry),
					),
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
	const filterCount = $derived(filters.activeFilterCount);
	const hasClearableFilters = $derived(
		selectedRoutes.length > 0 || (record ? filterCount > 0 : !store.isEmpty),
	);
	const markerActiveCount = $derived(
		Number(Boolean(store.state.showOutOfService)) + (2 - visibleMarkers.length),
	);

	// Direction picker reads normalized direction directly from mapFilterController.
	const hasOneLine = $derived(filters.readingLineIds.length === 1);
	const bothOption = $derived({ value: 'both', label: tr('Both directions', 'Les deux sens') });
	const directionChoices = $derived(
		hasOneLine
			? [
					bothOption,
					...filters.readingDirections.map(({ value, label }) => ({
						value: String(value),
						label,
					})),
				]
			: [bothOption],
	);
	const selectedDirection = $derived(
		!hasOneLine
			? 'both'
			: filters.readingDirections.length
				? filters.recordDirection === '0' || filters.recordDirection === '1'
					? filters.recordDirection
					: 'both'
				: null,
	);

	// Estimated position preference (Live mode only).
	const motionDisabled = $derived($prefersReducedMotion || livePause.paused);
	const smooth = $derived(motionMode.isSmooth && !motionDisabled);
	const explainHref = $derived(`${localizeHref('/metrics', locale)}#live-positions`);

	const alertsUnavailableReason = $derived(
		v1Provider && !filters.alertsAvailable
			? `${tr('No notices to filter:', 'Aucun avis à filtrer\u00a0:')} ${alertsNotPublished(agencyName(providerName, v1Provider), locale, Boolean(v1Provider.alert_links[locale]))}`
			: t.alertFilterUnavailable,
	);
	const officialAlertsUrl = $derived(v1Provider?.alert_links[locale]);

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

	function triggerButtonProps(raw: Record<string, unknown>): HTMLButtonAttributes {
		return raw as HTMLButtonAttributes;
	}

	function stopDisplay(stop: StopIndexEntry): string {
		if (stop.name === stop.id) return stop.code ?? stop.id;
		return stop.code ? `${stopDisplayName(stop.name)} · ${stop.code}` : stopDisplayName(stop.name);
	}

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
		filters.clearReadingFilters();
		await tick();
		rootEl
			?.closest('[data-map-filter-disclosure]')
			?.querySelector<HTMLElement>('[data-map-filter-trigger]')
			?.focus();
	}

	async function removeRoute(id: string): Promise<void> {
		filters.removeReadingLine(id);
		await tick();
		(
			rootEl?.querySelector<HTMLElement>('[data-map-reading-line-picker] input') ??
			rootEl?.querySelector<HTMLElement>('[data-map-reading-line-picker] button')
		)?.focus();
	}

	async function removeStop(id: string): Promise<void> {
		store.removeStop(id);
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
</script>

{#snippet filterSection(
	kind: MapFilterGroupKind,
	label: string,
	count: number,
	help: string | undefined,
	body: Snippet,
)}
	<fieldset
		class="mf-group"
		data-slot="map-filter-group"
		data-filter-group={kind}
		aria-label={label}
	>
		{#if kind !== 'markers'}
			<Separator decorative />
		{/if}
		<Collapsible.Root
			open={groupOpen[kind]}
			onOpenChange={(next) => {
				groupOpen[kind] = next;
			}}
		>
			<Collapsible.Trigger>
				{#snippet child({ props })}
					<Button
						{...triggerButtonProps(props)}
						variant="ghost"
						size="sm"
						type="button"
						class="mf-group-trigger min-h-11 w-full justify-start gap-2 px-0 text-start"
						data-slot="map-filter-trigger"
					>
						<span class="mf-group-badge" data-icon={kind} aria-hidden="true">
							{#if kind === 'markers'}
								<MapPinnedIcon size={14} strokeWidth={2.25} />
							{:else if kind === 'alerts'}
								<TriangleAlertIcon size={14} strokeWidth={2.25} />
							{:else if kind === 'active'}
								<RouteIcon size={14} strokeWidth={2.25} />
							{:else if kind === 'status'}
								<GaugeIcon size={14} strokeWidth={2.25} />
							{:else}
								<UsersRoundIcon size={14} strokeWidth={2.25} />
							{/if}
						</span>
						<span class="mf-group-label">{label}</span>
						{#if count > 0}
							<span class="mf-count-badge" data-slot="map-filter-count" aria-hidden="true"
								>{count}</span
							>
						{/if}
						<ChevronToggle
							open={groupOpen[kind]}
							size="sm"
							direction="right"
							class="ms-auto shrink-0"
						/>
					</Button>
				{/snippet}
			</Collapsible.Trigger>
			<Collapsible.Content>
				<div class="mf-group-body" data-slot="map-filter-content">
					{#if help}
						<p class="mf-group-help">{help}</p>
					{/if}
					{@render body()}
				</div>
			</Collapsible.Content>
		</Collapsible.Root>
	</fieldset>
{/snippet}

<div class="contents" data-map-controls>
	<div class="grid w-full grid-cols-2 gap-1.5">
		<Button
			variant="outline"
			size="sm"
			class="min-h-11 px-1.5 py-1 leading-tight"
			wrap
			onclick={onLocateMe}>{t.nearMe}</Button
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
					{...triggerButtonProps(props)}
					variant="ghost"
					size="sm"
					class="mf-disclosure-trigger min-h-11 w-full justify-between gap-2"
					data-map-filter-trigger
					wrap
				>
					<span class="mf-disclosure-label">
						<SlidersHorizontalIcon size={14} strokeWidth={2.2} aria-hidden="true" />
						<span>{tr('Map filters', 'Filtres de la carte')}</span>
					</span>
					<span class="mf-disclosure-end">
						{#if filterCount > 0}
							<span
								class="mf-count-badge mf-head-count"
								data-slot="map-filter-active-count"
								aria-hidden="true">{filterCount}</span
							>
						{/if}
						<ChevronToggle {open} size="sm" />
					</span>
				</Button>
			{/snippet}
		</Collapsible.Trigger>

		<Collapsible.Content>
			<div
				bind:this={rootEl}
				class="map-filters {className}"
				role="group"
				aria-label={t.filterTitle}
			>
				{#if hasClearableFilters}
					<div class="mf-summary-bar" data-slot="map-filter-summary">
						<span class="mf-summary-text">
							{filterCount > 0
								? tr(
										`${filterCount} active`,
										filterCount === 1 ? '1 actif' : `${filterCount} actifs`,
									)
								: t.filterTitle}
						</span>
						<Button
							variant="ghost"
							size="sm"
							type="button"
							class="mf-clear"
							onclick={() => void clearFilters()}
						>
							<XIcon size={14} strokeWidth={2.35} aria-hidden="true" />
							<span>{t.filterClear}</span>
						</Button>
					</div>
					<Separator decorative />
				{/if}

				<div class="mf-scope" data-testid="map-filter-header">
					<div class="mf-field" data-map-reading-line-picker>
						<span class="mf-field-label" aria-hidden="true">{tr('Line', 'Ligne')}</span>
						{#if selectedRoutes.length > 0}
							<div
								class="mf-selected-lines"
								data-map-selected-lines
								role="group"
								aria-label={t.modeRoutes}
							>
								{#each selectedRoutes as route (route.id)}
									{@const name =
										route.long && route.long !== route.short ? readName(route.long, locale) : ''}
									{@const removeLabel =
										locale === 'fr'
											? `Retirer la ligne ${route.short}`
											: `Remove line ${route.short}`}
									<Button
										type="button"
										variant="outline"
										size="sm"
										class="mf-line-chip min-h-11 min-w-11 max-w-full justify-between gap-[min(0.5rem,8px)] px-[min(0.5rem,8px)] text-start [overflow-wrap:break-word]"
										wrap
										aria-label={name ? `${removeLabel}, ${name}` : removeLabel}
										onclick={() => void removeRoute(route.id)}
									>
										<span class="mf-line-chip-main">
											<RoutePlate code={route.short} />
											{#if name}
												<span class="mf-line-chip-name">{name}</span>
											{/if}
										</span>
										<span class="shrink-0 text-muted-foreground" aria-hidden="true">×</span>
									</Button>
								{/each}
							</div>
						{/if}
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

					<div class="mf-field" data-map-direction-filter>
						<span class="mf-field-label">{tr('Direction', 'Sens')}</span>
						<Combobox
							searchable={false}
							clearable={false}
							disabled={!hasOneLine || !filters.readingDirections.length}
							label={tr('Direction', 'Sens')}
							describedBy={!hasOneLine ? directionHintId : undefined}
							placeholder={tr('Direction unavailable', 'Sens indisponible')}
							options={directionChoices}
							value={selectedDirection}
							onValueChange={(value) =>
								filters.changeReadingDirection(value === '0' ? 0 : value === '1' ? 1 : undefined)}
						/>
						{#if !hasOneLine}
							<p id={directionHintId} class="mf-hint">
								{tr('Pick one line first.', 'Choisissez d’abord une ligne.')}
							</p>
						{/if}
					</div>
				</div>

				{#if !record || selectedCount > 0}
					<Separator decorative />
					<div class="mf-groups">
						{#if !record}
							{#snippet markersBody()}
								<div class="mf-rows">
									<CheckboxRow
										type="button"
										class="mf-row"
										data-on={!!store.state.showOutOfService}
										checked={!!store.state.showOutOfService}
										onCheckedChange={() => store.toggleOutOfService()}
									>
										<span class="mf-chip-text">{t.outOfServiceVehicles}</span>
									</CheckboxRow>
									{#each entityOptions as item (item.kind)}
										<CheckboxRow
											type="button"
											class="mf-row mf-row-shape"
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
							{/snippet}
							{@render filterSection(
								'markers',
								t.legendTitle,
								markerActiveCount,
								undefined,
								markersBody,
							)}

							{#if filters.alertsAvailable}
								{#snippet alertsBody()}
									<div class="mf-rows">
										{#each alertOptions as item (item.kind)}
											<CheckboxRow
												type="button"
												class="mf-row"
												data-on={store.alerts.includes(item.kind)}
												checked={store.alerts.includes(item.kind)}
												style="--row-accent:var(--dataviz-severity-high)"
												onCheckedChange={() => store.toggleAlert(item.kind)}
											>
												<span class="mf-dot" aria-hidden="true"></span>
												<span class="mf-chip-text">{item.label}</span>
												<span class="sr-only"> {item.aria}</span>
											</CheckboxRow>
										{/each}
									</div>
								{/snippet}
								{@render filterSection(
									'alerts',
									t.modeAlerts,
									store.alerts.length,
									undefined,
									alertsBody,
								)}
							{:else}
								<Separator decorative />
								<div class="mf-unavailable">
									<p class="mf-hint">{alertsUnavailableReason}</p>
									{#if officialAlertsUrl}
										<a
											class="inline-flex min-h-11 items-center text-sm text-primary underline"
											href={officialAlertsUrl}>{officialAlertsLabel(locale)}</a
										>
									{/if}
								</div>
							{/if}
						{/if}

						{#if selectedCount > 0}
							{#snippet activeBody()}
								<div class="mf-active-groups">
									{#if selectedStops.length > 0}
										<div class="mf-active-set">
											<span class="mf-active-label">{t.modeStops}</span>
											<div class="mf-active-chips">
												{#each selectedStops as stop (stop.id)}
													<FilterChip
														type="button"
														class="mf-active-chip"
														data-on="true"
														aria-label="{t.filterRemove} {stopDisplay(stop)}"
														style="--chip:var(--accent)"
														onclick={() => void removeStop(stop.id)}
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
											<span class="mf-active-label"
												><BusFrontIcon size={13} aria-hidden="true" />{t.modeVehicles}</span
											>
											<div class="mf-active-chips">
												{#each selectedVehicleIds as vehicleId (vehicleId)}
													{@const displayId = vehicleDisplay(vehicleId)}
													<FilterChip
														type="button"
														class="mf-active-chip"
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
											<span class="mf-active-label"
												><TicketIcon size={13} aria-hidden="true" />{t.modeTrips}</span
											>
											<div class="mf-active-chips">
												{#each selectedTripIds as tripId (tripId)}
													<FilterChip
														type="button"
														class="mf-active-chip"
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
							{/snippet}
							{@render filterSection('active', t.activeTitle, selectedCount, undefined, activeBody)}
						{/if}

						{#if !record}
							{#snippet statusBody()}
								<div class="mf-rows">
									{#each STATUS_CODES as code (code)}
										<CheckboxRow
											type="button"
											class="mf-row"
											data-on={store.status.includes(code)}
											aria-label={mapStatusLabel(locale, code)}
											checked={store.status.includes(code)}
											style="--row-accent:{statusVar(code)}"
											onCheckedChange={() => store.toggleStatus(code)}
										>
											<span class="mf-dot" aria-hidden="true"></span>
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
							{/snippet}
							{@render filterSection(
								'status',
								t.modeStatus,
								store.status.length,
								t.statusHelp,
								statusBody,
							)}

							{#if occupancyAvailable}
								{#snippet crowdingBody()}
									<div class="mf-rows">
										{#each OCCUPANCY_CODES as code (code)}
											<CheckboxRow
												type="button"
												class="mf-row"
												data-on={store.occupancy.includes(code)}
												aria-label={OCCUPANCY_LABELS[locale][code]}
												checked={store.occupancy.includes(code)}
												style="--row-accent:{mapOccupancyColour(code)}"
												onCheckedChange={() => store.toggleOccupancy(code)}
											>
												<span class="mf-dot" aria-hidden="true"></span>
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
								{/snippet}
								{@render filterSection(
									'crowding',
									t.modeOccupancy,
									store.occupancy.length,
									undefined,
									crowdingBody,
								)}
							{/if}
						{/if}
					</div>
				{/if}

				{#if !record}
					<Separator decorative />
					<div class="map-motion" data-testid="map-motion">
						<div class="map-motion-heading">
							<h2 class="map-motion-label">
								<WavesIcon size={14} strokeWidth={2.2} aria-hidden="true" />
								<span>{t.motion.label}</span>
							</h2>
							<SwitchRow
								type="button"
								class="map-motion-switch"
								aria-describedby={motionHintId}
								checked={smooth}
								disabled={motionDisabled}
								data-testid="map-motion-switch"
								onclick={() => motionMode.toggle()}
							>
								<span class="map-motion-state">{t.motion.setting}</span>
							</SwitchRow>
						</div>
						<div class="map-motion-caption">
							<span id={motionHintId} class="mf-hint">
								{$prefersReducedMotion
									? t.motion.unavailable
									: livePause.paused
										? t.motion.paused
										: smooth
											? t.motion.hintSmooth
											: t.motion.hintRaw}
							</span>
							<Button variant="ghost" size="sm" class="map-motion-explain" href={explainHref}
								>{t.motion.explain}</Button
							>
						</div>
					</div>
				{/if}
			</div>

			{#if !record && filters.legendDetails.note}
				<p class="mt-2 text-sm text-muted-foreground">{filters.legendDetails.note}</p>
			{/if}
		</Collapsible.Content>
	</Collapsible.Root>
</div>

<style>
	.mf-disclosure-label,
	.mf-disclosure-end {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		min-inline-size: 0;
	}

	.mf-disclosure-end {
		flex: none;
	}

	:global([data-map-filter-disclosure]) {
		container-type: inline-size;
	}

	.map-filters {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.625rem;
		margin-block-start: 0.375rem;
		padding: 0.625rem min(0.625rem, 10px);
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-lg);
		background: color-mix(in oklab, var(--muted) 34%, var(--card));
		min-inline-size: 0;
	}

	@container (inline-size < 12rem) {
		.map-filters {
			padding-inline: 0;
			border-inline: 0;
			border-radius: 0;
			background: transparent;
		}
	}

	.map-filters :global([data-slot='button']) {
		height: auto;
	}

	.mf-summary-bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		min-inline-size: 0;
	}

	.mf-summary-text {
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 600;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
		font-variant-numeric: tabular-nums;
	}

	.map-filters :global(.mf-clear) {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		min-block-size: var(--size-tap-min);
		padding-inline: 0.25rem;
		font-size: var(--text-micro);
		font-weight: 700;
		color: var(--primary);
		white-space: nowrap;
	}

	.mf-scope,
	.mf-groups,
	.mf-field,
	.mf-selected-lines,
	.mf-rows,
	.mf-active-groups,
	.mf-active-set {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		min-inline-size: 0;
	}

	.mf-scope {
		gap: 0.75rem;
	}

	.mf-field {
		gap: 0.3125rem;
		container-type: inline-size;
	}

	.mf-field-label {
		font-family: var(--font-sans);
		font-size: var(--text-caption);
		font-weight: 600;
		color: var(--foreground);
	}

	.mf-selected-lines {
		gap: 0.375rem;
	}

	.mf-line-chip-main {
		display: flex;
		flex: 1 1 auto;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem min(0.5rem, 8px);
		min-inline-size: 0;
	}

	.mf-line-chip-name {
		min-inline-size: 0;
		overflow-wrap: break-word;
	}

	@container (inline-size < 14rem) {
		[data-map-reading-line-picker] :global(.combobox-input) {
			padding-inline-start: 8px;
			padding-inline-end: 36px;
		}
		[data-map-direction-filter] :global(.combobox-select-trigger) {
			padding-inline-start: 8px;
			padding-inline-end: 36px;
		}
	}

	.mf-groups {
		gap: 0.25rem;
	}

	.mf-group {
		margin: 0;
		padding: 0;
		border: 0;
		min-inline-size: 0;
	}

	.mf-group :global(.mf-group-trigger) {
		min-block-size: var(--size-tap-min);
		color: var(--foreground);
		border-radius: 0;
	}

	.mf-group :global(.mf-group-trigger:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	.mf-group-badge {
		display: inline-grid;
		place-items: center;
		inline-size: 1.25rem;
		block-size: 1.25rem;
		flex: none;
		color: var(--primary);
	}

	.mf-group-label {
		min-inline-size: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-sans);
		font-size: var(--text-caption);
		font-weight: 600;
	}

	.mf-count-badge {
		display: inline-grid;
		place-items: center;
		min-inline-size: 1.25rem;
		block-size: 1.25rem;
		padding-inline: 0.3rem;
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-variant-numeric: tabular-nums;
		color: var(--primary-foreground);
		background: var(--primary);
		border-radius: var(--radius-pill);
	}

	.mf-group-body {
		min-inline-size: 0;
		padding-block-end: 0.375rem;
	}

	.mf-group-help,
	.mf-hint {
		margin: 0;
		font-size: var(--text-caption);
		line-height: 1.4;
		color: var(--muted-foreground);
		white-space: normal;
	}

	.mf-group-help {
		margin-block-end: 0.25rem;
	}

	.mf-rows {
		gap: 0.125rem;
	}

	/* Flush full-width checkbox rows matching header alignment with crisp semantic active tint. */
	.map-filters :global(.mf-row[role='checkbox']) {
		inline-size: 100%;
		min-block-size: var(--size-tap-min);
		align-items: flex-start;
		padding-block: max(0.375rem, calc((var(--size-tap-min) - 1lh) / 2));
		padding-inline: 0;
		border: 0;
		border-radius: 0;
		background: transparent;
		box-shadow: none;
		font-family: var(--font-sans);
		font-size: var(--text-caption);
		color: var(--foreground);
		transition: background-color var(--duration-fast) var(--ease-default);
	}

	.map-filters :global(.mf-row[role='checkbox']:hover) {
		background: color-mix(in oklab, var(--row-accent, var(--primary)) 8%, transparent);
	}

	.map-filters :global(.mf-row[role='checkbox'][data-on='true']) {
		font-weight: 600;
		background: color-mix(in oklab, var(--row-accent, var(--primary)) 11%, transparent);
	}

	.map-filters :global(.mf-row-shape[role='checkbox']) {
		padding-block: max(0.375rem, calc((var(--size-tap-min) - max(1lh, 1.4rem)) / 2));
	}

	.map-filters :global(.mf-row-shape[role='checkbox'] .dashboard-checkbox-box) {
		block-size: max(1lh, 1.4rem);
	}

	.map-filters :global(.mf-row[role='checkbox']:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	.mf-dot {
		inline-size: 0.5rem;
		block-size: 0.5rem;
		margin-block-start: calc((1lh - 0.5rem) / 2);
		flex: none;
		border-radius: 50%;
		background: var(--row-accent, var(--primary));
	}

	.mf-state-glyph {
		align-self: flex-start;
		flex: none;
	}

	.mf-chip-text {
		min-inline-size: 0;
		white-space: normal;
		word-break: normal;
		overflow-wrap: normal;
	}

	.mf-glyph {
		display: inline-grid;
		place-items: center;
		inline-size: 1.4rem;
		block-size: 1.4rem;
		padding: 0.125rem;
		flex: none;
		color: var(--primary);
		--marker-glyph-cut: var(--card);
		background: color-mix(in oklab, var(--primary) 14%, transparent);
		border: 1px solid color-mix(in oklab, var(--primary) 34%, transparent);
		border-radius: var(--radius-sm);
	}

	.mf-shape-stop {
		color: var(--map-stop-fill);
		background: color-mix(in oklab, var(--map-stop-fill) 14%, transparent);
		border-color: color-mix(in oklab, var(--map-stop-fill) 34%, transparent);
	}

	.mf-unavailable {
		display: grid;
		gap: 0.25rem;
		padding-block: 0.25rem;
	}

	.mf-active-groups {
		gap: 0.625rem;
	}

	.mf-active-set {
		gap: 0.25rem;
	}

	.mf-active-label {
		display: flex;
		align-items: center;
		gap: 0.375rem;
		font-size: var(--text-caption);
		color: var(--muted-foreground);
	}

	.mf-active-chips {
		display: flex;
		flex-wrap: wrap;
		gap: 0 0.375rem;
	}

	.map-filters :global(.transit-filter-chip) {
		min-block-size: var(--size-tap-min);
		inline-size: auto;
		border: 0;
		padding: 0;
		background: transparent;
		box-shadow: none;
		overflow: visible;
	}

	/* Estimated position display toggle (single crisp grid, zero duplicate overrides). */
	.map-motion {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.25rem;
		min-inline-size: 0;
	}

	.map-motion-heading {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		min-inline-size: 0;
	}

	.map-motion-label {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		margin: 0;
		min-block-size: var(--size-tap-min);
		font-family: var(--font-sans);
		font-size: var(--text-caption);
		font-weight: 600;
		color: var(--foreground);
		white-space: nowrap;
	}

	.map-motion :global(.map-motion-switch) {
		display: inline-flex;
		align-items: center;
		justify-content: space-between;
		justify-self: stretch;
		gap: 0.5rem;
		min-block-size: var(--size-tap-min);
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: transparent;
		font-family: var(--font-sans);
		font-size: var(--text-caption);
		font-weight: 600;
		color: var(--foreground);
		cursor: pointer;
	}

	.map-motion :global(.map-motion-switch[aria-checked='true']) {
		color: var(--primary);
	}

	.map-motion-state {
		white-space: nowrap;
		text-align: start;
	}

	.map-motion-caption {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		column-gap: 0.75rem;
		min-inline-size: 0;
	}

	.map-motion-caption .mf-hint {
		flex: 1 1 10rem;
		font-size: var(--text-micro);
	}

	.map-motion :global(.map-motion-explain) {
		flex: none;
		margin-inline-start: auto;
		min-inline-size: var(--size-tap-min);
		min-block-size: var(--size-tap-min);
		padding-inline: 0;
		font-size: var(--text-micro);
		color: var(--primary);
	}

	@media (prefers-reduced-motion: reduce) {
		.map-filters :global(.mf-row[role='checkbox']) {
			transition: none;
		}
	}
</style>
