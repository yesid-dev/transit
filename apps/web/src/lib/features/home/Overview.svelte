<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import { ChartFrame } from '@yesid/ui/chart';
	import { whenAll, type Awaitable } from '#lib/site/ready.ts';
	import { DashboardGrid } from '@yesid/ui/layout';
	import type { Locale } from '#lib/i18n/index.ts';
	import { page } from '$app/state';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import { recordStart } from '#lib/site/frameState.ts';
	import { pinnedRecordUrl } from '../record/recordScreen.ts';
	import {
		agencyName,
		citationSource,
		countedUnit,
		longDate,
		methodEvidence,
		pageCitation,
		recordDenominator,
		recordPercent,
		tripsRunShareLabel,
		recordRatio,
		recordStamp,
		unconfirmedTripsRange,
	} from '#lib/site/presenter.ts';
	import type {
		EngineResult,
		MeasureAnswer,
		RankingAnswer,
		RecordAnswer as EngineRecord,
	} from '#lib/server/engine.ts';
	import type { DateWindow } from '#lib/record/window.ts';
	import type { Manifest } from '#lib/schemas/index.ts';
	import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
	import AboutFigures from '../record/AboutFigures.svelte';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordScreen from '../record/RecordScreen.svelte';
	import RecordGroup from '../record/RecordGroup.svelte';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordSkeleton from '../record/RecordSkeleton.svelte';
	import RecordChart from '../record/charts/RecordChart.svelte';
	import RecordChartToggle from '../record/charts/RecordChartToggle.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import StateMark from '../record/StateMark.svelte';
	import { recordSectionLinks } from '../record/recordLinks.ts';
	import { unsettledTrips } from '../record/tripOutcomes.ts';
	import { answered, recordOutcome } from '../record/recordOutcome.ts';
	import {
		countedRecordDays,
		lastGoodNote,
		recordConnection,
		timingBasis,
		coverageText,
		lowCoverageText,
	} from '../record/recordText.ts';
	import { periodDays } from './periodComparison.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import AboutFiguresWaiting from './AboutFiguresWaiting.svelte';
	import OverviewContribute from './OverviewContribute.svelte';
	import OverviewIntro from './OverviewIntro.svelte';
	import OverviewLiveCard from './OverviewLiveCard.svelte';
	import RecordRanking from './RecordRanking.svelte';
	import {
		citationText,
		comparisonText,
		dateRange,
		overviewLead,
		overviewState,
		overviewValue,
		recordCounts,
		tally,
	} from './overviewRecord.ts';
	import { overviewCopy } from './overviewRecord.copy.ts';

	type Measure = Awaitable<EngineResult<MeasureAnswer>>;
	type Ranking = Awaitable<EngineResult<RankingAnswer>>;
	type Totals = { lines: number; stops: number } | null;

	let {
		locale,
		city,
		operator = city,
		cityOf = null,
		mode = 'record',
		provider,
		href,
		alertsAvailable = true,
		officialAlertsUrl,
		operatorOf,
		cities = [],
		cityGroups,
		record,
		routeType,
		routeTypesById,
		modeNotice,
	}: {
		locale: Locale;
		city: string;
		/** The city after a noun in French as its labels declare it ("du Grand Montréal"), when the catalog has it. */
		cityOf?: string | null;
		operator?: string;
		mode?: 'live' | 'record';
		provider: string;
		href: string;
		alertsAvailable?: boolean;
		officialAlertsUrl?: string;
		operatorOf?: string | null;
		/** Every city Transit covers today, named in the introduction. */
		cities?: readonly string[];
		/** The same cities under their provinces, as the header's city picker groups them. */
		cityGroups?: ComponentProps<typeof OverviewIntro>['cityGroups'];
		/** The rail's Mode, which the Live now card counts by. */
		routeType?: number;
		routeTypesById?: ReadonlyMap<string, number | null | undefined>;
		/** The agency publishes no real-time data for the chosen vehicle type. */
		modeNotice?: { short: string; long: string };
		record: {
			period: DateWindow;
			previous: DateWindow;
			punctuality: Measure;
			baseline: Measure;
			delivery: Measure;
			lines: Ranking;
			stops: Ranking;
			directory?: Awaitable<ScheduleEdition['stops']>;
			totals?: Totals | Promise<Totals>;
			trend?: Awaitable<EngineResult<EngineRecord>>;
			manifest?: Manifest | null;
		};
	} = $props();
	const t = $derived(overviewCopy[locale]);
	const cityStart = $derived(recordStart(page.data.provider));
	const startDate = $derived(
		locale === 'fr'
			? longDate(cityStart, locale)
			: dateRange({ from: cityStart, to: cityStart }, locale),
	);
	let trendTable = $state(false);
	const stamp = $derived({ kind: 'record' as const, label: recordStamp(record.period, locale) });
	const days = $derived(
		countedUnit(periodDays(record.period.from, record.period.to), 'day', locale),
	);
	const rankings = $derived(whenAll([record.lines, record.stops], (pair) => pair));
	// Copy link and Cite hand out the address pinned to the dates shown, as every other screen.
	const pinned = $derived(
		pinnedRecordUrl(href, { city: provider, period: record.period, clearHash: true }).href,
	);

	function link(path: string, live = false) {
		return frameLink(path, {
			locale,
			city: provider,
			source: new URL(pinned),
			...(live ? { mode: 'live' as const } : {}),
		});
	}

	function file(section: string, label: string) {
		const base = new URL(href);
		const target = new URL(
			frameLink(base.pathname + base.search, {
				locale,
				city: provider,
				params: { recordFrom: record.period.from, recordTo: record.period.to },
			}),
			base,
		);
		return { href: recordSectionLinks(target, section).csv, label };
	}

	const files = $derived([
		file('punctuality', t.onTime),
		file('previous', t.previousFile),
		file('delivery', tripsRunShareLabel(locale)),
		file('trend', t.trend),
		file('lines', t.downloadRankings),
		file('stops', t.downloadStops),
	]);
	let liveCaptureAge = $state<number | null>(null);
	// The home route decides Day 1 itself (OverviewLiveOnly), so these readings are decided as read.
	const answerOf = <A,>(result: EngineResult<A>) => answered(recordOutcome(result))?.answer ?? null;
	const overviewReadings = $derived(
		whenAll(
			[record.punctuality, record.baseline, record.delivery],
			([current, previous, delivery]) => ({ kind: current.kind, current, previous, delivery }),
		),
	);
</script>

{#snippet citeMeasure(promise: Measure, period: DateWindow)}
	{#await promise then result}
		{@const cited = answerOf(result)}
		{#if cited?.state === 'measured'}
			<CiteBlock {locale} text={citationText(cited, period, locale)} />
		{/if}
	{/await}
{/snippet}

{#snippet citation()}
	<CiteBlock
		{locale}
		text={pageCitation(
			city || (locale === 'fr' ? 'Aperçu' : 'Overview'),
			record.period,
			pinned,
			locale,
			citationSource(operator, page.data.provider, locale),
		)}
	/>
{/snippet}

{#snippet figures()}
	{@render citeMeasure(record.punctuality, record.period)}
	{@render citeMeasure(record.baseline, record.previous)}
	{@render citeMeasure(record.delivery, record.period)}
{/snippet}

{#snippet actions()}
	<!-- The Record card prints in either view; the page's frame may be Live. -->
	<RecordActionGroup
		{locale}
		href={pinned}
		{files}
		{citation}
		{figures}
		print={() => window.print()}
	/>
{/snippet}

{#snippet lead(current: EngineResult<MeasureAnswer>)}
	{@const lead = overviewLead(current, t.answer, locale)}
	{@const gap = overviewState(current, locale)}
	<RecordAnswer
		{locale}
		value={lead.value}
		sentence={lead.sentence}
		state={lead.state}
		evidence={lead.evidence}
		{actions}
	>
		{#snippet meta()}{#if gap.detail}<p>{gap.detail}</p>{/if}{/snippet}
	</RecordAnswer>
{/snippet}

{#snippet gap(result: EngineResult<MeasureAnswer>)}
	{#if recordOutcome(result).kind === 'busy'}<RecordPending {locale} busy />
	{:else}
		{@const state = overviewState(result, locale)}
		{#if state.state}<StateMark state={state.state} {locale} />
		{:else}<p>{t.unavailable}</p>{/if}
		{#if state.detail}<p class="text-muted-foreground">{state.detail}</p>{/if}
	{/if}
{/snippet}

{#snippet evidenceFooter()}
	{#await record.punctuality then current}
		{#await record.delivery then delivery}
			{@const timing = answerOf(current)}
			{@const run = answerOf(delivery)}
			{@const events = timing?.state === 'measured' ? timing.evidence.counts.classified : null}
			{@const trips = run?.state === 'measured' ? run.evidence.counts.ran : null}
			{@const counted = recordCounts(
				events,
				trips,
				overviewLead(current, t.answer, locale).countedDays,
				locale,
			)}
			{#if counted}
				<RecordEvidenceLine
					{locale}
					sample={counted}
					versions={timing?.state === 'measured'
						? methodEvidence(timing.evidence, locale, true)
						: ''}
				/>
			{/if}
		{/await}
	{/await}
{/snippet}

{#snippet recordCard()}
	{@const previousLabel =
		record.period.from === record.period.to ? t.previousWeekday : t.previous(days)}
	<RecordCard interactive title={t.record} {stamp} stampRule showsPageStamp>
		<div class="overview-record-readings">
			{#await overviewReadings}
				<RecordPending shape="reading" {locale} answer={overviewReadings} />
				{@render actions()}
				<RecordSkeleton shape="facts" />
			{:then { current, previous, delivery }}
				{@const currentOutcome = recordOutcome(current)}
				{@const timing = answerOf(current)}
				{@const delivered = answered(recordOutcome(delivery))}
				{#if currentOutcome.kind === 'busy'}
					<RecordPending {locale} busy shape="reading" />
					{@render actions()}
				{:else}
					{@render lead(current)}
				{/if}
				<FactList class="mt-4">
					{#if timing && overviewValue(current, 'on_time') != null}
						{@const { on_time, classified } = timing.evidence.counts}
						{#if on_time != null && classified != null}
							<FactRow
								label={t.onTime}
								detail={recordDenominator(countedUnit(classified, 'event', locale), locale)}
							>
								<strong>{tally(on_time, locale)}</strong>
							</FactRow>
						{/if}
					{:else if currentOutcome.kind === 'unavailable'}
						<FactRow label={t.onTime}>{t.unavailable}</FactRow>
					{/if}
					{@const share = overviewValue(previous, 'on_time')}
					{@const range = dateRange(record.previous, locale)}
					<FactRow
						label={previousLabel}
						detail={share == null ? range : `${recordPercent(share, locale)}, ${range}`}
						font="body"
					>
						{@const beforeStart =
							record.previous.to < cityStart ||
							(record.previous.from < cityStart && recordOutcome(previous).kind === 'not_measured')}
						{#if share == null && beforeStart}
							<!-- Dates before the city's first day have nothing to compare with. A window that
							     only reaches back past it keeps its own state unless it is not measured. -->
							<StateMark state="not_measured" {locale} />
							<p class="text-muted-foreground">{t.recordStart(startDate)}</p>
						{:else if share == null}
							{@render gap(previous)}
						{:else}
							<strong>{comparisonText(current, previous, locale) ?? t.comparisonUnavailable}</strong
							>
						{/if}
						{#if answered(recordOutcome(previous))?.lastGood}<p>
								{lastGoodNote[locale]}
							</p>{/if}
					</FactRow>
					{@const deliveryShare = overviewValue(delivery, 'trips_run')}
					{#if delivered && deliveryShare != null}
						{@const { ran, eligible } = delivered.answer.evidence.counts}
						{@const unconfirmed = unsettledTrips(delivered.answer.evidence)}
						{@const bounds =
							ran != null && eligible != null && unconfirmed != null
								? unconfirmedTripsRange(ran, eligible, unconfirmed, locale)
								: null}
						{#snippet deliveryNote()}
							{#if bounds}<p>{bounds}</p>{/if}
							{#if delivered.answer.evidence.low_coverage}
								<p>{coverageText(delivered.answer.evidence, locale)}</p>
							{/if}
							{#if delivered.lastGood}<p>{lastGoodNote[locale]}</p>{/if}
						{/snippet}
						<FactRow
							label={tripsRunShareLabel(locale)}
							detail={ran != null && eligible != null
								? recordRatio(ran, countedUnit(eligible, 'trip', locale), locale)
								: undefined}
							note={bounds || delivered.answer.evidence.low_coverage || delivered.lastGood
								? deliveryNote
								: undefined}
						>
							<strong>{recordPercent(deliveryShare, locale)}</strong>
						</FactRow>
					{:else}
						<FactRow label={tripsRunShareLabel(locale)}>{@render gap(delivery)}</FactRow>
					{/if}
				</FactList>
			{/await}
		</div>
		{#if record.trend}
			<div class="overview-trend mt-4">
				<h3 class="font-semibold">{t.trend}</h3>
				{#snippet skeleton()}
					{#snippet emptyPlot()}{/snippet}
					<ChartFrame
						loading
						label={t.trend}
						xDomain={[0, 1]}
						yDomain={[0, 1]}
						children={emptyPlot}
					/>
				{/snippet}
				{#await record.trend}
					{#key record.trend}<RecordPending {skeleton} {locale} answer={record.trend} />{/key}
				{:then trend}
					{@const trendOutcome = recordOutcome(trend)}
					{@const series = answerOf(trend)}
					{#if trendOutcome.kind === 'busy'}<RecordPending {locale} busy {skeleton} />
					{:else if !series}<p>{t.unavailable}</p>
					{:else if series.form === 'series' && series.cells.length}
						<RecordChart
							title={t.trend}
							id="overview-record-trend"
							table={trendTable}
							input={{ kind: 'trend', answer: series }}
							{locale}
						/>
					{:else}
						{@const state = series.form === 'series' ? series.state : undefined}
						<StateMark
							state={state != null && state !== 'measured' ? state : 'not_measured'}
							{locale}
						/>
					{/if}
				{/await}
			</div>
		{/if}
		{#snippet links()}
			<a class="inline-flex min-h-11 items-center text-primary underline" href={link('/network')}
				>{t.fullRecord}</a
			>
		{/snippet}
		{#snippet evidence()}
			{@render evidenceFooter()}
		{/snippet}
		{#snippet toggle()}
			{#if record.trend}
				{#await record.trend then trend}
					{@const series = answerOf(trend)}
					{#if series && series.form === 'series' && series.cells.length}
						<RecordChartToggle bind:table={trendTable} controls="overview-record-trend" {locale} />
					{/if}
				{/await}
			{/if}
		{/snippet}
	</RecordCard>
{/snippet}

{#snippet liveCard()}
	{#key `${record.manifest?.provider}:${routeType ?? ''}`}
		<OverviewLiveCard
			{routeType}
			{routeTypesById}
			{modeNotice}
			{locale}
			manifest={record.manifest ?? null}
			{alertsAvailable}
			{operator}
			{officialAlertsUrl}
			{operatorOf}
			{link}
			onCaptureAge={(age) => (liveCaptureAge = age)}
		/>
	{/key}
{/snippet}

{#snippet evidence(current: MeasureAnswer | null, delivery: MeasureAnswer | null, waiting = false)}
	{@const counts = current?.evidence.counts}
	{@const events = counts?.classified}
	{@const trips = delivery?.evidence.counts.ran}
	{@const observed = current?.evidence.share_observed}
	{@const scheduled = counts?.scheduled ?? counts?.punctuality_scheduled}
	{@const basis = timingBasis(counts, locale)}
	{@const fields = [
		{ key: 'period', label: t.period, text: `${dateRange(record.period, locale)}, ${days}.` },
		{
			key: 'counted',
			label: t.counted,
			waiting,
			text: recordCounts(
				events,
				trips,
				current ? countedRecordDays(current.evidence, locale) : '',
				locale,
			),
		},
		{
			key: 'observed',
			label: t.observed,
			waiting: waiting && 7,
			text: [
				observed == null
					? null
					: t.observedShare(
							recordPercent(observed, locale),
							scheduled == null ? undefined : tally(scheduled, locale),
						),
				current?.evidence.low_coverage ? lowCoverageText(locale) + '.' : null,
				basis,
				current?.coverage_note?.[locale],
				delivery && !delivery.evidence.low_coverage && (delivery.evidence.share_eligible ?? 1) < 1
					? coverageText(delivery.evidence, locale) + '.'
					: null,
			]
				.filter(Boolean)
				.join(' '),
		},
		{ key: 'means', label: t.means, text: t.definition },
		{
			key: 'method',
			label: t.methodRow,
			text: null,
			// "Seen an error?" opens How we measure on its About Transit card, as on every screen.
			links: [
				{ href: link('/metrics'), label: t.method },
				{ href: `${link('/metrics')}#about-transit`, label: t.errorRow },
			],
		},
		{
			key: 'source',
			label: t.source,
			text: `${t.feeds(agencyName(operator, page.data.provider))} ${t.recordStart(startDate)}`,
		},
	]}
	{#if waiting}<AboutFiguresWaiting title={t.about} {fields} />
	{:else}<AboutFigures title={t.about} {fields} />{/if}
{/snippet}

<RecordScreen class="min-w-0 wrap-break-word">
	<!-- The title and the first cards share one section: no page divider stands between them. -->
	<RecordGroup>
		{#await record.totals}
			<ScreenTitle title={t.title(city, cityOf)} subtitle={operator} />
		{:then totals}
			<ScreenTitle
				title={t.title(city, cityOf)}
				subtitle={totals
					? `${operator}${locale === 'fr' ? '\u00a0' : ''}: ${countedUnit(totals.lines, 'line', locale)}, ${countedUnit(totals.stops, 'stop', locale)}`
					: undefined}
			/>
		{/await}
		<div class="screen-content" data-slot="screen-content">
			<OverviewIntro {locale} {cities} {cityGroups} />

			<DashboardGrid
				gutter={false}
				minTile="max(22rem, calc((100% - var(--space-card-gap)) / 2))"
				class="overview-cards items-start"
				data-slot="screen-answer"
			>
				{#each mode === 'live' ? [liveCard, recordCard] : [recordCard, liveCard] as card (card)}
					{@render card()}
				{/each}
			</DashboardGrid>
		</div>
	</RecordGroup>
	<RecordGroup>
		<RecordCard interactive title={t.rankings} {stamp} stampRule>
			<p class="mb-3 text-muted-foreground">{t.rankingIntro}</p>
			{#await rankings then results}
				{@const failure = results
					.map((result) => recordOutcome(result))
					.find((outcome) => outcome.kind === 'unavailable')}
				{#if failure}<p class="mb-3">{recordConnection[failure.connection][locale]}</p>{/if}
			{/await}
			<DashboardGrid gutter={false} minTile="18rem">
				<RecordRanking {locale} kind="line" ranking={record.lines} {link} />
				<RecordRanking
					{locale}
					kind="stop"
					ranking={record.stops}
					outlineStopCode
					{link}
					directory={record.directory}
				/>
			</DashboardGrid>
			{#snippet links()}
				<a class="inline-flex min-h-11 items-center text-primary underline" href={link('/rankings')}
					>{t.allRankings}</a
				>
			{/snippet}
		</RecordCard>
	</RecordGroup>
	<RecordGroup>
		{#if mode === 'live'}
			<AboutLiveFigures
				{locale}
				{operator}
				healthLink={link('/status', true)}
				captureAge={liveCaptureAge}
			/>
		{:else}
			<!-- On the page from the first frame; the two sentences that need the answer pulse. -->
			{#await overviewReadings}
				{@render evidence(null, null, true)}
			{:then { current, delivery }}
				{@render evidence(answerOf(current), answerOf(delivery))}
			{/await}
		{/if}
	</RecordGroup>
	<RecordGroup>
		<OverviewContribute
			{locale}
			errorHref={`${link('/metrics')}#about-transit`}
			downloadHref={link('/download')}
		/>
	</RecordGroup>
</RecordScreen>

<style>
	.overview-record-readings {
		display: flow-root;
	}
	@media (width >= 64rem) {
		/* Reserve the answer, actions, and facts, including wrapped coverage notes. */
		.overview-record-readings {
			min-block-size: 30rem;
		}
		@container (inline-size >= 32rem) {
			.overview-record-readings {
				min-block-size: 26rem;
			}
		}
		.overview-trend {
			/* Heading, chart area, legend gap and legend line. */
			min-block-size: calc(1lh + 14rem + 0.5rem + 1.5 * var(--text-small));
		}
		/* The waiting message uses the same line as the chart legend. */
		.overview-trend :global([data-slot='record-pending-words']) {
			min-block-size: 1lh;
			line-height: 1.5;
		}
	}
	.screen-content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-card-gap);
		min-inline-size: 0;
	}
	/* Keep the empty second track while the browser parses the first card. */
	.screen-content :global(.overview-cards) {
		grid-template-columns: repeat(auto-fill, minmax(min(var(--min-tile), 100%), 1fr));
	}
</style>
