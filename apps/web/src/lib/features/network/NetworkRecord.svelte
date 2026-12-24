<script lang="ts">
	import type { Ready } from '#lib/site/ready.ts';
	import { page } from '$app/state';
	import {
		agencyName,
		citationSource,
		pageCitation,
		recordPercent,
		roomOnBoardUnavailable,
		tripOutcomeHeaders,
		tripOutcomeLabels,
		tripOutcomeNote,
		tripsRunBase,
		tripsRunShareLabel,
		unconfirmedTripsRange,
	} from '#lib/site/presenter.ts';
	import { tripOutcomes } from '../record/tripOutcomes.ts';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import { DashboardGrid } from '@yesid/ui/layout';
	import type { DataTableColumn } from '@yesid/ui/table';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { loadNetworkRecord } from '#lib/server/networkRecord.ts';
	import type { RecordCell, RecordMeasure, RecordSeries } from '#lib/server/engine.ts';
	import { carryFrameState } from '#lib/site/frameState.ts';
	import { pinnedRecordUrl } from '../record/recordScreen.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import {
		countedUnit,
		dateRange,
		delayReading,
		deliveryFacts,
		recordRatio,
		recordStamp,
		rowSentence,
		shortServiceDay,
	} from '#lib/site/presenter.ts';
	import {
		choose,
		countedRecordDays,
		delayReadingNotes,
		measuredShare,
		pooledDays,
		punctualityWeighting,
		presentRecordLead,
		recordConnection,
		tally,
		timingBasis,
	} from '../record/recordText.ts';
	import { recordSectionLinks } from '../record/recordLinks.ts';
	import { recordState } from '../record/recordStates.ts';
	import { chartState } from '../record/charts/recordCharts.ts';
	import RecordChart from '../record/charts/RecordChart.svelte';
	import RecordChartToggle from '../record/charts/RecordChartToggle.svelte';
	import ThresholdExplorer from '../record/ThresholdExplorer.svelte';
	import {
		defaultThresholdSelection,
		type ThresholdSelection,
	} from '../record/thresholdExplorer.ts';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordSkeleton from '../record/RecordSkeleton.svelte';
	import type { RecordWaiting } from '../record/recordWaiting.ts';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import StateMark from '../record/StateMark.svelte';
	import AboutFigures from '../record/AboutFigures.svelte';
	import { aboutMethodField } from '../record/aboutMethodRow.ts';
	import AboutFiguresWaiting from '../home/AboutFiguresWaiting.svelte';
	import WaitingFoot from '../home/WaitingFoot.svelte';
	import RecordDataTable from '../record/RecordDataTable.svelte';
	import NetworkRecordReading from './NetworkRecordReading.svelte';
	import { answered } from '../record/recordOutcome.ts';
	import { recordOutcomeReader } from '../record/recordOutcomeReader.ts';
	import { networkCrowdingRows } from './networkRecordText.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import MapEntryCard from '../mapEntry/MapEntryCard.svelte';
	import { mapEntry, type MapEntryPicture } from '../mapEntry/mapEntry.ts';

	let {
		record,
		subject,
		operator,
		locale,
		url,
		realTime = true,
		mapPicture = null,
	}: {
		record: Ready<ReturnType<typeof loadNetworkRecord>> | null;
		subject: string;
		operator: string;
		locale: Locale;
		url: URL;
		/** False when the agency publishes no real-time data for the chosen vehicle type. */
		realTime?: boolean;
		/** The city's basemap picture for the door to the map. */
		mapPicture?: MapEntryPicture | null;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const term = $derived(overviewCopy[locale]);
	const stamp = $derived(
		record ? { kind: 'record' as const, label: recordStamp(record.period, locale) } : undefined,
	);
	const pinned = $derived(
		pinnedRecordUrl(url, { pathnameOnly: true, city: record?.city, period: record?.period }),
	);
	const entry = $derived(
		record
			? mapEntry({ kind: 'network' }, 'record', {
					locale,
					city: record.city,
					source: pinnedRecordUrl(url, { city: record.city, period: record.period }),
					placement: 'network',
					realTime,
					hasRecord: true,
					picture: mapPicture,
				})
			: null,
	);
	const copy = $derived({
		bands: t('Early, on time and late', 'En avance, à l’heure et en retard'),
		delay: t('How late, how early', 'Retards et avances'),
		trend: t('Day by day', 'Jour par jour'),
		delivery: t('Trips run, cancelled and missing', 'Trajets effectués, annulés et manquants'),
		hours: t('By hour and weekday', 'Par heure et jour de la semaine'),
		crowding: t('Room on board', 'Places à bord'),
	});
	const csv = $derived(
		Object.entries(copy).map(([section, label]) => ({
			label,
			href: recordSectionLinks(pinned, section).csv,
		})),
	);
	const scheduleChangesHref = $derived(
		record ? localizeHref('/schedule-changes', locale, record.city) : null,
	);
	// The weekday and weekend rows, and the days of the trips table at its page size.
	// Day 1: the city has no Record yet. The title explains it once and no Record card is drawn.
	const readings = recordOutcomeReader();
	const recorded = $derived(readings.availability() === 'recorded');
	const dayTypesWaiting: RecordWaiting = { shape: 'facts', count: 2 };
	const deliveryDaysWaiting: RecordWaiting = { shape: 'table', rows: 7 };
	let trendTable = $state(false);
	let hourTable = $state(false);
	let delayTable = $state(false);
	let thresholdSelection = $state<ThresholdSelection>(defaultThresholdSelection());

	const number = (count: number | null | undefined) =>
		count == null ? t('Unknown', 'Inconnu') : tally(count, locale);
	function deliveryDay(day: string, cell: RecordSeries['cells'][number]) {
		// Every column comes from one breakdown, so the row adds up to Scheduled.
		const outcomes = cell.state === 'measured' ? tripOutcomes(cell.evidence) : null;
		const value = (key: Exclude<keyof NonNullable<typeof outcomes>, 'known'>) =>
			outcomes
				? number(outcomes[key])
				: recordState(chartState(cell.state === 'measured' ? 'unknown' : cell.state))[locale];
		return {
			id: day,
			label: shortServiceDay(day, locale),
			scheduled: value('scheduled'),
			noLiveData: value('noLiveData'),
			statusUnknown: value('statusUnknown'),
			ran: value('ran'),
			cancelled: value('cancelled'),
			missing: value('missing'),
			share: outcomes
				? recordRatio(outcomes.ran, tally(outcomes.scheduled, locale), locale)
				: value('ran'),
			facts: outcomes
				? rowSentence(
						[
							deliveryFacts(outcomes.cancelled, outcomes.missing, locale),
							outcomes.noLiveData > 0 &&
								`${tally(outcomes.noLiveData, locale)} ${headers.noLiveData.toLocaleLowerCase(locale)}`,
							outcomes.statusUnknown > 0 &&
								`${tally(outcomes.statusUnknown, locale)} ${headers.statusUnknown.toLocaleLowerCase(locale)}`,
						],
						locale,
					)
				: null,
			measured: outcomes !== null,
		};
	}
	type DeliveryDay = ReturnType<typeof deliveryDay>;
	type CrowdingRow = { id: string; label: string; share: string };
	const headers = $derived(tripOutcomeHeaders(locale));
	const outcomeLabels = $derived(tripOutcomeLabels(locale));
	const deliveryColumns = $derived<DataTableColumn<DeliveryDay>[]>([
		{ key: 'scheduled', header: headers.scheduled, numeric: true, cell: scheduledCell },
		{ key: 'noLiveData', header: headers.noLiveData, numeric: true, cell: noLiveDataCell },
		{
			key: 'statusUnknown',
			header: headers.statusUnknown,
			numeric: true,
			cell: statusUnknownCell,
		},
		{ key: 'ran', header: headers.ran, numeric: true, cell: ranCell },
		{ key: 'cancelled', header: headers.cancelled, numeric: true, cell: cancelledCell },
		{ key: 'missing', header: headers.missing, numeric: true, cell: missingCell },
	]);
	const crowdingColumns = $derived<DataTableColumn<CrowdingRow>[]>([
		{
			key: 'share',
			header: t('Share of measured time', 'Part du temps mesuré'),
			numeric: true,
			cell: crowdingCell,
		},
	]);
	function sample(cell: Pick<RecordCell, 'evidence'>) {
		const count = cell.evidence.counts.classified;
		const included = cell.evidence.days_included;
		const days = record
			? countedRecordDays(
					{ start_date: record.period.from, end_date: record.period.to, days_included: included },
					locale,
				)
			: countedUnit(included.length, 'day', locale);
		return [count == null ? '' : countedUnit(count, 'event', locale), days]
			.filter(Boolean)
			.join(', ');
	}

	function dayTypeReading(series: RecordSeries, weekday: boolean) {
		const matching = series.cells.filter(({ key }) =>
			weekday
				? key.day_type === 'weekday'
				: key.day_type === 'saturday' || key.day_type === 'sunday',
		);
		const measured = matching.filter((cell) => measuredShare(cell, 'on_time') != null);
		const sample = measured.reduce(
			(total, cell) => total + (cell.evidence.counts.classified ?? 0),
			0,
		);
		const onTime = measured.reduce((total, cell) => total + (cell.evidence.counts.on_time ?? 0), 0);
		return {
			share: sample > 0 ? onTime / sample : null,
			sample,
			days: new Set(measured.flatMap((cell) => cell.evidence.days_included)).size,
			state: chartState(
				matching.find((cell) => cell.state === 'too_few_to_judge')?.state ?? matching[0]?.state,
			),
		};
	}
</script>

{#snippet deliveryShare(row: DeliveryDay)}{row.share}{/snippet}
{#snippet scheduledCell(row: DeliveryDay)}{row.scheduled}{/snippet}
{#snippet noLiveDataCell(row: DeliveryDay)}{row.noLiveData}{/snippet}
{#snippet statusUnknownCell(row: DeliveryDay)}{row.statusUnknown}{/snippet}
{#snippet ranCell(row: DeliveryDay)}{row.ran}{/snippet}
{#snippet cancelledCell(row: DeliveryDay)}{row.cancelled}{/snippet}
{#snippet missingCell(row: DeliveryDay)}{row.missing}{/snippet}
{#snippet crowdingCell(row: CrowdingRow)}{row.share}{/snippet}

{#snippet about(
	period: { from: string; to: string },
	city: string,
	answer: RecordMeasure | null,
	waiting = false,
)}
	{@const method = carryFrameState(localizeHref('/metrics', locale, city), pinned)}
	{@const fields = [
		{ key: 'period', label: term.period, text: dateRange(period, locale) },
		{
			key: 'counted',
			label: term.counted,
			waiting,
			text: answer
				? [
						`${sample(answer)}.`,
						punctualityWeighting[locale],
						period.from === period.to ? null : pooledDays[locale],
					]
						.filter(Boolean)
						.join(' ')
				: null,
		},
		{
			key: 'observed',
			label: term.observed,
			waiting: waiting && 4,
			text: answer
				? [
						answer.evidence.share_observed == null
							? null
							: term.observedShare(
									recordPercent(answer.evidence.share_observed, locale),
									answer.evidence.counts.scheduled == null
										? undefined
										: tally(answer.evidence.counts.scheduled, locale),
								),
						timingBasis(answer.evidence.counts, locale),
						answer.coverage_note?.[locale],
					]
						.filter(Boolean)
						.join(' ')
				: null,
		},
		{ key: 'means', label: term.means, text: term.definition },
		aboutMethodField(method, locale),
		{
			key: 'source',
			label: term.source,
			text: term.feeds(agencyName(operator, page.data.provider)),
		},
	]}
	{#if waiting}<AboutFiguresWaiting title={term.about} {fields} />
	{:else}<AboutFigures title={term.about} {fields} />{/if}
{/snippet}

<RecordScreen class="min-w-0">
	<!-- The title, the answer and the cards share one section: no page divider stands between the
	     title and the answer. -->
	<RecordGroup>
		<ScreenTitle title={t('Network health', 'Santé du réseau')} subtitle={subject} />
		<div class="screen-content" data-slot="screen-content">
			{#if recorded}<div data-slot="screen-answer">
					{#if !record || !stamp}
						<RecordAnswer
							{locale}
							value={null}
							state="not_measured"
							sentence={recordState('not_measured')[locale]}
						/>
					{:else}
						{#await record.punctuality}
							{#key record.punctuality}<RecordPending
									shape="answer"
									{locale}
									answer={record.punctuality}
								/>{/key}
						{:then result}
							{@const outcome = readings.outcome(result)}
							{@const arrived = answered(outcome)}
							{#if outcome.kind === 'busy'}<RecordPending {locale} busy shape="answer" />
							{:else if outcome.kind === 'unavailable'}
								<RecordAnswer
									{locale}
									value={null}
									sentence={recordConnection.unreachable[locale]}
									time={stamp}
								/>
							{:else if arrived && arrived.answer.form === 'measure'}
								{@const answer = arrived.answer}
								{@const lead = presentRecordLead(
									arrived.lastGood
										? { kind: 'answer', answer, lastGood: true }
										: { kind: 'answer', answer },
									'on_time',
									{
										sentence: t(
											'of recorded stop arrivals were on time across the network.',
											'des passages enregistrés aux arrêts étaient à l’heure sur le réseau.',
										),
										sample: [
											answer.evidence.counts.classified == null
												? null
												: countedUnit(answer.evidence.counts.classified, 'event', locale),
										],
									},
									locale,
								)}
								<RecordAnswer
									{locale}
									value={lead.value}
									state={lead.state}
									sentence={lead.sentence}
									time={lead.time}
									evidence={lead.evidence}
								>
									{#snippet actions()}
										<RecordActionGroup {locale} href={pinned.href} files={csv}>
											{#snippet citation()}
												<CiteBlock
													{locale}
													text={pageCitation(
														`${t('Network health', 'Santé du réseau')}, ${subject}`,
														record.period,
														pinned.href,
														locale,
														citationSource(operator, page.data.provider, locale),
													)}
												/>
											{/snippet}
										</RecordActionGroup>
									{/snippet}
								</RecordAnswer>
							{/if}
						{/await}
					{/if}
				</div>{/if}
			{#if record && stamp && recorded}
				<DashboardGrid gutter={false} minTile="24rem" class="items-start">
					<NetworkRecordReading
						id="bands"
						title={copy.bands}
						{locale}
						{stamp}
						answer={record.punctuality}
						waiting="bands"
					>
						{#snippet reading(result)}
							{#if result.form !== 'series'}
								<RecordChart
									input={{ kind: 'bands', answer: result }}
									title={copy.bands}
									{locale}
									id="network-bands"
								/>
							{/if}
							<p class="mt-3 text-small text-muted-foreground">
								{t(
									'Early is more than 1 minute ahead of the timetable. Late is more than 5 minutes behind it.',
									'Un passage est en avance de plus d’une minute sur l’horaire ou en retard de plus de 5 minutes.',
								)}
							</p>
						{/snippet}
						{#snippet after()}
							<h3 class="mt-4 font-semibold">
								{t('Weekdays against weekends', 'Semaine et fin de semaine')}
							</h3>
							{#await record.dayTypes}
								{#key record.dayTypes}<RecordPending
										shape={dayTypesWaiting}
										{locale}
										answer={record.dayTypes}
									/>{/key}
							{:then days}
								{@const split = readings.answer(days)}
								{#if split && split.form === 'series'}
									<FactList>
										{#each [true, false] as weekday (weekday)}
											{@const reading = dayTypeReading(split, weekday)}
											<FactRow
												label={weekday
													? t('Monday to Friday', 'Du lundi au vendredi')
													: t('Saturday and Sunday', 'Samedi et dimanche')}
												detail={reading.share == null
													? undefined
													: `${countedUnit(reading.sample, 'event', locale)}, ${countedUnit(reading.days, 'day', locale)}`}
											>
												{#if reading.share == null}<StateMark
														state={reading.state}
														{locale}
													/>{:else}
													<strong>{recordPercent(reading.share, locale)}</strong>
												{/if}
											</FactRow>
										{/each}
									</FactList>
								{:else if readings.outcome(days).kind === 'busy'}<RecordPending
										{locale}
										busy
										shape={dayTypesWaiting}
									/>
								{:else}<p>{t('Unavailable', 'Indisponible')}</p>{/if}
							{/await}
						{/snippet}
					</NetworkRecordReading>
					<section id="delay" class="grid min-w-0">
						<RecordCard interactive title={copy.delay} {stamp} stampRule reserve="histogram">
							{#await record.delayDistribution}
								{#key record.delayDistribution}<RecordPending
										shape="histogram"
										{locale}
										answer={record.delayDistribution}
									/>{/key}
							{:then distribution}
								{@const histogram = readings.answer(distribution)}
								{#if histogram}
									<div class="grid gap-3">
										<RecordChart
											input={{
												kind: 'histogram',
												answer: histogram,
												boundaries: [
													thresholdSelection.earlyMinutes,
													thresholdSelection.lateMinutes,
												],
											}}
											title={copy.delay}
											{locale}
											id="network-delay"
											table={delayTable}
										/>
										{#if histogram.state === 'measured' && histogram.cells.length > 0}
											<ThresholdExplorer
												distribution={histogram}
												bind:selection={thresholdSelection}
												{locale}
											/>
										{/if}
									</div>
								{:else if readings.outcome(distribution).kind === 'busy'}<RecordPending
										{locale}
										busy
										shape="histogram"
									/>
								{:else}<p>{recordConnection.unreachable[locale]}</p>{/if}
							{/await}
							{#await record.punctuality}
								<!-- The median and the latest 1 in 10: two facts, each with its detail line. -->
								<RecordSkeleton shape={{ shape: 'facts', count: 4 }} />
							{:then result}
								{@const rate = readings.answer(result)}
								{#if rate && rate.form === 'measure' && rate.state === 'measured'}
									{@const reading = rate}
									<div class="grid gap-4">
										<FactList>
											<FactRow
												label={t('Median', 'Médiane')}
												emphasis
												detail={t(...delayReadingNotes.median.note)}
											>
												{delayReading(reading.value.median_delay, locale)}
											</FactRow>
											<FactRow
												label={t(...delayReadingNotes.latest.label)}
												emphasis
												detail={t(...delayReadingNotes.latest.note)}
											>
												{delayReading(reading.value.p90_delay, locale)}
											</FactRow>
										</FactList>
									</div>
								{/if}
							{/await}
							{#snippet evidence()}
								{#await record.delayDistribution}<WaitingFoot />{:then result}
									{@const counted = readings.answer(result)}
									{#if counted}
										<RecordEvidenceLine sample={sample(counted)} />
									{/if}
								{/await}
							{/snippet}
							{#snippet toggle()}
								{#await record.delayDistribution then result}
									{@const histogram = readings.answer(result)}
									{#if histogram}
										{#if histogram.cells.length}
											<RecordChartToggle
												bind:table={delayTable}
												controls="network-delay"
												{locale}
											/>
										{/if}
									{/if}
								{/await}
							{/snippet}
						</RecordCard>
					</section>
				</DashboardGrid>
				{#if entry}<MapEntryCard {entry} />{/if}
				<!-- The trips table has six counts: a tile under 40rem would cut it off. -->
				<DashboardGrid gutter={false} minTile="40rem">
					<NetworkRecordReading
						id="trend"
						title={copy.trend}
						{locale}
						{stamp}
						answer={record.trend}
						waiting="trend"
						fill
					>
						{#snippet reading(result)}
							{#if result.form === 'series'}<RecordChart
									input={{ kind: 'trend', answer: result }}
									title={copy.trend}
									{locale}
									id="network-trend"
									table={trendTable}
									fill
								/>{/if}
						{/snippet}
						{#snippet control()}<RecordChartToggle
								bind:table={trendTable}
								controls="network-trend"
								{locale}
							/>{/snippet}
					</NetworkRecordReading>
					<NetworkRecordReading
						id="delivery"
						title={copy.delivery}
						{locale}
						{stamp}
						interactive
						answer={record.delivery}
						waiting="trip-facts"
						more={deliveryDaysWaiting}
					>
						{#snippet reading(result)}
							{@const outcomes =
								result.form !== 'series' && result.state === 'measured'
									? tripOutcomes(result.evidence)
									: null}
							{#if outcomes && result.form !== 'series'}
								{@const uncertainty = unconfirmedTripsRange(
									outcomes.ran,
									outcomes.known,
									outcomes.statusUnknown,
									locale,
								)}
								<dl class="mb-4 grid gap-2">
									<div class="flex flex-wrap justify-between gap-x-3">
										<dt>{tripsRunShareLabel(locale)}</dt>
										<dd class="ml-auto text-right tabular-nums">
											<strong
												>{result.value.trips_run == null
													? t('Unknown', 'Inconnu')
													: recordPercent(result.value.trips_run, locale)}</strong
											>
											<span class="block text-small text-muted-foreground"
												>{tripsRunBase(outcomes.ran, outcomes.known, locale)}</span
											>
											{#if uncertainty}
												<span class="block text-small text-muted-foreground">{uncertainty}</span>
											{/if}
										</dd>
									</div>
									{#each [['cancelled', outcomes.cancelled], ['missing', outcomes.missing], ['statusUnknown', outcomes.statusUnknown], ['noLiveData', outcomes.noLiveData], ['scheduled', outcomes.scheduled]] as const as [key, count] (key)}
										<div class="flex flex-wrap justify-between gap-x-3">
											<dt>{outcomeLabels[key]}</dt>
											<dd class="ml-auto text-right tabular-nums">
												{#if key === 'scheduled'}<strong>{number(count)}</strong>{:else}{number(
														count,
													)}{/if}
											</dd>
										</div>
									{/each}
								</dl>
								<p class="mb-2 text-small text-muted-foreground">{tripOutcomeNote(locale)}</p>
								{#if scheduleChangesHref}
									<a
										class="mb-4 inline-flex min-h-11 items-center text-primary underline"
										href={scheduleChangesHref}
										>{t(
											'Compare published timetables between two dates',
											'Comparer les horaires publiés entre deux dates',
										)}</a
									>
								{/if}
							{:else}<StateMark
									state={chartState(result.state === 'measured' ? 'unknown' : result.state)}
									{locale}
								/>{/if}
							{#await record.deliveryDays}
								{#key record.deliveryDays}<RecordPending
										{locale}
										answer={record.deliveryDays}
										shape={deliveryDaysWaiting}
									/>{/key}
							{:then days}
								{@const byDay = readings.answer(days)}
								{#if byDay && byDay.form === 'series' && byDay.cells.length}
									{@const rows = byDay.cells.flatMap((cell) =>
										typeof cell.key.day !== 'string' ? [] : [deliveryDay(cell.key.day, cell)],
									)}
									<RecordDataTable
										{locale}
										title={copy.delivery}
										rowHeader={t('Service date', 'Date de service')}
										shortNames
										columns={deliveryColumns}
										{rows}
										pageSize={rows.length > 7 ? 7 : undefined}
										scrollMinWidth="30rem"
										phone={{
											value: deliveryShare,
											empty: (row) => !row.measured,
											line: (row) => (row.measured ? row.facts : row.ran),
										}}
									/>
								{:else if readings.outcome(days).kind === 'busy'}<RecordPending
										{locale}
										busy
										shape={deliveryDaysWaiting}
									/>{/if}
							{/await}
						{/snippet}
					</NetworkRecordReading>
				</DashboardGrid>
				<NetworkRecordReading
					id="hours"
					title={copy.hours}
					{locale}
					{stamp}
					answer={record.hours}
					waiting="grid"
				>
					{#snippet reading(result)}
						{#if result.form === 'series'}<RecordChart
								input={{ kind: 'hours', answer: result }}
								title={copy.hours}
								{locale}
								id="network-hours"
								table={hourTable}
							/>{/if}
					{/snippet}
					{#snippet control()}<RecordChartToggle
							bind:table={hourTable}
							controls="network-hours"
							{locale}
						/>{/snippet}
				</NetworkRecordReading>
				<NetworkRecordReading
					id="crowding"
					title={copy.crowding}
					{locale}
					{stamp}
					answer={record.crowding}
					waiting={{ shape: 'table', rows: 6 }}
					compactWhenSettled
					foot={page.data.provider?.inputs.occupancy !== false}
				>
					{#snippet reading(result)}
						{#if result.form !== 'series' && result.state === 'measured'}
							<RecordDataTable
								{locale}
								title={copy.crowding}
								rowHeader={t('Room on board', 'Places à bord')}
								columns={crowdingColumns}
								rows={networkCrowdingRows(result.value, locale)}
								scrollMinWidth="24rem"
								value="share"
								phone={{}}
							/>
						{:else if result.state === 'not_tracked'}
							<p>
								{#if page.data.provider?.inputs.occupancy === false}<StateMark
										state="not_published"
										{locale}
									/>{/if}
								{roomOnBoardUnavailable(
									agencyName(operator, page.data.provider),
									locale,
									page.data.provider?.inputs.occupancy,
								)}
							</p>
						{:else}<StateMark state={chartState(result.state)} {locale} />{/if}
					{/snippet}
				</NetworkRecordReading>
			{/if}
		</div>
	</RecordGroup>
	{#if record && stamp && recorded}
		<RecordGroup>
			<!-- On the page from the first frame; the two sentences that need the answer pulse. -->
			{#await record.punctuality}
				{@render about(record.period, record.city, null, true)}
			{:then result}
				{@const rate = readings.answer(result)}
				{@render about(record.period, record.city, rate && rate.form === 'measure' ? rate : null)}
			{/await}
		</RecordGroup>
	{/if}
</RecordScreen>

<style>
	.screen-content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-card-gap);
		min-inline-size: 0;
	}
</style>
