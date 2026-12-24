<script lang="ts">
	import { isSettled, whenAll, type Awaitable, type Ready } from '#lib/site/ready.ts';
	import type { Snippet } from 'svelte';
	import './stopCards.css';
	import { page } from '$app/state';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import { groupAlertCards, recordAlertCards } from '#lib/features/alerts/alertCards.ts';
	import NoticeRows from '#lib/features/alerts/NoticeRows.svelte';
	import { mapEntry, type MapEntryPicture } from '#lib/features/mapEntry/mapEntry.ts';
	import MapEntryCard from '#lib/features/mapEntry/MapEntryCard.svelte';
	import { lateArrivalsFact } from '#lib/features/mapEntry/mapEntryFacts.ts';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import type { RecordWaiting } from '#lib/features/record/recordWaiting.ts';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import AboutFigures from '#lib/features/record/AboutFigures.svelte';
	import { aboutMethodField } from '#lib/features/record/aboutMethodRow.ts';
	import RecordActionGroup from '#lib/features/record/RecordActionGroup.svelte';
	import CiteBlock from '#lib/features/record/CiteBlock.svelte';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import ThresholdExplorer from '#lib/features/record/ThresholdExplorer.svelte';
	import RecordEvidenceLine from '#lib/features/record/RecordEvidenceLine.svelte';
	import RecordChart from '#lib/features/record/charts/RecordChart.svelte';
	import RecordChartToggle from '#lib/features/record/charts/RecordChartToggle.svelte';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import RecordUnavailable from '#lib/features/record/RecordUnavailable.svelte';
	import { pinnedRecordUrl } from '#lib/features/record/recordScreen.ts';
	import { answered } from '#lib/features/record/recordOutcome.ts';
	import { recordOutcomeReader } from '#lib/features/record/recordOutcomeReader.ts';
	import {
		createRetainedHeight,
		createSettledAwait,
	} from '#lib/features/record/settledRecord.svelte.ts';
	import { providerHasAlerts } from '#lib/site/providerCapabilities.ts';
	import {
		alertsNotPublishedLine,
		alertsNotTrackedOnDates,
		officialAlertsLabel,
	} from '#lib/site/presenter.ts';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { chartState, hourGridEmpty } from '#lib/features/record/charts/recordCharts.ts';
	import { recordSectionLinks } from '#lib/features/record/recordLinks.ts';
	import {
		choose,
		recordMessage,
		tally,
		timingBasis,
		delayReadingNotes,
	} from '#lib/features/record/recordText.ts';
	import {
		agencyName,
		wheelchairBoardingNotDeclared,
		noAccessibilityInformation,
		dateRange,
		delayReading,
		noPublishedNotices,
		onlyTimetableForStopLines,
		citationSource,
		pageCitation,
		recordPercent,
		recordStamp,
	} from '#lib/site/presenter.ts';
	import type {
		EngineResult,
		RecordAnswer as EngineAnswer,
		RecordMeasure,
	} from '#lib/server/engine.ts';
	import type { loadStopRecord, StopSection } from '#lib/server/stopRecord.ts';
	import { carryFrameState, stopViewHref } from '#lib/site/frameState.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import StopRecordLines from './StopRecordLines.svelte';
	import StopDelivered from './StopDelivered.svelte';
	import {
		stopAccessibility,
		stopBoardingGap,
		stopCitation,
		stopComparison,
		presentStopLead,
		stopEvidenceSample,
		stopLowCoverage,
		stopSectionTitles,
	} from './stopRecordText.ts';

	let {
		stop,
		code,
		operator,
		locale,
		url,
		record,
		heading,
		lineCount,
		vehicleTypes = [],
		mapPicture = null,
		scheduleOnly = false,
	}: {
		stop: { id: string; name: string };
		code?: string | null;
		operator: string;
		locale: Locale;
		url: URL;
		record: Ready<ReturnType<typeof loadStopRecord>>;
		heading: Snippet;
		lineCount: number;
		/** The vehicle types of the lines that stop here. */
		vehicleTypes?: readonly (number | null)[];
		/** The city's basemap picture framed on this stop. */
		mapPicture?: MapEntryPicture | null;
		/** Every line here is one the agency publishes no live data for, such as a metro. */
		scheduleOnly?: boolean;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const agency = $derived(agencyName(operator, page.data.provider));
	const term = $derived(overviewCopy[locale]);
	const provider = $derived(page.data.provider);
	const hasAlertFeed = $derived(providerHasAlerts(provider));
	const officialAlertsUrl = $derived(hasAlertFeed ? undefined : provider?.alert_links[locale]);
	const stopCode = $derived(code || stop.id);
	const stopLabel = $derived(t(`Stop ${stopCode}`, `Arrêt ${stopCode}`));
	const name = $derived(stop.name === stop.id ? null : stopDisplayName(stop.name));
	const subject = $derived(name ? `${stopLabel} · ${name}` : stopLabel);
	const pinned = $derived(
		pinnedRecordUrl(stopViewHref(url, 'record'), { city: record.city, period: record.period }),
	);
	const link = (path: string) => carryFrameState(localizeHref(path, locale, record.city), pinned);
	const stamp = $derived({ kind: 'record' as const, label: recordStamp(record.period, locale) });
	const answers = $derived(
		Object.fromEntries(record.sections.map(({ section, answer }) => [section, answer])) as Record<
			StopSection,
			Awaitable<EngineResult<EngineAnswer>>
		>,
	);
	const delayReserve = $derived(
		whenAll([answers.delay, answers.accessibility], (settled) => settled),
	);
	let content = $state<HTMLDivElement>();
	const heldHeight = createRetainedHeight(() => ({
		scope: `${record.city}/${stop.id}`,
		periodKey: `${record.period.from}/${record.period.to}`,
		container: content,
		pending: [
			record.grid,
			record.network,
			record.networkDaily,
			record.delivery,
			...Object.values(answers),
		],
	}));
	const files = $derived(
		record.sections.map(({ section }) => ({
			href: recordSectionLinks(pinned, section).csv,
			label: t(...stopSectionTitles[section]),
		})),
	);
	const titleFor = (section: StopSection) => t(...stopSectionTitles[section]);
	const byLineShape = $derived({
		shape: 'rows',
		count: Math.min(lineCount, 12),
		lines: 1,
	} satisfies RecordWaiting);
	const waitingShape = $derived({ ...byLineShape, lines: 2 } satisfies RecordWaiting);
	const answerShape = { shape: 'answer', comparison: true } satisfies RecordWaiting;
	const noticeShape = { shape: 'notice', count: 1 } satisfies RecordWaiting;
	const bands = $derived(t('Early, on time and late', 'En avance, à l’heure et en retard'));
	const hourly = $derived(t('By hour and weekday', 'Par heure et jour de la semaine'));
	const sentence = $derived(
		t(
			'of recorded stop arrivals here were on time.',
			'des passages enregistrés à cet arrêt étaient à l’heure.',
		),
	);
	let bandsTable = $state(false);
	let hoursTable = $state(false);
	let dailyTable = $state(false);

	// Day 1: the city has no Record yet. The title explains it once and no Record card is drawn.
	const readings = recordOutcomeReader();
	const recorded = $derived(readings.availability() === 'recorded');
	const outcomeOf = readings.outcome;
	const answerOf = readings.answer;
	const entry = $derived(
		mapEntry(
			{ kind: 'stop', id: stop.id, code: code || null, types: vehicleTypes, live: !scheduleOnly },
			'record',
			{
				locale,
				city: record.city,
				source: pinned,
				placement: 'stop',
				hasRecord: true,
				picture: mapPicture,
			},
		),
	);
	const punctuality = createSettledAwait(() => answers.punctuality);
	/** A rate the card draws as a figure. */
	function rateOf(result: EngineResult<EngineAnswer> | undefined) {
		const answer = answerOf(result);
		return answer && answer.form === 'measure' && answer.state === 'measured' ? answer : null;
	}
	/** A series with cells to draw. */
	function seriesOf(result: EngineResult<EngineAnswer> | undefined) {
		const answer = answerOf(result);
		return answer && answer.form === 'series' && answer.cells.length ? answer : null;
	}

	/**
	 * A card drawn with a short state gives back the height it holds for its reading. An answer that
	 * streams in after the first screen keeps it: shrinking then would move the screen under the
	 * reader.
	 */
	const drawnEmpty = (
		answer: Awaitable<EngineResult<EngineAnswer>>,
		result?: EngineResult<EngineAnswer>,
	) =>
		isSettled(answer) &&
		result !== undefined &&
		outcomeOf(result).kind !== 'busy' &&
		!rateOf(result);

	function counted(answer: RecordMeasure) {
		return stopEvidenceSample(answer, 'punctuality', locale);
	}
</script>

{#snippet gap(result: EngineResult<EngineAnswer>, shape?: RecordWaiting)}
	{@const outcome = outcomeOf(result)}
	{#if outcome.kind === 'busy'}<RecordPending {locale} busy {shape} />
	{:else if outcome.kind === 'unavailable' && outcome.retry}<RecordUnavailable
			{locale}
			retry={outcome.retry}
		/>
	{:else if outcome.kind !== 'no_record_yet'}
		{@const answer = answerOf(result)}
		{@const state = answer?.state}
		{@const message = recordMessage(result, locale)}
		<p>
			<StateMark state={chartState(state)} {locale} hiddenLabel={message !== null} />
			{message ?? ''}
		</p>
	{/if}
{/snippet}

{#snippet pending(answer: Awaitable<EngineResult<EngineAnswer>>, shape?: RecordWaiting)}
	{#key answer}<RecordPending {locale} {answer} {shape} />{/key}
{/snippet}

{#snippet boardingFact()}
	{#await answers.accessibility}
		<FactRow id="accessibility" label={titleFor('accessibility')}>
			{@render pending(answers.accessibility)}
		</FactRow>
	{:then result}
		{@const boarding = answerOf(result)}
		{#if boarding && boarding.form === 'measure'}
			{@const boardingGap = stopBoardingGap(boarding)}
			<FactRow
				id="accessibility"
				label={titleFor('accessibility')}
				detail={boardingGap === 'not_published'
					? wheelchairBoardingNotDeclared(agency, locale)
					: boardingGap === 'no_information'
						? noAccessibilityInformation(agency, locale)
						: undefined}
				font="body"
			>
				{#if boardingGap}
					<StateMark state={boardingGap} {locale} />
				{:else}
					{stopAccessibility(boarding, locale)}
				{/if}
			</FactRow>
		{:else}
			<FactRow id="accessibility" label={titleFor('accessibility')}>
				{@render gap(result)}
			</FactRow>
		{/if}
	{/await}
{/snippet}

{#snippet citation()}
	<CiteBlock
		{locale}
		text={pageCitation(
			subject,
			record.period,
			pinned.href,
			locale,
			citationSource(operator, page.data.provider, locale),
		)}
	/>
{/snippet}

{#snippet figures()}
	{#each record.sections as { section, answer } (section)}
		{#await answer then result}
			{@const reading = answered(outcomeOf(result))}
			{#if reading}
				<CiteBlock
					{locale}
					text={stopCitation(
						subject,
						section,
						reading.answer,
						locale,
						recordSectionLinks(pinned, section).share,
						reading.lastGood,
					)}
				/>
			{/if}
		{/await}
	{/each}
{/snippet}

{#snippet about(answer: RecordMeasure | null)}
	{@const sample = answer ? counted(answer) : ''}
	<AboutFigures
		title={term.about}
		fields={[
			{ key: 'period', label: term.period, text: dateRange(record.period, locale) },
			{
				key: 'counted',
				label: term.counted,
				text: answer && sample ? `${sample}.` : null,
			},
			{
				key: 'observed',
				label: term.observed,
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
							answer.evidence.coverage_reason === 'insufficient_coverage'
								? null
								: answer.coverage_note?.[locale],
						]
							.filter(Boolean)
							.join(' ')
					: null,
			},
			{ key: 'means', label: term.means, text: term.definition },
			aboutMethodField(link('/metrics'), locale),
			{
				key: 'source',
				label: term.source,
				text: term.feeds(agencyName(operator, page.data.provider)),
			},
		]}
	/>
{/snippet}

{#snippet evidenceFooter(section: StopSection)}
	{#await section === 'hourly' ? record.grid : answers[section] then result}
		{@const answer = answerOf(result)}
		{#if answer && (answer.form === 'measure' || answer.form === 'series') && !stopLowCoverage(answer)}
			{@const sample = stopEvidenceSample(answer, section, locale)}
			<RecordEvidenceLine {sample} />
		{/if}
	{/await}
{/snippet}

{#snippet bandsCard(result?: EngineResult<EngineAnswer>)}
	{@const rate = rateOf(result)}
	<RecordCard interactive title={bands} {stamp} reserve="bands" reserveFor={answers.punctuality}>
		{#if result === undefined}
			{@render pending(answers.punctuality, 'bands')}
		{:else}
			{#if rate}
				<RecordChart
					title={bands}
					input={{ kind: 'bands', answer: rate }}
					{locale}
					id="stop-bands-chart"
					table={bandsTable}
				/>
				<p class="mt-3 text-small text-muted-foreground">
					{t(
						'Early is more than 1 minute ahead of the timetable. Late is more than 5 minutes behind it.',
						'En avance signifie plus d’une minute avant l’heure prévue. En retard signifie plus de 5 minutes après l’heure prévue.',
					)}
				</p>
			{:else if stopLowCoverage(answerOf(result))}
				<!-- The state and its reason, once, with no empty chart and no held height. -->
				<p data-settled-empty={drawnEmpty(answers.punctuality, result) ? '' : undefined}>
					<StateMark state="not_measured" {locale} />
					{t(
						'Too few stop arrivals were observed here to split them into early, on time and late.',
						'Trop peu de passages ont été observés ici pour les répartir entre en avance, à l’heure et en retard.',
					)}
				</p>
			{:else}<div data-settled-empty={drawnEmpty(answers.punctuality, result) ? '' : undefined}>
					{@render gap(result, 'bands')}
				</div>{/if}
		{/if}
		<!-- Drawn with the card, so nothing below moves when the readings arrive. -->
		<div class="mt-3"><ThresholdExplorer {locale} /></div>
		{#snippet evidence()}
			{@render evidenceFooter('punctuality')}
		{/snippet}
		{#snippet toggle()}
			{#if rate}
				<RecordChartToggle bind:table={bandsTable} controls="stop-bands-chart" {locale} />
			{/if}
		{/snippet}
	</RecordCard>
{/snippet}

<div
	bind:this={content}
	class="stop-cards stop-record min-w-0"
	data-slot="screen-content"
	style:min-block-size={heldHeight() === undefined ? undefined : `${heldHeight()}px`}
>
	<RecordGroup class="gap-[var(--space-card-gap)]">
		<div data-screen-intro>{@render heading()}</div>
		{#if recorded}
			{#if scheduleOnly}{@render timetableOnly()}{:else}{@render recordCards()}{/if}
		{/if}
	</RecordGroup>
	{#if recorded}
		{#if scheduleOnly}
			<!-- No figure can be measured here: the notices and the sources are what is left. -->
			<RecordGroup class="gap-[var(--space-card-gap)]">{@render alertsCard()}</RecordGroup>
			<RecordGroup class="gap-[var(--space-card-gap)]">
				<div id="stop-rel-source">{@render about(null)}</div>
			</RecordGroup>
		{:else}
			{@render recordGroups()}
		{/if}
	{/if}
</div>

{#snippet timetableOnly()}
	<div class="stop-record-answer" data-slot="screen-answer">
		<RecordAnswer
			{locale}
			value={null}
			state="no_live_data"
			sentence={onlyTimetableForStopLines(agency, locale)}
		/>
	</div>
	<div id="accessibility-card" class="min-w-0">
		<RecordCard title={t('At this stop', 'À cet arrêt')}>
			<FactList leading={false}>{@render boardingFact()}</FactList>
		</RecordCard>
	</div>
{/snippet}

{#snippet alertsCard()}
	<div id="alerts">
		<RecordCard title={titleFor('alerts')} {stamp} interactive={!!officialAlertsUrl}>
			{#snippet evidence()}
				{@render evidenceFooter('alerts')}
			{/snippet}
			{#if !hasAlertFeed}
				<p>
					{alertsNotPublishedLine(
						agencyName(operator, provider),
						locale,
						Boolean(officialAlertsUrl),
					)}
				</p>
			{:else}
				{#await answers.alerts}
					{@render pending(answers.alerts, noticeShape)}
				{:then result}
					{@const rate = rateOf(result)}
					{#if rate}
						{@const count = rate.value.alerts}
						{@const notices = groupAlertCards(
							recordAlertCards(rate.evidence.alert_messages).filter((notice) =>
								notice.stops.includes(stop.id),
							),
						)}
						{#if count === 0}
							<p>
								{noPublishedNotices(
									agencyName(operator, provider),
									'stop',
									locale,
									!rate.evidence.days_not_measured.length &&
										!rate.evidence.days_not_tracked?.length,
								)}
							</p>
						{:else if notices.length}
							<NoticeRows
								cards={notices}
								{locale}
								timeZone={provider?.timezone}
								stopName={(id) => (id === stop.id ? (name ?? stopCode) : id)}
							/>
						{:else if count != null}
							<FactList leading={false}>
								<FactRow label={t('Distinct notices', 'Avis distincts')}
									>{tally(count, locale)}</FactRow
								>
							</FactList>
						{:else}
							<StateMark state="unknown" {locale} />
						{/if}
					{:else if outcomeOf(result).kind === 'not_tracked'}
						<p>{alertsNotTrackedOnDates(agencyName(operator, provider), locale)}</p>
					{:else}{@render gap(result, noticeShape)}{/if}
				{/await}
			{/if}
			{#snippet links()}
				{#if officialAlertsUrl}
					<a
						class="inline-flex min-h-11 items-center text-primary underline"
						href={officialAlertsUrl}>{officialAlertsLabel(locale)}</a
					>
				{/if}
			{/snippet}
		</RecordCard>
	</div>
{/snippet}

{#snippet recordCards()}
	<div id="punctuality" class="stop-record-answer" data-slot="screen-answer">
		<span id="stop-rel-pane" class="absolute" aria-hidden="true"></span>
		{#await answers.punctuality}
			{@render pending(answers.punctuality, answerShape)}
		{:then result}
			{@const reading = answered(outcomeOf(result))}
			{#if reading && reading.answer.form === 'measure'}
				{@const data = reading.answer}
				{@const lead = presentStopLead(data, reading.lastGood, sentence, locale)}
				{#snippet comparisonActions()}
					<RecordActionGroup {locale} href={pinned.href} {files} {citation} {figures} />
				{/snippet}
				{#await record.network}
					<RecordAnswer
						value={lead.value}
						sentence={lead.sentence}
						state={lead.state}
						time={lead.time}
						{locale}
						evidence={lead.evidence}
						actions={comparisonActions}
					/>
				{:then network}
					<RecordAnswer
						value={lead.value}
						sentence={lead.sentence}
						state={lead.state}
						time={lead.time}
						{locale}
						evidence={lead.evidence}
						actions={comparisonActions}
						comparison={stopComparison(data, answerOf(network), locale)}
					/>
				{/await}
			{:else}
				{@render gap(result, answerShape)}
			{/if}
		{/await}
	</div>

	<div
		class="stop-timing-cards grid items-stretch gap-[var(--space-card-gap)] [grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))]"
	>
		{#await answers.punctuality}
			{@render bandsCard()}
		{:then result}
			{@render bandsCard(result)}
		{/await}
		{#snippet delayCard(result?: EngineResult<EngineAnswer>)}
			{@const rate = rateOf(result)}
			<RecordCard title={titleFor('delay')} {stamp} reserve="facts" reserveFor={delayReserve}>
				{#snippet evidence()}
					{@render evidenceFooter('delay')}
				{/snippet}
				<div id="delay" class="grid gap-4">
					<span id="stop-rel-percentiles" class="absolute" aria-hidden="true"></span>
					{#snippet delayFacts(measure?: RecordMeasure)}
						<FactList leading={false}>
							{#if measure}
								<FactRow
									label={t(...delayReadingNotes.median.label)}
									emphasis
									detail={t(...delayReadingNotes.median.note)}
								>
									{delayReading(measure.value.median_delay, locale)}
								</FactRow>
								<FactRow
									label={t(...delayReadingNotes.latest.label)}
									emphasis
									detail={t(...delayReadingNotes.latest.note)}
								>
									{delayReading(measure.value.p90_delay, locale)}
								</FactRow>
							{/if}
							{@render boardingFact()}
						</FactList>
					{/snippet}
					{#if result === undefined}
						{@render pending(answers.delay, 'facts')}
					{:else if rate}
						{@render delayFacts(rate)}
					{:else}
						<!-- The card says why it has no delay, once, before the stop's own fact. -->
						<div data-settled-empty={drawnEmpty(answers.delay, result) ? '' : undefined}>
							{#if stopLowCoverage(answerOf(result))}<p>
									<StateMark state="not_measured" {locale} />
									{t(
										'Too few stop arrivals were observed here to calculate typical delay.',
										'Trop peu de passages ont été observés ici pour calculer le retard typique.',
									)}
								</p>{:else}{@render gap(result, 'facts')}{/if}
						</div>
						{@render delayFacts()}
					{/if}
				</div>
			</RecordCard>
		{/snippet}
		{#await answers.delay}
			{@render delayCard()}
		{:then result}
			{@render delayCard(result)}
		{/await}
	</div>

	{#if entry}
		<MapEntryCard {entry} fact={lateArrivalsFact(answerOf(punctuality()), locale)} />
	{/if}
{/snippet}

{#snippet recordGroups()}
	<RecordGroup class="gap-[var(--space-card-gap)]">
		<div id="byLine" class="min-w-0">
			<span id="stop-rel-by-route" class="absolute" aria-hidden="true"></span>
			{#snippet byLineCard(result?: EngineResult<EngineAnswer>)}
				{@const answer = answerOf(result)}
				{@const series = seriesOf(result)}
				<RecordCard
					interactive={answer !== null &&
						answer.form === 'series' &&
						answer.cells.some(
							(cell) => typeof cell.key.line === 'string' && cell.state !== 'no_frequent_periods',
						)}
					title={titleFor('byLine')}
					{stamp}
					reserve={byLineShape}
				>
					{#snippet evidence()}
						{@render evidenceFooter('byLine')}
					{/snippet}
					{#if result === undefined}
						{@render pending(answers.byLine, byLineShape)}
					{:else}
						{#if series}
							<StopRecordLines
								{series}
								{locale}
								city={record.city}
								{pinned}
								title={titleFor('byLine')}
							/>
						{:else}{@render gap(result, byLineShape)}{/if}
					{/if}
				</RecordCard>
			{/snippet}
			{#await answers.byLine}
				{@render byLineCard()}
			{:then result}
				{@render byLineCard(result)}
			{/await}
		</div>

		<div id="hourly">
			<span id="stop-rel-habits" class="absolute" aria-hidden="true"></span>
			<span id="stop-rel-weekday" class="absolute" aria-hidden="true"></span>
			<span id="stop-rel-time" class="absolute" aria-hidden="true"></span>
			{#snippet hourlyCard(result?: EngineResult<EngineAnswer>)}
				{@const answer = answerOf(result)}
				{@const grid = seriesOf(result)}
				{@const chart = grid !== null && hourGridEmpty(grid) === null}
				<!-- A grid with no hour observed that streams in keeps its room, as a busy one does. -->
				{@const reserveGrid =
					result === undefined ||
					outcomeOf(result).kind === 'busy' ||
					chart ||
					(!isSettled(record.grid) &&
						answer !== null &&
						answer.form === 'series' &&
						hourGridEmpty(answer) === 'not_measured')}
				<div data-grid-space={reserveGrid ? '' : undefined}>
					<RecordCard
						interactive={chart}
						title={hourly}
						{stamp}
						reserve={reserveGrid ? 'grid' : undefined}
						reserveFor={record.grid}
					>
						{#if result === undefined}
							{@render pending(record.grid, 'grid')}
						{:else}
							{#if grid}
								<RecordChart
									title={hourly}
									input={{ kind: 'hours', answer: grid }}
									{locale}
									id="stop-hours-chart"
									table={hoursTable}
								/>
							{:else}{@render gap(result, 'grid')}{/if}
						{/if}
						{#snippet evidence()}
							{@render evidenceFooter('hourly')}
						{/snippet}
						{#snippet toggle()}
							{#if chart}
								<RecordChartToggle bind:table={hoursTable} controls="stop-hours-chart" {locale} />
							{/if}
						{/snippet}
					</RecordCard>
				</div>
			{/snippet}
			{#await record.grid}
				{@render hourlyCard()}
			{:then result}
				{@render hourlyCard(result)}
			{/await}
		</div>

		<div id="waiting">
			<span id="stop-schedule-service" class="absolute" aria-hidden="true"></span>
			{#snippet waitingCard(result?: EngineResult<EngineAnswer>)}
				{@const series = seriesOf(result)}
				<RecordCard
					interactive={series !== null}
					title={titleFor('waiting')}
					{stamp}
					reserve={waitingShape}
				>
					{#snippet evidence()}
						{@render evidenceFooter('waiting')}
					{/snippet}
					{#if result === undefined}
						{@render pending(answers.waiting, waitingShape)}
					{:else}
						{#if series}
							<StopRecordLines
								{series}
								{locale}
								city={record.city}
								{pinned}
								title={titleFor('waiting')}
								waiting
							/>
						{:else}{@render gap(result, waitingShape)}{/if}
					{/if}
				</RecordCard>
			{/snippet}
			{#await answers.waiting}
				{@render waitingCard()}
			{:then result}
				{@render waitingCard(result)}
			{/await}
		</div>

		<div class="grid min-w-0 items-stretch gap-[var(--space-card-gap)] xl:grid-cols-2">
			<div id="daily" class="grid min-w-0">
				<span id="stop-rel-trend" class="absolute" aria-hidden="true"></span>
				{#snippet dailyCard(result?: EngineResult<EngineAnswer>)}
					{@const series = seriesOf(result)}
					<RecordCard
						interactive={series !== null}
						title={titleFor('daily')}
						{stamp}
						reserve="trend"
						reserveFor={answers.daily}
					>
						{#if result === undefined}
							{@render pending(answers.daily, 'trend')}
						{:else}
							{#if series}
								{#await record.networkDaily}
									<RecordChart
										title={titleFor('daily')}
										id="stop-daily-chart"
										table={dailyTable}
										input={{ kind: 'trend', answer: series, stop: true }}
										{locale}
									/>
								{:then network}
									{@const daily = answerOf(network)}
									<RecordChart
										title={titleFor('daily')}
										id="stop-daily-chart"
										table={dailyTable}
										input={{
											kind: 'trend',
											answer: series,
											stop: true,
											network: daily && daily.form === 'series' ? daily : undefined,
										}}
										{locale}
									/>
								{/await}
							{:else}{@render gap(result, 'trend')}{/if}
						{/if}
						{#snippet evidence()}
							{@render evidenceFooter('daily')}
						{/snippet}
						{#snippet toggle()}
							{#if series}
								<RecordChartToggle bind:table={dailyTable} controls="stop-daily-chart" {locale} />
							{/if}
						{/snippet}
					</RecordCard>
				{/snippet}
				{#await answers.daily}
					{@render dailyCard()}
				{:then result}
					{@render dailyCard(result)}
				{/await}
			</div>
			<StopDelivered {locale} {stamp} answer={record.delivery} />
		</div>

		{@render alertsCard()}
	</RecordGroup>
	<RecordGroup class="gap-[var(--space-card-gap)]">
		<div id="stop-rel-source">
			<span id="stop-rel-crowding" class="absolute" aria-hidden="true"></span>
			{#await answers.punctuality}
				{@render about(null)}
			{:then result}
				{@const answer = answerOf(result)}
				{@render about(answer && answer.form === 'measure' ? answer : null)}
			{/await}
		</div>
	</RecordGroup>
{/snippet}
