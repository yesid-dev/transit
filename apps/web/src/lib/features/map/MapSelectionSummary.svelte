<script lang="ts">
	import { RoutePlate, StatusMark } from '@yesid/ui/brand';
	import { AbsentValue } from '@yesid/ui/dashboard';
	import { intl, type Locale } from '#lib/i18n/index.ts';
	import { describeAbsence } from '#lib/site/absence.ts';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import { uniqueLineLabels } from '#lib/site/lineOrder.ts';
	import { liveStatusWords } from '#lib/site/presenter.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { vehicleLiveHref } from '#lib/features/vehicles/vehicleLinks.ts';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import type { MapSelectionDetail } from './mapSelectionSession.svelte';
	import { timeLabel } from './mapSelectionDetail.logic';
	import { mapStatusLabel } from './mapStatusLabels';

	let {
		detail,
		locale,
		timeZone,
		url,
		city,
		vehiclesInView,
		notReporting,
		scheduleOnly,
		nextStopFeedGap = null,
	}: {
		detail: MapSelectionDetail;
		locale: Locale;
		timeZone?: string;
		url: URL;
		city: string;
		vehiclesInView: number | null;
		notReporting?: boolean;
		scheduleOnly?: boolean;
		/** The agency's own gap, said when the city declares that its feed gives no next stop. */
		nextStopFeedGap?: string | null;
	} = $props();
	const display = transitDisplay();
	const { line, readName } = display;
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);

	function pageHref(kind: 'lines' | 'stop', id: string, mode: 'live' | 'record') {
		return frameLink(`/${kind}/${encodeURIComponent(id)}`, {
			locale,
			city,
			mode,
			source: url,
		});
	}
</script>

{#snippet lineNow(id: string)}
	<a class="text-primary underline" href={pageHref('lines', id, 'live')}
		>{tr(`Line ${line(id)} now`, `Ligne ${line(id)} en direct`)}</a
	>
{/snippet}

<div class="selection-reading [&>*]:[min-inline-size:0]">
	{#if detail.kind === 'vehicle'}
		{@const routeId = detail.vehicle.route ?? detail.route?.id ?? null}
		{@const routeName = detail.route?.long ? readName(detail.route.long, locale) : ''}
		{@const destination = detail.routeDirection?.headsign}
		{@const resolvedDestination = destination
			? (display.directory.headsign(routeId, destination) ?? destination)
			: ''}
		{@const sameAsRoute =
			Boolean(routeName && resolvedDestination) &&
			foldSearchText(routeName) === foldSearchText(resolvedDestination)}
		<div class="selection-vehicle-line">
			{#if routeId}<RoutePlate code={line(routeId)} />{/if}
			<StatusMark
				class="selection-delay"
				status={detail.vehicle.status}
				{...liveStatusWords(
					detail.vehicle.status,
					mapStatusLabel(locale, detail.vehicle.status),
					detail.vehicle.delay_min == null ? null : detail.vehicle.delay_min * 60,
					locale,
				)}
			/>
		</div>
		{#if routeName || resolvedDestination}
			<p data-slot="map-selection-destination">
				{#if sameAsRoute}
					{display.toward(resolvedDestination, locale, true)}
				{:else}
					{routeName}{routeName && resolvedDestination ? ', ' : ''}{resolvedDestination
						? display.toward(resolvedDestination, locale, false)
						: ''}
				{/if}
			</p>
		{/if}
		{#if notReporting}<p class="text-muted-foreground">
				{tr('No recent position.', 'Aucune position récente.')}
			</p>{/if}
		{#if detail.nextStops.length}
			<div data-slot="map-next-stops-panel">
				<p class="font-semibold">
					{tr('Next stops', 'Prochains arrêts')}{#if detail.nextStopsFromTimetable}<span
							class="font-normal text-muted-foreground"
							data-slot="map-next-stops-source"
							>{tr(' (from the timetable)', ' (selon l’horaire)')}</span
						>{/if}
				</p>
				<ol class="list-decimal ps-5">
					{#each detail.nextStops.slice(0, 5) as stop, index (`${stop.id}:${index}`)}
						<li>{stopDisplayName(stop.name)}</li>
					{/each}
				</ol>
			</div>
		{:else if !detail.nextStop && nextStopFeedGap && !notReporting}
			<p data-slot="next-stop-feed-gap">{nextStopFeedGap}</p>
		{:else if detail.nextStop}
			<p>
				{tr('Next stop:', 'Prochain arr\u00eat\u00a0:')}
				{stopDisplayName(detail.nextStop.name)}
			</p>
		{:else}
			<!-- A missing next stop says why it is missing, never "Unknown" on its own. -->
			{@const absence = describeAbsence(detail.nextStopAbsence, locale)}
			<div data-slot="next-stop-absent">
				{tr('Next stop:', 'Prochain arr\u00eat\u00a0:')}
				<AbsentValue label={absence.label} explanation={absence.why} />
			</div>
		{/if}
		{@const vehicleDisplay = detail.vehicle.label ?? detail.id}
		<div class="selection-links">
			<a class="text-primary underline" href={vehicleLiveHref(detail.id, url, locale, city)}
				>{tr(`Vehicle ${vehicleDisplay}`, `Véhicule ${vehicleDisplay}`)}</a
			>
			{#if routeId}{@render lineNow(routeId)}{/if}
		</div>
	{:else if detail.kind === 'stop'}
		{@const stopRoutes = detail.stop.routes ?? []}
		{@const stopCodes = stopRoutes.map(line)}
		{@const uniquePlates = uniqueLineLabels(stopCodes, locale)}
		{@const ambiguousStopCodes = new Set(
			stopCodes.filter((code, idx) => stopCodes.indexOf(code) !== idx),
		)}
		{#if detail.stop.code}<span class="stop-code">{detail.stop.code}</span>{/if}
		{#if uniquePlates.length}
			<ul
				class="flex list-none flex-wrap gap-2 p-0"
				aria-label={tr('Lines serving this stop', 'Lignes à cet arrêt')}
			>
				{#each uniquePlates as code (code)}
					<li><RoutePlate {code} /></li>
				{/each}
			</ul>
		{/if}
		<p class="font-semibold">{tr('Next departures', 'Prochains départs')}</p>
		{#if detail.departures === null}
			<StateMark state="no_live_data" {locale} />
		{:else if detail.departures.length === 0}
			<p>{tr('No departure is predicted now.', 'Aucun d\u00e9part pr\u00e9vu en ce moment.')}</p>
		{:else}
			<ul class="list-none p-0" data-slot="map-stop-predictions">
				{#each detail.departures.slice(0, 3) as departure, index (index)}
					{@const vehicle = departure.trip
						? detail.vehicles.find((item) => item.trip === departure.trip)
						: undefined}
					{@const clock = timeLabel(departure.eta_utc, locale, timeZone)}
					<li>
						{#if departure.route}{ambiguousStopCodes.has(line(departure.route))
								? display.lineName(departure.route).label
								: line(departure.route)}{/if}
						<time datetime={departure.eta_utc}>{clock}</time>
						{#if vehicle}
							{@const vehicleDisplay = vehicle.label ?? vehicle.id}
							{@const label = tr(`Vehicle ${vehicleDisplay}`, `Véhicule ${vehicleDisplay}`)}
							<a
								class="prediction-vehicle text-primary underline"
								href={vehicleLiveHref(vehicle.id, url, locale, city)}
								aria-label={`${label}, ${clock}`}>{label}</a
							>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
		<div class="selection-links">
			<a class="text-primary underline" href={pageHref('stop', detail.id, 'live')}
				>{tr('Stop now', 'Arrêt en direct')}</a
			>
			<a class="text-primary underline" href={pageHref('stop', detail.id, 'record')}
				>{tr('Stop Record', 'Bilan de l’arrêt')}</a
			>
		</div>
	{:else}
		{@const routePlate = line(detail.id)}
		{@const terminals = [
			...new Set(detail.directions.map((entry) => entry.terminalLabel ?? entry.label)),
		]}
		{@const fallbackRouteName =
			!terminals.length && detail.route.long && detail.route.long !== routePlate
				? stopDisplayName(readName(detail.route.long, locale))
				: ''}
		<RoutePlate code={routePlate} />
		{#each terminals as terminal (terminal)}
			<p>{terminal}</p>
		{/each}
		{#if fallbackRouteName}
			<p>{fallbackRouteName}</p>
		{/if}
		{#if scheduleOnly || vehiclesInView === null}
			<StateMark state="no_live_data" {locale} />
		{:else}
			<p>
				{intl.number(locale).format(vehiclesInView)}
				{tr('vehicles in view', 'véhicules en vue')}
			</p>
		{/if}
		<div class="selection-links">
			{@render lineNow(detail.id)}
			<a class="text-primary underline" href={pageHref('lines', detail.id, 'record')}
				>{tr('Line Record', 'Bilan de la ligne')}</a
			>
		</div>
	{/if}
</div>

<style>
	.selection-reading {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		justify-items: start;
		min-inline-size: 0;
		overflow-wrap: anywhere;
		gap: calc(var(--spacing) * 2);
	}
	.selection-vehicle-line {
		display: flex;
		align-items: baseline;
		gap: 0.5rem;
		inline-size: 100%;
	}
	.selection-vehicle-line :global(.selection-delay) {
		min-inline-size: 0;
		margin-inline-start: auto;
		justify-content: flex-end;
	}
	.selection-links {
		display: flex;
		flex-wrap: wrap;
		gap: 0 calc(var(--spacing) * 3);
	}
	.selection-links a,
	.prediction-vehicle {
		display: inline-flex;
		align-items: center;
		min-height: var(--size-tap-min);
		min-inline-size: 0;
	}
	.stop-code {
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		padding: calc(var(--spacing) * 0.5) calc(var(--spacing) * 2);
		font-family: var(--font-mono);
	}
</style>
