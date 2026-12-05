<script lang="ts">
	import type { Snippet } from 'svelte';
	import { Button } from '@yesid/ui/button';
	import type { WithDistance } from '#lib/components/map/index.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { lineLabel } from '#lib/site/transitDisplay.ts';
	import type { RouteIndexEntry } from '#lib/schemas/index.ts';
	import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
	import type { livePresentation } from '#lib/live/livePresentation.ts';
	import type { mapCopy } from './map.copy';
	import MapFeedStallBanner from './MapFeedStallBanner.svelte';
	import MapInView from './MapInView.svelte';
	import MapNearbyStops from './MapNearbyStops.svelte';
	import MapNearMeControl from './MapNearMeControl.svelte';
	import type { MapNearMeController } from './mapNearMeController.svelte';
	import type { MapReportState } from './mapReportState.svelte';

	interface Props {
		bodyEl?: HTMLDivElement | null;
		limit?: number;
		isRecordLayer: boolean;
		wide: boolean;
		detailOpen: boolean;
		locale: Locale;
		city: string;
		copy: ReturnType<typeof mapCopy>;
		presentation: ReturnType<typeof livePresentation>;
		nearMeController: MapNearMeController;
		reportState: MapReportState;
		routesIndex: readonly RouteIndexEntry[];
		/** The agency publishes no real-time data for the chosen vehicle type. */
		modeNotice?: { short: string; long: string };
		recordContent: Snippet<[Snippet | undefined]> | undefined;
		stamp: Snippet;
		detailPanel: Snippet;
		onCloseLookup: () => void;
		onClearNearby: () => void;
		onSelectNearbyStop: (stop: WithDistance<SlimStopEntry>) => void;
		onSelectReportVehicle: (id: string) => void;
	}

	let {
		bodyEl = $bindable<HTMLDivElement | null>(null),
		limit = $bindable(12),
		isRecordLayer,
		wide,
		detailOpen,
		locale,
		city,
		copy,
		presentation,
		nearMeController,
		reportState,
		routesIndex,
		modeNotice,
		recordContent,
		stamp,
		detailPanel,
		onCloseLookup,
		onClearNearby,
		onSelectNearbyStop,
		onSelectReportVehicle,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
</script>

<div
	class="grid grid-cols-1 gap-4 [min-inline-size:0] [&>*]:[min-inline-size:0]"
	bind:this={bodyEl}
>
	{#if nearMeController.open}
		<div class="flex items-start justify-between gap-2">
			<h2 class="text-lg font-semibold">
				{tr('Find nearby stops', 'Trouver des arrêts à proximité')}
			</h2>
			<Button variant="ghost" size="sm" class="min-h-11" onclick={onCloseLookup}>
				{tr('Back', 'Retour')}
			</Button>
		</div>
		<MapNearMeControl
			bind:query={nearMeController.query}
			{locale}
			{copy}
			loading={nearMeController.loading}
			error={nearMeController.error}
			onsearch={nearMeController.search}
			onsuggestion={nearMeController.selectSuggestion}
		/>
	{:else if isRecordLayer}
		{@render recordContent?.(stamp)}
	{:else if detailOpen && nearMeController.origin}
		{@render detailPanel()}
	{:else if nearMeController.origin}
		<MapNearbyStops
			{locale}
			{city}
			{copy}
			heading={nearMeController.usingDeviceLocation
				? tr('Stops near you', 'Arrêts près de vous')
				: tr('Stops near', 'Arrêts près de') + ' ' + nearMeController.origin.label}
			stops={reportState.nearbyStops}
			details={reportState.nearbyDetails}
			onselect={onSelectNearbyStop}
			onclear={onClearNearby}
		/>
	{:else}
		{#if !wide}<MapFeedStallBanner {presentation} inline />{/if}
		<MapInView
			view={reportState.reportView}
			sortedRows={reportState.sortedRows}
			statusCounts={reportState.statusCounts}
			{locale}
			line={(id) => lineLabel(id, routesIndex)}
			headsign={reportState.headsign}
			onselect={onSelectReportVehicle}
			stamp={wide ? stamp : undefined}
			detail={detailOpen ? detailPanel : undefined}
			bind:limit
			liveViewHref={reportState.liveViewHref}
			{modeNotice}
		/>
	{/if}
</div>
