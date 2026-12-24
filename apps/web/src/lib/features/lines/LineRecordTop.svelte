<script lang="ts">
	import { heldWhileLoading, releaseWhenDrawn } from '#lib/features/record/heldReading.ts';
	import { createSettledAwait } from '#lib/features/record/settledRecord.svelte.ts';
	import { mapEntry, type MapEntryPicture } from '#lib/features/mapEntry/mapEntry.ts';
	import MapEntryCard from '#lib/features/mapEntry/MapEntryCard.svelte';
	import { latestStop, latestStopFact } from '#lib/features/mapEntry/mapEntryFacts.ts';
	import { cityProjection } from '#lib/features/mapEntry/posterProjection.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import { Skeleton } from '@yesid/ui/skeleton';
	import type { Ready } from '#lib/site/ready.ts';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import { goto } from '$app/navigation';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { DashboardGrid } from '@yesid/ui/layout';
	import { tick } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import RecordActionGroup from '#lib/features/record/RecordActionGroup.svelte';
	import CiteBlock from '#lib/features/record/CiteBlock.svelte';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordChart from '#lib/features/record/charts/RecordChart.svelte';
	import RecordChartToggle from '#lib/features/record/charts/RecordChartToggle.svelte';
	import { chartState } from '#lib/features/record/charts/recordCharts.ts';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import { pendingBlockSize, type RecordWaiting } from '../record/recordWaiting.ts';
	import RecordUnavailable from '#lib/features/record/RecordUnavailable.svelte';
	import ThresholdExplorer from '#lib/features/record/ThresholdExplorer.svelte';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { recordSectionLinks } from '#lib/features/record/recordLinks.ts';
	import { answered } from '#lib/features/record/recordOutcome.ts';
	import { recordOutcomeReader } from '#lib/features/record/recordOutcomeReader.ts';
	import {
		choose,
		measuredShare,
		presentRecordLead,
		rateStateText,
		answerMessage,
	} from '#lib/features/record/recordText.ts';
	import type { EngineResult, RecordAnswer as Answer, RecordMeasure } from '#lib/server/engine.ts';
	import type { loadLineRecord, LineSection } from '#lib/server/lineRecord.ts';
	import { lineSectionAnswer } from './lineSections.ts';
	import { page } from '$app/state';
	import {
		agencyName,
		countedUnit,
		liveFeedNotPublishedForLine,
		pageCitation,
		citationSource,
		recordPercent,
		recordStamp,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { stopComparison } from '#lib/features/stops/stopRecordText.ts';
	import {
		lineCitation,
		lineSectionTitles,
		lineTimetableOnly,
		lineViewHref,
	} from './lineRecordText.ts';
	import LineRecordEvidence from './LineRecordEvidence.svelte';

	let {
		name,
		scheduleOnly,
		timetableOnly,
		locale,
		record,
		pinned,
		headsigns,
		stops,
		realTime,
		mapPicture,
		operator,
	}: {
		name: string;
		scheduleOnly?: boolean;
		timetableOnly: boolean;
		locale: Locale;
		record: Ready<ReturnType<typeof loadLineRecord>>;
		pinned: URL;
		headsigns: Record<number, string>;
		/** The line's stops in the current timetable. */
		stops: ScheduleEdition['stops'];
		/** The Record map has readings to show for this line, as far as the page can tell yet. */
		realTime: boolean;
		/** The city's basemap picture framed on them. */
		mapPicture: MapEntryPicture | null;
		operator: string;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const agency = $derived(agencyName(operator, page.data.provider));
	const display = transitDisplay();
	const { directionLabel } = display;
	const title = (section: LineSection) => t(...lineSectionTitles[section]);
	const bands = $derived(t('Early, on time and late', 'En avance, à l’heure et en retard'));
	const stamp = $derived({ kind: 'record' as const, label: recordStamp(record.period, locale) });
	const answerFor = <S extends LineSection>(section: S) =>
		lineSectionAnswer(record.sections, section)!;
	const punctualityAnswer = $derived(answerFor('punctuality'));
	const directionsAnswer = $derived(answerFor('directions'));
	const dailyAnswer = $derived(answerFor('daily'));
	const hourlyAnswer = $derived(answerFor('hourly'));
	const comparisonShape = { shape: 'answer', comparison: true } as const;
	const chartSlots = {
		bands: pendingBlockSize('bands'),
		trend: pendingBlockSize('trend'),
		grid: pendingBlockSize('grid'),
	};
	const directionShape = { shape: 'facts', count: 2 } as const;
	const networkAnswer = $derived(record.network);
	const networkDailyAnswer = $derived(record.networkDaily);
	const files = $derived(
		record.sections.map(({ section }) => ({
			href: recordSectionLinks(pinned, section).csv,
			label: title(section),
		})),
	);
	const options = $derived([
		{
			key: 'both' as const,
			label: t('Both directions', 'Les deux directions'),
			compactLabel: t('Both', 'Les deux'),
		},
		...(['0', '1'] as const)
			.filter((id) => headsigns[Number(id)] || record.direction === id)
			.map((key) => ({ key, label: directionLabel(key, headsigns, locale) })),
	]);
	const readings = recordOutcomeReader();
	const outcomeOf = readings.outcome;
	const answerOf = readings.answer;
	/** A series with cells to draw. */
	function seriesOf(result: EngineResult<Answer>) {
		const answer = answerOf(result);
		return answer && answer.form === 'series' && answer.cells.length ? answer : null;
	}
	const byStop = createSettledAwait(() => answerFor('stops'));
	const latest = $derived(latestStop(answerOf(byStop()), stops));
	const project = $derived(cityProjection(page.data.provider));
	const entry = $derived(
		mapEntry(
			{
				kind: 'line',
				id: record.line,
				name: display.lineName(record.line),
				type: display.directory.type(record.line),
				live: true,
				direction: record.direction,
			},
			'record',
			{
				locale,
				city: record.city,
				source: pinned,
				placement: 'line',
				realTime,
				picture: mapPicture &&
					project && {
						...mapPicture,
						drawing: {
							stops: stops.map(project),
							...(latest ? { ring: project(latest.stop) } : {}),
						},
					},
			},
		),
	);
	let dailyTable = $state(false);
	let hoursTable = $state(false);
	let directionField = $state<HTMLDivElement>();

	async function selectDirection(key: 'both' | '0' | '1') {
		const direction = key === 'both' ? null : key;
		if (direction === record.direction) return;
		const wasFocused = directionField?.contains(document.activeElement);
		const target = lineViewHref(pinned, 'record', direction);
		await goto(target.pathname + target.search, { reset: false });
		// The grid remounts when the new punctuality answer resolves.
		await punctualityAnswer;
		await tick();
		if (wasFocused && record.direction === direction && document.activeElement === document.body) {
			directionField
				?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')
				?.focus({ preventScroll: true });
		}
	}
</script>

{#snippet directionControl()}
	{#if options.length > 1}
		<div class="mb-3" bind:this={directionField}>
			<SegmentedChoice
				{options}
				value={record.direction ?? 'both'}
				label={t('Filter by direction', 'Filtrer par direction')}
				variant="fit-row"
				onSelect={(key) => void selectDirection(key)}
			/>
		</div>
	{/if}
{/snippet}

{#snippet gap(result: EngineResult<Answer>, shape?: RecordWaiting)}
	{@const outcome = outcomeOf(result)}
	{@const answer = answerOf(result)}
	{#if outcome.kind === 'busy'}
		<RecordPending {locale} busy {shape} />
	{:else if outcome.kind === 'unavailable'}
		<RecordUnavailable {locale} retry={outcome.retry} />
	{:else if answer}
		<p>
			<StateMark state={chartState(answer.state)} {locale} hiddenLabel />
			{answerMessage(answer, locale)}
		</p>
	{/if}
{/snippet}

{#snippet citation()}
	<CiteBlock
		{locale}
		text={pageCitation(
			name,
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
			{@const cited = answerOf(result)}
			{#if cited}
				<CiteBlock
					{locale}
					text={lineCitation(
						name,
						title(section),
						cited,
						locale,
						recordSectionLinks(pinned, section).share,
					)}
				/>
			{/if}
		{/await}
	{/each}
{/snippet}

{#snippet actions()}
	<RecordActionGroup
		{locale}
		href={recordSectionLinks(pinned, scheduleOnly ? 'schedule' : 'punctuality').share}
		{files}
		{citation}
		{figures}
	/>
{/snippet}

{#snippet lead(answer: RecordMeasure, lastGood: true | undefined, comparison?: string)}
	{@const { classified, observed_trips } = answer.evidence.counts}
	{@const trips = answer.evidence.trip_ids?.length ?? observed_trips}
	{@const view = presentRecordLead(
		{ kind: 'answer', answer, lastGood },
		'on_time',
		{
			sentence: t(
				'of recorded stop arrivals on this line were on time.',
				'des passages enregistrés aux arrêts de cette ligne étaient à l’heure.',
			),
			sample: [
				classified == null ? null : countedUnit(classified, 'event', locale),
				trips == null ? null : countedUnit(trips, 'trip', locale),
			],
		},
		locale,
	)}
	<RecordAnswer
		value={view.value}
		sentence={view.sentence}
		state={view.state}
		time={view.time}
		{locale}
		evidence={view.evidence}
		{actions}
		{comparison}
	/>
{/snippet}

<div id="punctuality" data-slot="screen-answer" class="min-[1280px]:-mb-4">
	{#if scheduleOnly}
		{#snippet timetableNotice()}
			<p>
				{liveFeedNotPublishedForLine(agency, locale)}
			</p>
		{/snippet}
		<RecordAnswer
			value={null}
			sentence={t('No live data for this line', 'Aucune donnée en direct pour cette ligne')}
			{locale}
			state="no_live_data"
			meta={timetableNotice}
			{actions}
		/>
	{:else}
		{#await punctualityAnswer}
			{#key punctualityAnswer}<RecordPending
					shape={comparisonShape}
					{locale}
					answer={punctualityAnswer}
				/>{/key}
		{:then result}
			{@const arrived = answered(outcomeOf(result))}
			{#if arrived && arrived.answer.form === 'measure'}
				{@const answer = arrived.answer}
				{#if lineTimetableOnly(answer)}
					{#snippet reason()}<p>
							{answer.coverage_note?.[locale] ??
								t(
									'There are no usable observations for this line on these dates. Its timetable is shown below.',
									'Il n’y a pas d’observations utilisables pour cette ligne à ces dates. Son horaire est présenté ci-dessous.',
								)}
						</p>{/snippet}
					<RecordAnswer
						value={null}
						sentence={rateStateText(answer, locale)}
						{locale}
						state={chartState(answer.state)}
						time={stamp}
						meta={reason}
						{actions}
					/>
				{:else}
					{#await networkAnswer}
						{@render lead(answer, arrived.lastGood)}
					{:then network}
						{@render lead(
							answer,
							arrived.lastGood,
							network ? stopComparison(answer, answerOf(network), locale) : undefined,
						)}
					{/await}
				{/if}
			{:else}
				{@render gap(result, comparisonShape)}
			{/if}
		{/await}
	{/if}
</div>

{#if !scheduleOnly && !timetableOnly}
	<div class="paired-line-readings">
		<DashboardGrid gutter={false} minTile="31rem" class="items-stretch">
			<RecordCard title={bands} {stamp} stampRule>
				<div
					class="reading-body"
					data-held={heldWhileLoading(punctualityAnswer)}
					{@attach releaseWhenDrawn(punctualityAnswer)}
					style:--slot-wide={chartSlots.bands?.wide}
					style:--slot-phone={chartSlots.bands?.phone}
				>
					{#await punctualityAnswer}
						{#key punctualityAnswer}<RecordPending
								shape="bands"
								{locale}
								answer={punctualityAnswer}
							/>{/key}
					{:then result}
						{@const rate = answerOf(result)}
						{#if rate && rate.form === 'measure' && rate.state === 'measured'}
							<RecordChart
								title={bands}
								input={{ kind: 'bands', answer: rate }}
								{locale}
								id="line-bands-chart"
							/>
							<p class="mt-2 text-small text-muted-foreground">
								{t(
									'Early is more than 1 minute ahead of the timetable. Late is more than 5 minutes behind it.',
									'En avance signifie plus d’une minute avant l’heure prévue. En retard signifie plus de 5 minutes après l’heure prévue.',
								)}
							</p>
						{:else}{@render gap(result, 'bands')}{/if}
					{/await}
				</div>
				<div id="directions" class="mt-3 grid gap-2">
					<h3 class="font-semibold">{title('directions')}</h3>
					{#await directionsAnswer}
						{#key directionsAnswer}<RecordPending
								shape={directionShape}
								{locale}
								answer={directionsAnswer}
							/>{/key}
					{:then result}
						{@const directions = answerOf(result)}
						{@const cells =
							directions && directions.form === 'series'
								? directions.cells.filter(
										(cell) =>
											// An unknown direction with nothing observed is no reading.
											!(
												(cell.key.direction == null ||
													!headsigns[Number(cell.key.direction)]?.trim()) &&
												!cell.evidence.counts.classified &&
												measuredShare(cell, 'on_time') === null
											),
									)
								: []}
						{#if cells.length}
							<FactList leading={false}>
								{#each cells as cell (cell.key.direction)}
									{@const share = measuredShare(cell, 'on_time')}
									{@const classified = cell.evidence.counts.classified}
									<FactRow
										label={directionLabel(cell.key.direction, headsigns, locale)}
										detail={share === null
											? undefined
											: t('on time', 'à l’heure') +
												(classified == null ? '' : ', ' + countedUnit(classified, 'event', locale))}
									>
										{#if share !== null}
											<strong>{recordPercent(share, locale)}</strong>
										{:else}
											<StateMark state={chartState(cell.state)} {locale} hiddenLabel />
											{rateStateText(cell, locale)}
										{/if}
									</FactRow>
								{/each}
							</FactList>
						{:else}
							{#await punctualityAnswer then headline}
								{#if answerOf(result) || answerOf(headline)}
									{@render gap(result, directionShape)}
								{/if}
							{/await}
						{/if}
					{/await}
				</div>
				{#snippet evidence()}
					{#await punctualityAnswer}
						<Skeleton busy class="h-5 w-48 max-w-full" />
					{:then result}
						{@const counted = answerOf(result)}
						{#if counted}<LineRecordEvidence evidence={counted.evidence} {locale} />{/if}
					{/await}
				{/snippet}
			</RecordCard>

			<div id="daily" class="grid min-w-0">
				<RecordCard
					interactive
					title={title('daily')}
					{stamp}
					reserve="trend"
					reserveFor={dailyAnswer}
					stampRule
				>
					<div
						class="reading-body"
						data-held={heldWhileLoading(dailyAnswer)}
						{@attach releaseWhenDrawn(dailyAnswer)}
						style:--slot-wide={chartSlots.trend?.wide}
						style:--slot-phone={chartSlots.trend?.phone}
					>
						{#await dailyAnswer}
							{#key dailyAnswer}<RecordPending shape="trend" {locale} answer={dailyAnswer} />{/key}
						{:then result}
							{@const answer = seriesOf(result)}
							{#if answer}
								{#snippet trend(network?: EngineResult<Answer> | null)}
									{@const daily = network ? answerOf(network) : null}
									<RecordChart
										title={title('daily')}
										id="line-daily-chart"
										table={dailyTable}
										input={{
											kind: 'trend',
											answer,
											network:
												daily &&
												daily.form === 'series' &&
												daily.evidence.start_date === answer.evidence.start_date &&
												daily.evidence.end_date === answer.evidence.end_date
													? daily
													: undefined,
										}}
										{locale}
									/>
								{/snippet}
								{#await networkDailyAnswer}{@render trend()}{:then network}{@render trend(
										network,
									)}{/await}
							{:else}{@render gap(result, 'trend')}{/if}
						{/await}
					</div>
					{#snippet evidence()}
						{#await dailyAnswer then result}
							{@const counted = answerOf(result)}
							{#if counted}
								<LineRecordEvidence evidence={counted.evidence} {locale} />
							{/if}
						{/await}
					{/snippet}
					{#snippet toggle()}
						{#await dailyAnswer}
							<Skeleton busy class="h-11 w-24" />
						{:then result}
							{#if seriesOf(result)}
								<RecordChartToggle bind:table={dailyTable} controls="line-daily-chart" {locale} />
							{/if}
						{/await}
					{/snippet}
				</RecordCard>
			</div>
		</DashboardGrid>
	</div>

	{#if entry}<MapEntryCard {entry} fact={latestStopFact(latest, locale)} />{/if}

	<!-- Own collapsed card after the top pair so Day by day stays above the desktop fold. -->
	<ThresholdExplorer {locale} card id="thresholds" />

	<div id="hourly" data-slot="line-hour-grid" class="min-w-0">
		<RecordCard
			interactive
			title={title('hourly')}
			{stamp}
			reserve="grid"
			reserveFor={hourlyAnswer}
		>
			{@render directionControl()}
			<div
				class="reading-body"
				data-held={heldWhileLoading(hourlyAnswer)}
				{@attach releaseWhenDrawn(hourlyAnswer)}
				style:--slot-wide={chartSlots.grid?.wide}
				style:--slot-phone={chartSlots.grid?.phone}
			>
				{#await hourlyAnswer}
					{#key hourlyAnswer}<RecordPending shape="grid" {locale} answer={hourlyAnswer} />{/key}
				{:then result}
					{@const grid = seriesOf(result)}
					{#if grid}
						<RecordChart
							title={title('hourly')}
							id="line-hour-chart"
							table={hoursTable}
							input={{ kind: 'hours', answer: grid }}
							{locale}
						/>
					{:else}{@render gap(result, 'grid')}{/if}
				{/await}
			</div>
			{#snippet evidence()}
				{#await hourlyAnswer then result}
					{@const counted = answerOf(result)}
					{#if counted}
						<LineRecordEvidence evidence={counted.evidence} {locale} />
					{/if}
				{/await}
			{/snippet}
			{#snippet toggle()}
				{#await hourlyAnswer}
					<Skeleton busy class="h-11 w-24" />
				{:then result}
					{#if seriesOf(result)}
						<RecordChartToggle bind:table={hoursTable} controls="line-hour-chart" {locale} />
					{/if}
				{/await}
			{/snippet}
		</RecordCard>
	</div>
{/if}

<style>
	/* A chart keeps its slot only while its reading loads (heldReading.ts). */
	.reading-body[data-held]:not([data-released]) {
		min-block-size: var(--slot-wide);
	}
	@media (width < 40rem) {
		.reading-body[data-held]:not([data-released]) {
			min-block-size: var(--slot-phone);
		}
	}
	@container (inline-size >= 32rem) {
		.paired-line-readings :global([data-slot='record-card'] > header) {
			align-items: flex-start;
			flex-wrap: nowrap;
		}
		.paired-line-readings :global([data-slot='record-card'] > header h2) {
			min-inline-size: 0;
		}
	}
</style>
