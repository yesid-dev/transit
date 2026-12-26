<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import type { Awaitable, Ready } from '#lib/site/ready.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import LineMapEntry from '../mapEntry/LineMapEntry.svelte';
	import { mapEntry, type MapEntryPicture } from '../mapEntry/mapEntry.ts';
	import { furthestBehindFact } from '../mapEntry/mapEntryFacts.ts';
	import RecordBandBar from '../record/charts/RecordBandBar.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { arrival } from '#lib/live/arrival.svelte.ts';
	import LiveCapture from '#lib/live/LiveCapture.svelte';
	import {
		captureFamily,
		type CaptureSnapshot,
		type CaptureTripReport,
		type CityId,
		type LineId,
	} from '#lib/live/captureSnapshot.ts';
	import { feedAge } from '#lib/live/feedHealth.ts';
	import { capturePageHealth, lateNotice, pauseNotice } from '#lib/live/liveNotice.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import { page } from '$app/state';
	import {
		agencyName,
		countedUnit,
		dateAndClock,
		liveFeedNotPublishedForLine,
		liveDelayLabels,
		liveStampAge,
		tickingLiveStamp,
		lineNoVehicleSentence,
		lineVehicleSentence,
		noHeadingNote,
		scheduledClock,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import type { loadLineRecord } from '#lib/server/lineRecord.ts';
	import { vehicleLiveHref } from '../vehicles/vehicleLinks.ts';
	import { choose, rateStateText, tally } from '../record/recordText.ts';
	import { chartState } from '../record/charts/recordCharts.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordSkeleton from '../record/RecordSkeleton.svelte';
	import LineScheduleCard from './LineScheduleCard.svelte';
	import LineMeasurementLimits from './LineMeasurementLimits.svelte';
	import LiveVehicleTable from './LiveVehicleTable.svelte';
	import LineLivePredictions from './LineLivePredictions.svelte';
	import LineLiveNotices from './LineLiveNotices.svelte';
	import {
		delayStatuses,
		firstTripAhead,
		lineSilentCount,
		lineVehicleRows,
		vehicleCounts,
		type LineMainStop,
	} from './lineLiveReadings.ts';
	import { lineTimetableOnly } from './lineRecordText.ts';
	import { timetableOnlyReading } from './lineTimetable.svelte.ts';
	import type { RecordMeasure } from '#lib/server/engine.ts';

	let {
		heading,
		line,
		name,
		city,
		locale,
		url,
		operator,
		timeZone,
		scheduleOnly,
		tracksVehicles,
		hasAlerts,
		mainStops,
		realTime,
		mapPicture,
		capture,
		trips,
		record,
		stopNames,
		headsigns,
		predictionHeadsigns,
	}: {
		heading: Snippet;
		line: LineId;
		name: string;
		city: CityId;
		locale: Locale;
		url: URL;
		operator: string;
		timeZone: string;
		scheduleOnly: boolean;
		tracksVehicles: boolean;
		hasAlerts: boolean;
		mainStops: LineMainStop[];
		/** The agency publishes real-time data for this line. */
		realTime: boolean;
		/** The city's basemap picture framed on this line's stops. */
		mapPicture: MapEntryPicture | null;
		capture: Awaitable<CaptureSnapshot | null> | null;
		trips: Awaitable<CaptureTripReport | null> | null;
		record: Ready<ReturnType<typeof loadLineRecord>> | null | undefined;
		stopNames: Record<string, string>;
		headsigns: Record<number, string>;
		predictionHeadsigns: Record<number, string>;
	} = $props();
	const labels = $derived(liveDelayLabels(locale));
	const title = $derived(
		choose(locale, 'Vehicles running now', 'Véhicules en service en ce moment'),
	);
	const terms = $derived(overviewCopy[locale]);
	const display = transitDisplay();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const agency = $derived(agencyName(operator, page.data.provider));
	const link = (
		path: string,
		options?: { mode?: 'live' | 'record'; params?: Record<string, string> },
	) => frameLink(path, { locale, city, source: url, ...options });
	const stopHref = (id: string) => link('/stop/' + encodeURIComponent(id));
	const share = $derived(
		new URL(frameLink(url.pathname + url.search + url.hash, { locale, city, mode: 'live' }), url)
			.href,
	);
	// The server sends the card with its static line; the feed's readings take over in the browser.
	let hydrated = $state(false);
	onMount(() => {
		hydrated = true;
	});
	const punctuality = $derived(
		record?.sections.find(({ section }) => section === 'punctuality')?.answer,
	);
	const boundaries = $derived(
		record?.sections.find(({ section }) => section === 'boundaries')?.answer,
	);
	const timetableOnly = timetableOnlyReading(() => ({
		line: `${city}/${line}`,
		answer: punctuality,
	}));
	const answered = arrival(() => punctuality);
	/** The line's punctuality as measured, once its answer is here. */
	const historical = () => {
		const reading = answered();
		const result = reading?.value;
		return (
			reading && {
				value: result?.kind === 'answer' && result.answer.form === 'measure' ? result.answer : null,
			}
		);
	};
	const onTrips = (snapshot: CaptureSnapshot | null) =>
		!!snapshot?.vehicle_positions?.some(({ route_id, trip_id }) => route_id === line && trip_id);
	/** The map has nothing of a line that is timetable only, unless a vehicle is on a trip now. */
	const entryFor = (snapshot: CaptureSnapshot | null) =>
		mapEntry(
			{
				kind: 'line',
				id: line,
				name: display.lineName(line),
				type: display.directory.type(line),
				live: page.data.provider?.inputs.vehicle_positions !== false,
			},
			'live',
			{
				locale,
				city,
				source: url,
				placement: 'line',
				realTime: realTime && (!timetableOnly() || onTrips(snapshot)),
				picture: mapPicture,
			},
		);

	function describeRows(snapshot: CaptureSnapshot | null, now: number) {
		return (
			lineVehicleRows(snapshot, line, now)?.map((row) => ({
				...row,
				href:
					tracksVehicles && row.vehicleId
						? vehicleLiveHref(row.vehicleId, url, locale, city)
						: undefined,
				destination:
					row.toward === null ? null : display.directionLabel(row.toward, headsigns, locale),
				nextStop:
					row.stop && Object.hasOwn(stopNames, row.stop) && stopNames[row.stop]
						? {
								name: stopDisplayName(display.readName(stopNames[row.stop] ?? '', locale)),
								href: stopHref(row.stop),
							}
						: undefined,
			})) ?? null
		);
	}
</script>

{#snippet schedule()}
	{#if record}<LineScheduleCard {record} {locale} {url} {headsigns} />{/if}
{/snippet}

{#snippet body(
	snapshot: CaptureSnapshot | null,
	now: number,
	historical: RecordMeasure | null,
	refreshed: boolean,
	waiting = false,
)}
	{@const feed = captureFamily(snapshot, 'vehicle_positions')}
	{@const health = capturePageHealth('line', { snapshot }, now)}
	{@const healthAge = feedAge(health[0])}
	{@const age = healthAge?.seconds ?? null}
	{@const paused = pauseNotice(health, locale)}
	{@const late = paused
		? null
		: lateNotice(health, { agency, locale, shown: false, countNoData: false })}
	{@const rows = describeRows(snapshot, now)}
	{@const live = rows !== null}
	{@const counts = vehicleCounts(rows ?? [])}
	{@const bands = delayStatuses.map((status) => ({
		id: status,
		status,
		label: labels[status],
		share: counts[status],
		valueLabel: countedUnit(counts[status], 'vehicle', locale),
	}))}
	{@const stamp = paused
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
					late: !!late,
					label: late ? liveStampAge(age, locale, 'behind') : undefined,
				})
			: late
				? { kind: 'live' as const, late: true, label: liveStampAge(null, locale, 'behind') }
				: undefined}
	{@const silent = lineSilentCount(snapshot, line, now)}
	{@const limits =
		historical &&
		lineTimetableOnly(historical) &&
		(!rows?.length ||
			(snapshot?.vehicle_positions
				?.filter(({ route_id }) => route_id === line)
				.every(({ trip_id }) => !trip_id) ??
				false))}
	<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
		<div data-screen-intro class="min-[1280px]:-mb-4">{@render heading()}</div>
		<div id="line-detail-profile" data-slot="screen-answer" class="live-answer min-[1280px]:-mb-4">
			{#if waiting}
				<RecordPending {locale} shape="answer" liveAnswer />
			{:else if live && rows && !limits}
				{#snippet citation()}
					<CiteBlock
						{locale}
						text={[
							`${name} · ${t('Vehicle positions', 'Positions des véhicules')} · ${operator}`,
							feed?.captured_at ? dateAndClock(feed.captured_at, locale, timeZone) : '',
							share,
						]
							.filter(Boolean)
							.join(' ')}
					/>
				{/snippet}
				{#snippet actions()}<RecordActionGroup
						{locale}
						href={share}
						files={[]}
						{citation}
					/>{/snippet}
				{#if rows.length}
					<RecordAnswer
						{locale}
						value={tally(rows.length, locale)}
						sentence={lineVehicleSentence(counts, locale)}
						time={stamp}
						{actions}
					/>
				{:else}
					<!-- At zero the answer says what runs next, never a big 0. -->
					{#snippet quiet(first: string | null)}
						<RecordAnswer
							{locale}
							value={null}
							sentence={lineNoVehicleSentence(
								first === null ? null : scheduledClock(first, locale),
								locale,
							)}
							time={stamp}
							{actions}
						/>
					{/snippet}
					{#if boundaries}
						{#await boundaries}
							{@render quiet(null)}
						{:then answer}
							{@render quiet(
								firstTripAhead(
									answer.kind === 'answer' && answer.answer.form === 'series'
										? answer.answer
										: undefined,
									now,
									timeZone,
								),
							)}
						{/await}
					{:else}
						{@render quiet(null)}
					{/if}
				{/if}
			{:else if limits && historical}
				{#snippet reason()}<p>
						{historical.coverage_note?.[locale] ??
							t(
								'There are no usable observations for this line on these dates. Its timetable is shown below.',
								'Il n’y a pas d’observations utilisables pour cette ligne à ces dates. Son horaire est présenté ci-dessous.',
							)}
					</p>{/snippet}
				<RecordAnswer
					{locale}
					value={null}
					state={chartState(historical.state)}
					sentence={rateStateText(historical, locale)}
					meta={reason}
				/>
			{:else}
				<RecordAnswer
					{locale}
					value={null}
					state={paused ? undefined : late ? 'not_reporting' : 'no_live_data'}
					time={stamp}
					sentence={paused
						? paused.message
						: late
							? late.message
							: t(
									'Live vehicle positions are temporarily unavailable.',
									'Les positions des véhicules en direct sont temporairement indisponibles.',
								)}
				/>
			{/if}
		</div>
		{@const entry = entryFor(snapshot)}
		{#if entry}
			{@const vehicles = hydrated ? (rows ?? []) : []}
			<LineMapEntry {entry} {city} {line} {vehicles} fact={furthestBehindFact(vehicles, locale)} />
		{/if}
		<!-- Only what is above stays drawn. From here down each part is drawn again for its reading,
		     whose length nobody knows before it is here. -->
		{#key waiting}
			{#if !limits}
				<!-- The answer above carries this feed's Live stamp: one stamp per screen and feed. -->
				<div id="line-detail-live" class="min-w-0">
					<RecordCard interactive {title}>
						{#if waiting}
							<RecordSkeleton shape="bands" />
							<RecordPending
								{locale}
								live
								shape={{ shape: 'rows', count: 3, lines: 1, lead: 'none' }}
							/>
						{:else if rows?.length}
							<div class="mb-4">
								<RecordBandBar
									label={bands.map(({ label, valueLabel }) => `${label}, ${valueLabel}`).join('. ')}
									{bands}
								/>
							</div>
							<LiveVehicleTable
								{rows}
								{agency}
								unpublished={page.data.provider?.unpublished_vehicle_fields}
								{locale}
								{now}
								{title}
								noHeading={rows.some(({ toward }) => toward !== null)
									? undefined
									: noHeadingNote(
											locale,
											rows.every(({ stop }) => stop === null),
										)}
							/>
						{:else if live}
							<p>
								{t(
									'No vehicles are reporting on this line.',
									'Aucun véhicule ne transmet sa position sur cette ligne.',
								)}
							</p>
						{:else if paused}
							<p>{paused.message}</p>
						{:else}
							<p>
								{t(
									'Live vehicle positions are temporarily unavailable.',
									'Les positions des véhicules en direct sont temporairement indisponibles.',
								)}
							</p>
						{/if}
						{#snippet evidence()}
							{#if silent !== null}
								<p>{terms.silent}{t(': ', '\u00a0: ')}{tally(silent, locale)}</p>
							{/if}
						{/snippet}
					</RecordCard>
				</div>
			{/if}
			{#if !limits && trips && mainStops.length}
				<div id="line-detail-directions">
					<LineLivePredictions
						{city}
						{line}
						stops={mainStops}
						headsigns={predictionHeadsigns}
						seed={trips}
						{refreshed}
						waiting={!snapshot && waiting}
						{now}
						{locale}
						{timeZone}
						{stopHref}
					/>
				</div>
			{/if}
		{/key}
	</RecordGroup>
	{#key waiting}
		<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
			{#if !limits}
				<div id="alerts">
					<LineLiveNotices
						scope={{ kind: 'line', id: line }}
						{snapshot}
						{now}
						{locale}
						{timeZone}
						{operator}
						{stopNames}
						pending={waiting && hasAlerts}
						tracked={hasAlerts}
						href={link('/alerts', { mode: 'live', params: { route: line } })}
					/>
				</div>
			{/if}
			{@render schedule()}
		</RecordGroup>
		<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
			{#if limits}
				<LineMeasurementLimits {locale} methodHref={link('/metrics')} scheduleOnly={false} />
			{:else}
				<AboutLiveFigures
					{locale}
					{operator}
					healthLink={link('/status', { mode: 'live' })}
					captureAge={age}
				/>
			{/if}
		</RecordGroup>
	{/key}
{/snippet}

<div data-slot="screen-content" class="min-w-0">
	{#if scheduleOnly}
		<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
			<div data-screen-intro class="min-[1280px]:-mb-4">{@render heading()}</div>
			<div id="line-detail-profile" data-slot="screen-answer" class="min-[1280px]:-mb-4">
				{#snippet message()}
					<p>
						{liveFeedNotPublishedForLine(agency, locale)}
					</p>
				{/snippet}
				<RecordAnswer
					{locale}
					value={null}
					state="no_live_data"
					sentence={t('No live data for this line', 'Aucune donnée en direct pour cette ligne')}
					meta={message}
				/>
			</div>
			{@render schedule()}
		</RecordGroup>
		<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)"
			><LineMeasurementLimits {locale} methodHref={link('/metrics')} /></RecordGroup
		>
	{:else if capture}
		<!-- Drawn once: the readings fill it as they arrive, and the map card never leaves it. -->
		<LiveCapture {city} {capture}>
			{#snippet children(snapshot, now, refreshed, waiting)}
				<!-- With no vehicle on a trip, the line's record says whether it is measured at all. -->
				{@const asks =
					!!punctuality && !!lineVehicleRows(snapshot, line, now) && !onTrips(snapshot)}
				{@const reading = asks ? historical() : { value: null }}
				{@render body(snapshot, now, reading?.value ?? null, refreshed, waiting || !reading)}
			{/snippet}
		</LiveCapture>
	{:else}
		{@render body(null, Date.now(), null, false)}
	{/if}
</div>

<style>
	/* The room of a figure, its sentence, its stamp and its buttons, whatever the answer says and
	   while it waits, so the map card under it stays where it is. Beside the controls rail, from
	   64rem to 80rem, the sentence has a line of its own. */
	.live-answer {
		min-block-size: 13.28125rem;
	}
	@media (width >= 40rem) {
		.live-answer {
			min-block-size: 7.8125rem;
		}
	}
	@media (64rem <= width < 80rem) {
		.live-answer {
			min-block-size: 10.84375rem;
		}
	}
	@media print {
		.live-answer {
			min-block-size: 0;
		}
	}
</style>
