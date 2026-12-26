<script lang="ts">
	import type { Awaitable } from '#lib/site/ready.ts';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import { RoutePlate } from '@yesid/ui/brand';
	import RecordBandBar from '../record/charts/RecordBandBar.svelte';
	import type { DataTableColumn } from '@yesid/ui/table';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { CityId } from '#lib/schemas/types.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { captureNetwork, routeTypeMap } from '#lib/live/captureProjection.ts';
	import LiveModeNotice from '#lib/components/shared/LiveModeNotice.svelte';
	import LiveCapture from '#lib/live/LiveCapture.svelte';
	import type { CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
	import { feedAge, type FeedHealth } from '#lib/live/feedHealth.ts';
	import { capturePageHealth, lateNotice, pauseNotice } from '#lib/live/liveNotice.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';
	import { page } from '$app/state';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import {
		agencyName,
		countedUnit,
		departureAt,
		liveStampAge,
		tickingLiveStamp,
		rowSentence,
		singularCount,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
	import { choose, tally } from '../record/recordText.ts';
	import { recordState } from '../record/recordStates.ts';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import { getRecordPatience } from '../record/recordPatience.ts';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordSkeleton from '../record/RecordSkeleton.svelte';
	import { LoadingSpinner } from '@yesid/ui/dashboard';
	import type { RecordWaiting } from '../record/recordWaiting.ts';
	import RecordDataTable, { type RecordTableRow } from '../record/RecordDataTable.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import StateMark from '../record/StateMark.svelte';
	import { selectSilentTripRows } from './silentTripRows.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import MapEntryCard from '../mapEntry/MapEntryCard.svelte';
	import { mapEntry, type MapEntryPicture } from '../mapEntry/mapEntry.ts';
	import { lateVehiclesFact } from '../mapEntry/mapEntryFacts.ts';

	let {
		capture,
		subject,
		operator,
		healthLink,
		locale,
		city,
		schedule,
		url,
		routeType,
		modeNotice,
		mapPicture = null,
	}: {
		capture: Awaitable<CaptureSnapshot | null>;
		subject: string;
		operator: string;
		healthLink: string;
		locale: Locale;
		city: CityId | null;
		schedule: ScheduleEdition | null;
		url: URL;
		/** The rail's Mode: only this vehicle type's vehicles and trips. */
		routeType?: number;
		/** The agency publishes no real-time data for the chosen vehicle type. */
		modeNotice?: { short: string; long: string };
		/** The city's basemap picture for the door to the map. */
		mapPicture?: MapEntryPicture | null;
	} = $props();
	const entry = $derived(
		mapEntry({ kind: 'network' }, 'live', {
			locale,
			city: city ?? '',
			source: url,
			placement: 'network',
			realTime: !modeNotice,
			picture: mapPicture,
		}),
	);
	const routeTypesById = $derived(routeTypeMap(schedule?.routes));
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const statusTitle = $derived(t('Vehicles by status', 'Véhicules par état'));
	const silentTitle = $derived(t('Silent trips', 'Trajets silencieux'));
	const delayLabels = $derived(transitTerms[locale].band);
	const term = $derived(overviewCopy[locale]);
	const agency = $derived(agencyName(operator, page.data.provider));
	const display = transitDisplay();
	const register = getRecordPatience();
	const silentTripLimit = 8;
	type SilentTrip = NonNullable<ReturnType<typeof selectSilentTripRows>>[number] & RecordTableRow;
	const columns = $derived<DataTableColumn<SilentTrip>[]>([
		{ key: 'departure', header: t('Departure', 'Départ'), cell: departure },
		{ key: 'toward', header: t('Toward', 'Vers'), cell: toward, font: 'body' },
		{
			key: 'silent',
			header: t('Silent for', 'Sans signalement depuis'),
			cell: silent,
			numeric: true,
		},
	]);

	function lineHref(routeId: string) {
		return frameLink('/lines/' + encodeURIComponent(routeId), {
			locale,
			city,
			source: url,
			mode: 'live',
		});
	}

	function reading(snapshot: CaptureSnapshot | null, health: FeedHealth, now: number) {
		if (!snapshot?.vehicle_positions || health.state !== 'live') return null;
		return captureNetwork(snapshot, now, undefined, { routeType, routeTypesById });
	}

	function liveAnswer(reporting: number, scheduled: number | null, confirmed: number | null) {
		if (confirmed == null || scheduled == null)
			return singularCount(reporting, locale) ? term.reportingOne : term.reporting;
		const reportCount = tally(reporting, locale);
		const oneScheduled = singularCount(scheduled, locale);
		return t(
			`${oneScheduled ? 'trip scheduled now has' : 'trips scheduled now have'} a vehicle reporting. ${reportCount} ${reporting === 1 ? 'vehicle is' : 'vehicles are'} reporting in all.`,
			`${oneScheduled ? 'trajet prévu en ce moment est' : 'trajets prévus en ce moment sont'} signalé${oneScheduled ? '' : 's'} par un véhicule. ${reportCount} ${singularCount(reporting, locale) ? 'véhicule transmet' : 'véhicules transmettent'} en tout.`,
		);
	}
	// The first page of silent trips, one line each behind the line's plate.
	const silentWaiting: RecordWaiting = {
		shape: 'rows',
		count: silentTripLimit,
		lines: 1,
		lead: 'plate',
	};

	function liveView(snapshot: CaptureSnapshot | null, now: number) {
		const health = capturePageHealth('network', { snapshot }, now);
		const healthAge = feedAge(health[0]);
		const captureAge = healthAge?.seconds ?? null;
		const paused = pauseNotice(health, locale);
		const late = paused
			? null
			: lateNotice(health, { agency, locale, shown: false, countNoData: false });
		const live = reading(snapshot, health[0], now);
		const silentTrips = selectSilentTripRows(
			live,
			schedule,
			locale,
			display.directory.nameSeparators,
			(line, sign) => display.directory.headsign(line, sign),
		);
		const statuses = [
			['early', delayLabels.early],
			['on_time', delayLabels.onTime],
			['late', delayLabels.late],
			['unknown', recordState('delay_unknown')[locale]],
		] as const;
		const bands = live?.status_dist
			? statuses.map(([status, label]) => {
					const count = live.status_dist?.[status] ?? 0;
					return {
						id: status,
						status,
						label,
						share: count,
						valueLabel: countedUnit(count, 'vehicle', locale),
					};
				})
			: [];
		const stamp = paused
			? {
					kind: 'live' as const,
					label: stampText(
						liveStamp({ ageSeconds: null, pausedLabel: paused.short }),
						locale,
						undefined,
					),
					late: false,
				}
			: live && healthAge?.timestamp
				? tickingLiveStamp(new Date(healthAge.timestamp), locale, { now })
				: live
					? { kind: 'live' as const, label: liveStampAge(null, locale) }
					: undefined;
		return { snapshot, live, paused, late, captureAge, silentTrips, bands, stamp };
	}
	type LiveView = ReturnType<typeof liveView>;
</script>

{#snippet line(row: SilentTrip)}
	{@const name = display.lineName(row.routeId)}
	{@const href = lineHref(row.routeId)}
	{#if name.name && name.name !== row.line}
		<span class="inline-flex min-w-0 items-center gap-2">
			<span class="shrink-0"><RoutePlate code={row.line} /></span>
			<a class="inline-flex min-h-11 min-w-11 items-center text-primary underline" {href}
				>{name.name}</a
			>
		</span>
	{:else}
		<a
			class="inline-flex min-h-11 min-w-11 items-center text-primary underline"
			{href}
			aria-label={display.directory.spoken(row.line)}
		>
			<RoutePlate code={row.line} />
		</a>
	{/if}
{/snippet}
{#snippet departure(row: SilentTrip)}{row.departure}{/snippet}
{#snippet toward(row: SilentTrip)}
	{#if row.toward}{row.toward}{:else}<StateMark state="unknown" {locale} />{/if}
{/snippet}
{#snippet silent(row: SilentTrip)}{row.silentFor}{/snippet}

{#snippet screen(view: LiveView | null)}
	{@const stamp = view?.stamp}
	{@const live = view?.live ?? null}
	{@const scheduled = live?.scheduled_now ?? null}
	{@const silentCount = live?.non_responding ?? null}
	{@const confirmed =
		scheduled != null && silentCount != null && silentCount <= scheduled
			? scheduled - silentCount
			: null}
	{@const trips =
		confirmed != null && scheduled != null
			? t(
					`${tally(confirmed, locale)} of ${tally(scheduled, locale)}`,
					`${tally(confirmed, locale)} des ${tally(scheduled, locale)}`,
				)
			: null}
	<!-- The title, the answer and both cards share one section, drawn whole while the first capture
	     is on its way so each card waits in its final shape under its real title. -->
	<RecordGroup>
		<ScreenTitle title={t('Network health', 'Santé du réseau')} subtitle={subject} />
		<div class="screen-content" data-slot="screen-content">
			<div data-slot="screen-answer">
				{#if view}
					<RecordAnswer
						{locale}
						value={live ? (trips ?? tally(live.vehicles_in_service, locale)) : null}
						state={live
							? undefined
							: view.paused
								? undefined
								: view.late
									? 'not_reporting'
									: 'no_live_data'}
						sentence={live
							? liveAnswer(live.vehicles_in_service, scheduled, confirmed)
							: (view.paused?.message ??
								view.late?.message ??
								t('No live data', 'Aucune donnée en direct'))}
						time={stamp}
					/>
				{:else}
					<RecordSkeleton shape="reading" />
					<p
						class="mt-2 flex items-center gap-2 text-small text-muted-foreground"
						role={register ? undefined : 'status'}
					>
						<LoadingSpinner />
						<span>{t('Checking live reports…', 'Vérification des signalements en direct…')}</span>
					</p>
				{/if}
			</div>
			{#if entry}
				<MapEntryCard {entry} fact={lateVehiclesFact(live, locale)} />
			{/if}
			<RecordCard title={statusTitle} stampRule>
				{#if view?.bands.length}
					<div class="status-reading">
						<div class="min-w-0">
							<RecordBandBar
								label={view.bands
									.map(({ label, valueLabel }) => `${label}, ${valueLabel}`)
									.join('. ')}
								bands={view.bands}
							/>
						</div>
						{#if scheduled != null && silentCount != null}
							<dl class="grid content-start gap-4">
								<div>
									<dt>
										{t(
											'Scheduled trips with a vehicle reporting',
											'Trajets prévus avec un véhicule signalé',
										)}
									</dt>
									<dd class="font-heading text-heading font-extrabold">
										{tally(scheduled - silentCount, locale)}
									</dd>
									<dd class="text-small text-muted-foreground">
										{t(`of ${tally(scheduled, locale)}`, `sur ${tally(scheduled, locale)}`)}
									</dd>
								</div>
								<div>
									<dt>{term.silent}</dt>
									<dd class="font-heading text-heading font-extrabold">
										{tally(silentCount, locale)}
									</dd>
								</div>
							</dl>
						{/if}
					</div>
				{:else if view?.paused}
					<p>{view.paused.message}</p>
				{:else if view}
					<StateMark state="no_live_data" {locale} />
				{:else}
					<RecordPending {locale} live shape="bands" />
				{/if}
			</RecordCard>
			<RecordCard interactive={Boolean(view?.silentTrips?.length)} title={silentTitle} stampRule>
				<p class="mb-3">
					{t(
						'Trips that should be running and have no vehicle reporting. Trips the agency cancelled are not counted.',
						'Ces trajets devraient être en cours, mais aucun véhicule ne transmet sa position. Les trajets annulés par la société de transport sont exclus.',
					)}
				</p>
				{#if view?.silentTrips?.length}
					{@const silentTrips = view.silentTrips}
					<RecordDataTable
						rowAlign="middle"
						{locale}
						title={term.silent}
						rowHeader={t('Line', 'Ligne')}
						rowHeading={line}
						columns={silentTrips.some(({ toward }) => toward)
							? columns
							: columns.filter(({ key }) => key !== 'toward')}
						rows={silentTrips.map((row) => ({
							...row,
							id: row.tripId,
							label: display.lineName(row.routeId).name ?? row.line,
							plate: { code: row.line },
							href: lineHref(row.routeId),
						}))}
						scrollMinWidth="28rem"
						pageSize={silentTrips.length > silentTripLimit ? silentTripLimit : undefined}
						value="silent"
						phone={{
							line: (row) => rowSentence([departureAt(row.departure, locale), row.heading], locale),
						}}
					/>
				{:else if view?.paused}
					<p>{view.paused.message}</p>
				{:else if view}
					{#if silentCount != null}<p>{countedUnit(silentCount, 'trip', locale)}</p>{/if}
					{#if view.silentTrips == null && silentCount !== 0}
						<StateMark state={view.snapshot ? 'not_measured' : 'no_live_data'} {locale} />
					{/if}
				{:else}<RecordPending {locale} live shape={silentWaiting} />{/if}
			</RecordCard>
		</div>
	</RecordGroup>
	<RecordGroup
		><AboutLiveFigures
			{locale}
			{operator}
			{healthLink}
			captureAge={view?.captureAge ?? null}
		/></RecordGroup
	>
{/snippet}

<RecordScreen class="min-w-0">
	{#if modeNotice}
		<RecordGroup>
			<ScreenTitle title={t('Network health', 'Santé du réseau')} subtitle={subject} />
			<div data-slot="screen-answer"><LiveModeNotice notice={modeNotice} /></div>
		</RecordGroup>
	{:else}
		<LiveCapture {city} {capture}>
			{#snippet pending()}{@render screen(null)}{/snippet}
			{#snippet children(snapshot, now)}
				{@render screen(liveView(snapshot, now))}
			{/snippet}
		</LiveCapture>
	{/if}
</RecordScreen>

<style>
	.screen-content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-card-gap);
		min-inline-size: 0;
	}
	/* The status bar and the two counts side by side from 48rem, a card gap apart. */
	.status-reading {
		display: grid;
		gap: var(--space-card-gap);
	}
	@media (min-width: 48rem) {
		.status-reading {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
	}
</style>
