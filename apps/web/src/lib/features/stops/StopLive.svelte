<script lang="ts">
	import type { Awaitable } from '#lib/site/ready.ts';
	import { onMount, type Snippet } from 'svelte';
	import './stopCards.css';
	import { page } from '$app/state';
	import type { Locale } from '#lib/i18n/index.ts';
	import LiveCapture from '#lib/live/LiveCapture.svelte';
	import LiveTripReport from '#lib/live/LiveTripReport.svelte';
	import type {
		CaptureSnapshot,
		CaptureTripReport,
		CityId,
		StopId,
	} from '#lib/live/captureSnapshot.ts';
	import { feedAge } from '#lib/live/feedHealth.ts';
	import { capturePageHealth, lateNotice, pauseNotice } from '#lib/live/liveNotice.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import {
		agencyName,
		livePredictionsNotPublished,
		onlyTimetableForStopLines,
		frenchAgency,
		possessive,
		noHeadingNote,
		delayUnknownNote,
		singularCount,
		clockTime,
		minuteReading,
		liveStampAge,
		tickingLiveStamp,
		relativeReportAge,
		stopNextVehicleSentence,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import LineLiveNotices from '../lines/LineLiveNotices.svelte';
	import { mapEntry, type MapEntryPicture } from '../mapEntry/mapEntry.ts';
	import MapEntryCard from '../mapEntry/MapEntryCard.svelte';
	import { nextVehicleFact } from '../mapEntry/mapEntryFacts.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import { aboutTransitHref } from '../record/aboutMethodRow.ts';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordGroup from '../record/RecordGroup.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import StateMark from '../record/StateMark.svelte';
	import type { RecordWaiting } from '../record/recordWaiting.ts';
	import { choose, tally } from '../record/recordText.ts';
	import StopPredictionTable from './StopPredictionTable.svelte';
	import { riderToward, stopLiveReadings, type StopPrediction } from './stopLiveReadings.ts';
	import type { LinePattern } from '#lib/site/linePatterns.ts';

	let {
		id,
		code,
		lines,
		realTime,
		mapPicture,
		name,
		operator,
		locale,
		city,
		url,
		timeZone,
		directions,
		patterns,
		capture,
		trips,
		scheduleOnly,
		tripUpdatesPublished,
		hasAlerts,
		heading,
	}: {
		id: StopId;
		/** The code on the stop's sign, if it has one. */
		code: string | null;
		lines: readonly string[];
		/** The agency publishes real-time data for a line that stops here. */
		realTime: boolean;
		/** The city's basemap picture framed on this stop. */
		mapPicture: MapEntryPicture | null;
		name: string;
		operator: string;
		locale: Locale;
		city: CityId;
		url: URL;
		timeZone: string;
		directions?: ScheduleEdition['route_directions'];
		/** Termini of this stop's lines, so a compass headsign names where the vehicle goes. */
		patterns?: Readonly<Record<string, LinePattern>>;
		capture: Awaitable<CaptureSnapshot | null> | null;
		trips: Awaitable<CaptureTripReport | null> | null;
		scheduleOnly: boolean;
		tripUpdatesPublished: boolean;
		hasAlerts: boolean;
		heading: Snippet;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const agency = $derived(agencyName(operator, page.data.provider));
	const title = $derived(t('Next vehicles at this stop', 'Prochains véhicules à cet arrêt'));
	const link = (path: string, mode?: 'live' | 'record') =>
		frameLink(path, { locale, city, source: url, ...(mode ? { mode } : {}) });
	const display = transitDisplay();
	const entry = $derived(
		mapEntry({ kind: 'stop', id, code, live: tripUpdatesPublished }, 'live', {
			locale,
			city,
			source: url,
			placement: 'stop',
			realTime,
			picture: mapPicture,
		}),
	);
	// The server sends the card with its static line; the reading takes its place in the browser.
	let hydrated = $state(false);
	onMount(() => {
		hydrated = true;
	});
	const predictionPageSize = 6;
	const predictionsShape = {
		shape: 'rows',
		count: predictionPageSize,
		lines: 2,
	} satisfies RecordWaiting;
	const noticeShape = { shape: 'notice', count: 1 } satisfies RecordWaiting;
	function nextSentence(row: StopPrediction) {
		return stopNextVehicleSentence(
			{
				line: row.line ? display.line(row.line) : null,
				toward: riderToward(display, row, locale, 'sentence', patterns),
				scheduled:
					row.scheduledAt === null ? null : clockTime(new Date(row.scheduledAt), locale, timeZone),
			},
			locale,
		);
	}
</script>

{#snippet content(
	snapshot: CaptureSnapshot | null,
	report: CaptureTripReport | null,
	now: number,
	waiting = false,
)}
	{@const health = capturePageHealth('stop', { snapshot, tripFeed: report?.feed ?? null }, now)}
	{@const feed = health[0].state}
	{@const healthAge = feedAge(health[0])}
	{@const age = healthAge?.seconds ?? null}
	{@const paused = tripUpdatesPublished ? pauseNotice(health, locale) : null}
	{@const late =
		tripUpdatesPublished && !paused
			? lateNotice(health, { agency, locale, shown: false, countNoData: false })
			: null}
	{@const readings =
		report && feed === 'live' ? stopLiveReadings(report, id, now, directions) : null}
	<!-- With no prediction to list, one sentence says why, on the answer and on the card below. A
	     live feed with nothing predicted is not "no live data". -->
	{@const emptyState = !tripUpdatesPublished
		? 'not_tracked'
		: paused
			? undefined
			: late
				? 'not_reporting'
				: scheduleOnly || !readings
					? 'no_live_data'
					: undefined}
	{@const emptySentence = scheduleOnly
		? onlyTimetableForStopLines(agency, locale)
		: !tripUpdatesPublished
			? livePredictionsNotPublished(agency, locale)
			: paused
				? paused.message
				: late
					? late.message
					: readings
						? t('No vehicle is predicted now.', 'Aucun véhicule n’est annoncé en ce moment.')
						: t(
								'Live predictions for this stop are temporarily unavailable.',
								'Les prévisions en direct pour cet arrêt sont temporairement indisponibles.',
							)}
	{@const stamp = !tripUpdatesPublished
		? undefined
		: paused
			? {
					kind: 'live' as const,
					label: stampText(
						liveStamp({ ageSeconds: null, pausedLabel: paused.short }),
						locale,
						undefined,
					),
					late: false,
				}
			: healthAge?.timestamp != null
				? tickingLiveStamp(new Date(healthAge.timestamp), locale, {
						now,
						late: feed !== 'live',
						label: feed !== 'live' ? liveStampAge(age, locale, 'behind') : undefined,
					})
				: late
					? { kind: 'live' as const, late: true, label: liveStampAge(null, locale, 'behind') }
					: undefined}
	<RecordGroup class="gap-[var(--space-card-gap)]">
		<div data-screen-intro>{@render heading()}</div>
		<div id="stop-detail-departures" class="stop-live-answer" data-slot="screen-answer">
			{#if waiting}
				<RecordPending {locale} liveAnswer shape={{ shape: 'answer', actions: false }} />
			{:else if readings?.count}
				<RecordAnswer
					{locale}
					value={tally(readings.count, locale)}
					sentence={singularCount(readings.count, locale)
						? t(
								'vehicle is expected here in the next 15 minutes.',
								'véhicule est attendu ici dans les 15 prochaines minutes.',
							)
						: t(
								'vehicles are expected here in the next 15 minutes.',
								'véhicules sont attendus ici dans les 15 prochaines minutes.',
							)}
					time={stamp}
				/>
			{:else if readings?.rows[0]}
				{@const next = readings.rows[0]}
				<!-- At zero the answer is the next vehicle, never a big 0. -->
				<RecordAnswer
					{locale}
					value={minuteReading(Math.max(0, Math.ceil((next.predictedAt - now) / 60_000)), locale)}
					sentence={nextSentence(next)}
					time={stamp}
				/>
			{:else}
				<RecordAnswer
					{locale}
					value={null}
					time={stamp}
					state={emptyState}
					sentence={emptySentence}
				/>
			{/if}
		</div>
		{#if entry}
			<MapEntryCard
				{entry}
				fact={hydrated
					? nextVehicleFact(readings?.rows[0], { now, locale, lineNumber: display.line })
					: null}
			/>
		{/if}
		<!-- Only what is above stays drawn. From here down each part is drawn again for its reading,
		     whose length nobody knows before it is here. -->
		{#key waiting}
			<div class="min-w-0" data-slot="stop-live-predictions">
				<!-- The answer above carries this feed's Live stamp. The card holds the table's height
			     only while it waits, never around a short settled list. -->
				<RecordCard
					{title}
					reserve={waiting ? predictionsShape : undefined}
					interactive={!!readings?.rows.some(({ line }) => line !== null) ||
						(readings?.rows.length ?? 0) > predictionPageSize}
				>
					{#if waiting}
						<RecordPending {locale} live shape={predictionsShape} />
					{:else if readings?.rows.length}
						<StopPredictionTable
							rows={readings.rows}
							pageSize={predictionPageSize}
							caption={title}
							{locale}
							{city}
							{url}
							{timeZone}
							{now}
							{patterns}
						/>
					{:else if late && !scheduleOnly}
						<StateMark {locale} state="not_reporting" />
					{:else}
						<p>
							{#if emptyState}<StateMark {locale} state={emptyState} hiddenLabel />{/if}
							{emptySentence}
						</p>
					{/if}
					{#snippet evidence()}
						{#if readings?.rows.length}<p class="text-small text-muted-foreground">
								{t(
									`A prediction is ${possessive(agency.name)} estimate.`,
									`Une prévision est une estimation ${frenchAgency(agency).of}.`,
								)}
								{#if readings.rows.some(({ delay }) => delay === null)}{delayUnknownNote(
										'stop',
										locale,
									)}{/if}
								{t(
									'Trips with no prediction are not listed.',
									'Les trajets sans prévision ne sont pas affichés.',
								)}
								{#if !readings.rows.some(({ toward }) => toward)}{noHeadingNote(locale)}{/if}
							</p>{/if}
					{/snippet}
				</RecordCard>
			</div>
		{/key}
	</RecordGroup>
	{#key waiting}
		<RecordGroup class="gap-[var(--space-card-gap)]">
			<div
				id="stop-detail-notices"
				data-testid="stop-alerts"
				class="grid min-w-0 gap-[var(--space-card-gap)]"
			>
				{#if waiting && hasAlerts}
					<RecordCard title={t('Notices for this stop', 'Avis pour cet arrêt')}>
						<RecordPending {locale} live shape={noticeShape} />
					</RecordCard>
				{:else}
					<LineLiveNotices
						{snapshot}
						{now}
						{locale}
						{timeZone}
						{operator}
						stopNames={{ [id]: name }}
						scope={{ kind: 'stop', id, lines }}
						tracked={hasAlerts}
						href={link('/alerts', 'live')}
					/>
				{/if}
			</div>
		</RecordGroup>
		<RecordGroup class="gap-[var(--space-card-gap)]">
			<div id="stop-detail-facts">
				<AboutLiveFigures
					{locale}
					{operator}
					healthLink={link('/status', 'live')}
					errorLink={aboutTransitHref(link('/metrics'))}
					scope={t(
						'Agency predictions for this stop. The count includes trips expected here in the next 15 minutes.',
						'Prévisions de la société de transport pour cet arrêt. Le décompte couvre les trajets attendus ici dans les 15 prochaines minutes.',
					)}
					statusLabel={t(
						'How a prediction gets its status',
						'Comment est déterminé l’état d’une prévision',
					)}
					definition={t(
						'From the predicted delay at this stop: early is more than 1 minute ahead, late is more than 5 minutes behind, and on time is between those limits.',
						'Selon le retard prévu à cet arrêt\u00a0: en avance signifie plus d’une minute avant l’heure prévue, en retard signifie plus de 5 minutes après, et à l’heure se situe entre ces seuils.',
					)}
					captureText={waiting
						? ''
						: age === null
							? t('Trip updates unavailable.', 'Mises à jour des trajets indisponibles.')
							: t(
									`Trip updates: ${relativeReportAge(age, locale)}.`,
									`Mises à jour des trajets\u00a0: ${relativeReportAge(age, locale)}.`,
								)}
				/>
			</div>
		</RecordGroup>
	{/key}
{/snippet}

<div class="stop-cards min-w-0" data-slot="screen-content">
	{#if capture}
		<!-- Drawn once: the readings fill it as they arrive, and the map card never leaves it. -->
		<LiveCapture {city} {capture}>
			{#snippet children(snapshot, now, refreshed, waiting)}
				{#if trips}
					<LiveTripReport {city} kind="stop" {id} seed={trips} {now} {refreshed}>
						{#snippet children(report, unreported)}
							{@const early = waiting || unreported}
							{@render content(
								early ? null : snapshot,
								early ? null : report,
								early ? 0 : now,
								early,
							)}
						{/snippet}
					</LiveTripReport>
				{:else}
					{@render content(snapshot, null, now, waiting)}
				{/if}
			{/snippet}
		</LiveCapture>
	{:else}
		{@render content(null, null, Date.now())}
	{/if}
</div>
