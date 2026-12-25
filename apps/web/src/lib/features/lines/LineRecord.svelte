<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import {
		pendingBlockSize,
		skeletonBlockSize,
		type RecordWaiting,
	} from '../record/recordWaiting.ts';
	import { isSettled, type Awaitable, type Ready } from '#lib/site/ready.ts';
	import { page } from '$app/state';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import { SectionsToggle } from '@yesid/ui/brand';
	import { sectionsToggleCopy } from '#lib/components/shared/sectionsToggle.copy.ts';

	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import AboutFigures from '#lib/features/record/AboutFigures.svelte';
	import { aboutMethodField } from '#lib/features/record/aboutMethodRow.ts';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import { heldWhileLoading, releaseWhenDrawn } from '#lib/features/record/heldReading.ts';
	import { pinnedRecordUrl } from '#lib/features/record/recordScreen.ts';
	import { answered } from '#lib/features/record/recordOutcome.ts';
	import { recordOutcomeReader } from '#lib/features/record/recordOutcomeReader.ts';
	import {
		preserveScrollAnchor,
		settleReading,
	} from '#lib/features/record/settledRecord.svelte.ts';
	import RecordSkeleton from '#lib/features/record/RecordSkeleton.svelte';
	import RecordUnavailable from '#lib/features/record/RecordUnavailable.svelte';

	import StateMark from '#lib/features/record/StateMark.svelte';
	import { chartState } from '#lib/features/record/charts/recordCharts.ts';
	import RecordChartToggle from '#lib/features/record/charts/RecordChartToggle.svelte';
	import {
		answerMessage,
		choose,
		lastGoodNote,
		tally,
		timingBasis,
	} from '#lib/features/record/recordText.ts';
	import {
		agencyName,
		alertsNotPublishedLine,
		officialAlertsLabel,
		recordPercent,
		dateRange,
		recordStamp,
	} from '#lib/site/presenter.ts';
	import { providerHasAlerts } from '#lib/site/providerCapabilities.ts';
	import type { loadLineRecord, LineSection } from '#lib/server/lineRecord.ts';
	import { lineSectionAnswer, type LineAnswer } from './lineSections.ts';
	import type { EngineResult, RecordAnswer, RecordMeasure } from '#lib/server/engine.ts';
	import { carryFrameState } from '#lib/site/frameState.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import LineRecordReadings from './LineRecordReadings.svelte';
	import LineRecordTop from './LineRecordTop.svelte';
	import LineScheduleCard from './LineScheduleCard.svelte';
	import LineMeasurementLimits from './LineMeasurementLimits.svelte';
	import LineRecordEvidence, { lineEvidenceSample } from './LineRecordEvidence.svelte';
	import LineStopLadder from './LineStopLadder.svelte';
	import { lineSectionTitles, lineTimetableOnly, lineViewHref } from './lineRecordText.ts';

	let {
		heading,
		name,

		scheduleOnly,
		locale,
		url,
		record: requested,
		headsigns,
		stopNames,
		stopCodes,
		operator,
	}: {
		heading: Snippet;
		name: string;

		scheduleOnly?: boolean;
		locale: Locale;
		url: URL;
		record: Ready<ReturnType<typeof loadLineRecord>>;
		headsigns: Record<number, string>;
		stopNames: Record<string, string>;
		stopCodes: Record<string, string>;
		operator: string;
	} = $props();

	// Keep an already settled period on screen while its replacement is being read.
	// A different line or direction must never inherit the old readings.
	let settled = $state.raw<{ source: typeof requested; record: typeof requested }>();
	const sameLine = $derived(
		settled &&
			settled.record.city === requested.city &&
			settled.record.line === requested.line &&
			settled.record.direction === requested.direction,
	);
	const replacing = $derived(
		sameLine &&
			settled &&
			(settled.record.period.from !== requested.period.from ||
				settled.record.period.to !== requested.period.to),
	);
	const record = $derived(
		settled && (replacing || settled.source === requested) ? settled.record : requested,
	);
	let screen = $state<HTMLDivElement>();
	async function settleRecord(next: typeof requested): Promise<typeof requested> {
		const [sections, directionalFrequency, network, networkDaily] = await Promise.all([
			Promise.all(
				next.sections.map(async ({ section, answer }) => ({
					section,
					answer: (await settleReading(answer)).value,
				})),
			),
			next.directionalFrequency
				? settleReading(next.directionalFrequency).then(({ value }) => value)
				: null,
			next.network ? settleReading(next.network).then(({ value }) => value) : null,
			next.networkDaily ? settleReading(next.networkDaily).then(({ value }) => value) : null,
		]);
		return {
			...next,
			sections,
			directionalFrequency,
			network,
			networkDaily,
		};
	}
	$effect(() => {
		const next = requested;
		let active = true;
		void settleRecord(next).then((resolved) => {
			if (!active) return;
			if (replacing) void preserveScrollAnchor(screen);
			settled = { source: next, record: resolved };
		});
		return () => {
			active = false;
		};
	});
	// Day 1: the city has no Record yet. The title explains it once and no Record card is drawn.
	const readings = recordOutcomeReader();
	const recorded = $derived(readings.availability() === 'recorded');
	const outcomeOf = readings.outcome;
	const answerOf = readings.answer;
	const timetableOnlyOf = (result: EngineResult<RecordAnswer>) => {
		const answer = answerOf(result);
		return !!answer && answer.form === 'measure' && lineTimetableOnly(answer);
	};
	// A reading drawn on the server decides at once, on the server and on hydration alike.
	let timetableOnly = $state(
		untrack(() => {
			const first = record.sections.find(({ section }) => section === 'punctuality')?.answer;
			return !scheduleOnly && !!first && isSettled(first) && timetableOnlyOf(first);
		}),
	);
	$effect(() => {
		if (scheduleOnly) return;
		const pending = punctualityAnswer;
		if (isSettled(pending)) {
			timetableOnly = timetableOnlyOf(pending);
			return;
		}
		let active = true;
		void pending.then((result) => {
			if (active) timetableOnly = timetableOnlyOf(result);
		});
		return () => {
			active = false;
		};
	});
	const wide = new MediaQuery('(min-width: 40rem)', true);
	const stopRows = $derived(Object.keys(stopNames).length);
	const shapes = $derived({
		stops: { shape: 'ladder', count: stopRows },
		delivery: 'line',
		// A departure ranks only on several observed service dates, so one day can never rank one:
		// its card waits as the one-line message it will show.
		late:
			record.period.from === record.period.to
				? 'line'
				: { shape: 'rows', count: 8, lines: 2, lead: 'none' },
		waiting: { shape: 'facts', count: 4 },
		offered: { shape: 'table', rows: 7 },
		crowding: { shape: 'table', rows: 6 },
		alerts: { shape: 'notice', count: 2 },
	} satisfies Partial<Record<LineSection, RecordWaiting>>);

	const display = transitDisplay();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const title = (section: LineSection) => t(...lineSectionTitles[section]);
	const term = $derived(overviewCopy[locale]);
	const pinned = $derived(
		pinnedRecordUrl(lineViewHref(url, 'record', record.direction), {
			city: record.city,
			period: record.period,
		}),
	);
	const link = (path: string) => carryFrameState(localizeHref(path, locale, record.city), pinned);
	const corridorMap = $derived.by(() => {
		const target = new URL(link('/map'), pinned);
		target.searchParams.set('mapLayer', 'corridors');
		target.searchParams.set('recordLine', record.line);
		if (record.direction != null) target.searchParams.set('recordDirection', record.direction);
		// This page ignores the vehicle type, but the map applies it: any type other than the
		// line's own would leave the map empty.
		if (target.searchParams.get('route_type') !== String(display.directory.type(record.line)))
			target.searchParams.delete('route_type');
		return target.pathname + target.search;
	});
	const stamp = $derived({ kind: 'record' as const, label: recordStamp(record.period, locale) });
	const answerFor = <S extends LineSection>(section: S) =>
		lineSectionAnswer(record.sections, section)!;
	const stopsAnswer = $derived(answerFor('stops'));

	const punctualityAnswer = $derived(answerFor('punctuality'));
	const failures = ['stops', 'delivery', 'late', 'waiting', 'offered', 'crowding'] as const;
	let chosen = $state<Partial<Record<(typeof failures)[number], boolean>>>({});
	const opened = (section: (typeof failures)[number]) =>
		chosen[section] ?? (section === 'delivery' || wide.current);
	const anyOpen = $derived(failures.some((section) => section !== 'delivery' && opened(section)));
	let stopsTable = $state(false);

	const sectionAnswer = (section: LineSection) => lineSectionAnswer(record.sections, section);
	/** The room a disclosure keeps while its reading loads (see heldReading.ts). */
	function disclosureBlockSize(section: (typeof failures)[number]) {
		const body = pendingBlockSize(shapes[section])?.wide;
		const chart = skeletonBlockSize('trend');
		return section === 'offered' && body && chart ? `calc(${chart} + 1rem + ${body})` : body;
	}

	function toggleAll() {
		const open = !anyOpen;
		for (const section of failures) chosen[section] = open;
	}
</script>

{#snippet pending(
	answer: Awaitable<EngineResult<RecordAnswer>> | undefined,
	section: keyof typeof shapes,
	busy = false,
)}
	{#key answer}
		{#if section === 'offered'}
			<div class="mb-4"><RecordSkeleton shape="trend" /></div>
		{/if}
		<RecordPending {locale} {answer} {busy} shape={shapes[section]} />
	{/key}
{/snippet}

{#snippet gap(result: EngineResult<RecordAnswer>, section: keyof typeof shapes)}
	{@const outcome = outcomeOf(result)}
	{@const arrived = answered(outcome)}
	{#if outcome.kind === 'busy'}
		{@render pending(undefined, section, true)}
	{:else if outcome.kind === 'unavailable'}
		<RecordUnavailable {locale} retry={outcome.retry} />
	{:else if arrived}
		<p>
			<StateMark state={chartState(arrived.answer.state)} {locale} hiddenLabel />
			{answerMessage(arrived.answer, locale)}
		</p>
	{/if}
{/snippet}

{#snippet reading(section: keyof typeof shapes)}
	{@const answer = answerFor(section)}
	{#await answer}
		{@render pending(answer, section)}
	{:then result}
		{@const arrived = answered(outcomeOf(result))}
		{@const explainsUntracked =
			arrived?.kind === 'not_tracked' &&
			arrived.answer.form === 'measure' &&
			(section === 'alerts' || section === 'crowding')}
		{#if arrived && (explainsUntracked || !answerMessage(arrived.answer, locale))}
			{#if section === 'stops' && arrived.answer.form === 'series'}
				<LineStopLadder
					series={arrived.answer}
					title={title(section)}
					{locale}
					{headsigns}
					{stopNames}
					{stopCodes}
					{pinned}
					city={record.city}
					table={stopsTable}
				/>
			{:else}
				<LineRecordReadings
					answer={arrived.answer}
					{section}
					{locale}
					title={title(section)}
					{headsigns}
					url={pinned}
					line={record.line}
					city={record.city}
					{stopNames}
					{operator}
				/>
			{/if}
			{#if arrived.lastGood}<p class="mt-3 text-small text-muted-foreground">
					{lastGoodNote[locale]}
				</p>{/if}
		{:else}{@render gap(result, section)}{/if}
	{/await}
{/snippet}

{#snippet sectionEvidence(section: LineSection)}
	{@const answer = answerFor(section)}
	{#await answer then result}
		{@const arrived = answerOf(result)}
		{#if arrived}<LineRecordEvidence evidence={arrived.evidence} {locale} />{/if}
	{/await}
{/snippet}

{#snippet failureGroup()}
	<section aria-labelledby="line-failures-heading" class="grid min-w-0 gap-(--space-card-gap)">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<h2 id="line-failures-heading" class="text-heading font-bold">
				{t('Where and when it fails', 'Où et quand le service fait défaut')}
			</h2>
			<SectionsToggle
				copy={sectionsToggleCopy[locale]}
				collapsed={!anyOpen}
				onToggle={toggleAll}
				class="inline-flex! [&_.sections-toggle]:[font-family:var(--font-body)]!"
			/>
		</div>
		{#each failures as section (section)}
			<div
				id={section}
				class="min-w-0"
				class:initially-closed={section !== 'delivery' && chosen[section] === undefined}
			>
				<RecordCard
					title={title(section)}
					{stamp}
					interactive
					expandable
					bind:open={() => opened(section), (open) => (chosen[section] = open ?? false)}
				>
					<div
						data-slot="line-disclosure-body"
						class="held-reading"
						data-held={heldWhileLoading(sectionAnswer(section))}
						style:--held-size={disclosureBlockSize(section)}
						{@attach releaseWhenDrawn(sectionAnswer(section))}
					>
						{@render reading(section)}
					</div>
					{#snippet evidence()}
						{@render sectionEvidence(section)}
					{/snippet}
					{#snippet toggle()}
						{#if section === 'stops'}
							{#await stopsAnswer then result}
								{@const ladder = answerOf(result)}
								{#if ladder && ladder.form === 'series' && ladder.cells.length}
									<RecordChartToggle bind:table={stopsTable} controls="line-stop-ladder" {locale} />
								{/if}
							{/await}
						{/if}
					{/snippet}
				</RecordCard>
			</div>
		{/each}
	</section>
{/snippet}

{#snippet about(answer: RecordMeasure | null, waiting = false)}
	<AboutFigures
		title={term.about}
		fields={[
			{ key: 'period', label: term.period, text: dateRange(record.period, locale) },
			{
				key: 'counted',
				label: term.counted,
				waitingLines: waiting ? 2 : undefined,
				// This screen's own count; how counting weighs lines lives on How we measure.
				text: answer
					? `${name}${locale === 'fr' ? '\u00a0: ' : ': '}${lineEvidenceSample(answer.evidence, locale)}.`
					: null,
			},
			{
				key: 'observed',
				label: term.observed,
				waitingLines: waiting ? 5 : undefined,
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
			aboutMethodField(link('/metrics'), locale),
			{
				key: 'source',
				label: term.source,
				text: term.feeds(agencyName(operator, page.data.provider)),
			},
		]}
	/>
	<a class="inline-flex min-h-11 w-fit items-center text-primary underline" href={corridorMap}
		>{t('See schedule delay on the map', 'Voir le retard à l’horaire sur la carte')}</a
	>
{/snippet}

<div
	data-slot="screen-content"
	class="line-record-content min-w-0"
	bind:this={screen}
	aria-busy={replacing || undefined}
>
	<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
		<!-- Inside the group: before it, the status would cost the group its first-child top
		     spacing and move the whole screen down by a card gap while the new period loads. As an
		     absolutely positioned grid child it takes no track and no gap. -->
		{#if replacing}
			<div class="sr-only"><RecordPending {locale} /></div>
		{/if}
		<!-- One head for every detail page in both views: the title on its own row, as on Line Live,
		     Stop and Vehicle; the figure row carries the stamp and the actions. -->
		<div data-screen-intro class="min-[1280px]:-mb-4">{@render heading()}</div>
		{#if recorded}{@render recordTop()}{/if}
	</RecordGroup>
	{#if recorded}{@render recordGroups()}{/if}
</div>

{#snippet recordTop()}
	<LineRecordTop
		{name}
		{scheduleOnly}
		{timetableOnly}
		{locale}
		{record}
		{pinned}
		{headsigns}
		{operator}
	/>
	{#if scheduleOnly}
		<LineScheduleCard {record} {locale} {url} {headsigns} />
	{:else if !timetableOnly}
		{@render failureGroup()}
	{/if}
{/snippet}

{#snippet recordGroups()}
	{#if scheduleOnly}
		<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)"
			><LineMeasurementLimits {locale} methodHref={link('/metrics')} /></RecordGroup
		>
	{:else}
		<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
			<LineScheduleCard {record} {locale} {url} {headsigns} />
			{#if !timetableOnly}
				<!-- The reserve holds the notices while they load; a one-sentence answer keeps no empty space. -->
				{#snippet alertsCard(result?: EngineResult<LineAnswer<'alerts'>>)}
					{@const alerts = answerOf(result)}
					{@const notices =
						!!alerts && alerts.form === 'measure' && !!alerts.evidence.alert_messages?.length}
					<RecordCard
						interactive
						title={title('alerts')}
						{stamp}
						reserve={providerHasAlerts(page.data.provider) &&
						(!result || outcomeOf(result).kind === 'busy' || notices)
							? shapes.alerts
							: undefined}
					>
						{#if !providerHasAlerts(page.data.provider)}
							{@const official = page.data.provider?.alert_links[locale]}
							<p>
								{alertsNotPublishedLine(
									agencyName(operator, page.data.provider),
									locale,
									Boolean(official),
								)}
							</p>
							{#if official}<a
									class="inline-flex min-h-11 items-center text-primary underline"
									href={official}>{officialAlertsLabel(locale)}</a
								>{/if}
						{:else}{@render reading('alerts')}{/if}
						{#snippet evidence()}{#if providerHasAlerts(page.data.provider)}{@render sectionEvidence(
									'alerts',
								)}{/if}{/snippet}
					</RecordCard>
				{/snippet}
				<div id="alerts">
					{#if providerHasAlerts(page.data.provider)}
						{#await answerFor('alerts')}{@render alertsCard()}{:then result}{@render alertsCard(
								result,
							)}{/await}
					{:else}{@render alertsCard()}{/if}
				</div>
			{/if}
		</RecordGroup>
		{#if !timetableOnly}
			<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
				{#await punctualityAnswer}
					{@render about(null, true)}
				{:then result}
					{@const arrived = answerOf(result)}
					{@render about(
						arrived && arrived.form === 'measure' ? arrived : null,
						outcomeOf(result).kind === 'busy',
					)}
				{/await}
			</RecordGroup>
		{/if}
	{/if}
{/snippet}

<style>
	/* A disclosure keeps its room only while its reading loads (heldReading.ts). */
	.held-reading[data-held]:not([data-released]) {
		min-block-size: var(--held-size);
	}
	.line-record-content {
		overflow-anchor: none;
	}
	@media (width < 40rem) {
		/* The first HTML frame follows the phone's closed state before matchMedia is available. */
		.initially-closed :global([data-slot='record-disclosure-content']),
		.initially-closed :global([data-slot='record-card'] > footer) {
			display: none;
		}
	}
	[aria-busy='true'] > :global(.record-group) {
		opacity: 0.65;
	}
</style>
