<script lang="ts">
	import { railCardStyle } from '#lib/components/shell/railCard.ts';
	import { isSettled, whenAll, type Awaitable, type Ready } from '#lib/site/ready.ts';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { getContext, untrack } from 'svelte';
	import { SvelteMap, SvelteURLSearchParams } from 'svelte/reactivity';
	import { Combobox } from '@yesid/ui/combobox';
	import {
		frameSurfaceRailContext,
		type RegisterFrameSurfaceRail,
	} from '#lib/components/shell/shellContext.ts';
	import { ChartDetails, RangeMark } from '@yesid/ui/chart';
	import { Surface } from '@yesid/ui/layout';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import type { DataTableColumn } from '@yesid/ui/table';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import { compareLineLabels } from '#lib/site/lineOrder.ts';
	import type { EngineResult, RankingsRecord } from '#lib/server/engine.ts';
	import type { loadRankingsRecord, RankingIdentities } from '#lib/server/rankingsRecord.ts';
	import { stopNameFallback } from '#lib/site/absence.ts';
	import { carryFrameState, frameHref } from '#lib/site/frameState.ts';
	import {
		agencyName,
		citationSource,
		countedUnit,
		dateRange,
		recordStamp,
		rowSentence,
		scheduledClock,
	} from '#lib/site/presenter.ts';
	import { untrackedVehiclesText } from '#lib/site/providerCapabilities.ts';
	import { usesNeutralLabels } from '#lib/providers/neutralLabels.ts';
	import { stopDisplayName } from '#lib/site/transitDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import AboutFigures from '../record/AboutFigures.svelte';
	import { aboutMethodField } from '../record/aboutMethodRow.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import AboutFiguresWaiting from '../home/AboutFiguresWaiting.svelte';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordDataTable, { type RecordTableRow } from '../record/RecordDataTable.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordGroup from '../record/RecordGroup.svelte';
	import RecordOutcome from '../record/RecordOutcome.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import { pendingBlockSize, type RecordWaiting } from '../record/recordWaiting.ts';
	import RecordScreen from '../record/RecordScreen.svelte';
	import RecordTableName from '../record/RecordTableName.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import StateMark from '../record/StateMark.svelte';
	import { departureHref } from '../record/departureIdentity.ts';
	import { recordSectionLinks } from '../record/recordLinks.ts';
	import { pinnedRecordUrl } from '../record/recordScreen.ts';
	import { createSettledAwait } from '../record/settledRecord.svelte.ts';
	import { recordOutcome } from '../record/recordOutcome.ts';
	import { recordState, recordStateFor } from '../record/recordStates.ts';
	import { recordAvailabilityReader } from '#lib/site/dayOneRecordContext.ts';
	import {
		cautiousOrder,
		cautiousRanking,
		choose,
		coverageText,
		excludedLowCoverageText,
		tally,
	} from '../record/recordText.ts';
	import {
		measures,
		rankingHref,
		rankingKinds,
		rankingLists,
		rankingMeasures,
		rankingTitle,
		reporting,
		worseIsHigher,
		type RankingKind,
		type RankingMeasure,
		type RankingSelection,
	} from './rankingSelection.ts';
	import {
		classText,
		exclusionLabel,
		exclusionText,
		lineRankingFloor,
		measureMeaning,
		rankOptionLabels,
		rankedNoun,
		rankingCitation,
		rankingCountLines,
		rankingHeadlineEnd,
		rankingLead,
		rankingRange,
		rankingReference,
		rankingValue,
		rankingVerdict,
		rankingWay,
		sampleText,
		serviceClassDefinition,
	} from './rankingText.ts';

	let {
		record,
		locale,
		url,
		operator,
	}: {
		record: Ready<Awaited<ReturnType<typeof loadRankingsRecord>>>;
		locale: Locale;
		url: URL;
		operator?: string;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const display = transitDisplay();
	const { kind, measure, serviceClass } = $derived(record.selection);
	const neutral = $derived(usesNeutralLabels(record.city));
	const title = $derived(rankingTitle(kind, measure, locale, record.city));
	const measureLabel = $derived(measures[measure][locale]);
	const by = $derived(`${t('by', 'par')} ${measureLabel.toLocaleLowerCase(locale)}`);
	const listLabel = $derived(rankingLists[kind].label[locale]);
	// The same source sentence as the other screens, with its English-only note on French pages.
	const sourceLine = $derived(
		operator ? overviewCopy[locale].feeds(agencyName(operator, page.data.provider)) : record.city,
	);
	const rowHeader = $derived(
		{
			line: t('Line', 'Ligne'),
			stop: t('Stop', 'Arrêt'),
			departure: t('Departure', 'Départ'),
			vehicle: t('Vehicle', 'Véhicule'),
		}[kind],
	);
	const stamp = $derived(
		record.period
			? { kind: 'record' as const, label: recordStamp(record.period, locale) }
			: undefined,
	);
	const kindOptions = $derived(
		rankingKinds.map((key) => ({ key, label: rankingLists[key].label[locale] })),
	);
	const byOptions = $derived(
		rankingMeasures[kind].map((key) => ({
			key,
			label: rankOptionLabels[key]?.[locale] ?? measures[key][locale],
		})),
	);
	const pinned = $derived.by(() => {
		const params = new SvelteURLSearchParams(url.searchParams);
		params.set('provider', record.city);
		return pinnedRecordUrl(new URL(rankingHref(record.selection, locale, params), url), {
			city: record.city,
			period: record.period,
		});
	});
	const links = $derived(recordSectionLinks(pinned, 'ranking'));
	const register = getContext<RegisterFrameSurfaceRail | undefined>(frameSurfaceRailContext);
	$effect(() => untrack(() => register?.(controls)));
	const rowShape = $derived<RecordWaiting>({
		shape: 'rows',
		count: 20,
		lines: 2,
		lead: kind === 'stop' ? 'code' : kind === 'vehicle' ? 'none' : 'plate',
	});
	const rowHeight = $derived(pendingBlockSize(rowShape));
	const cardTitle = $derived(neutral || measure === reporting ? title : title + ', ' + by);
	const excludedTitle = $derived(t('Excluded, with the reason', 'Exclusions et motifs'));
	const aboutTitle = $derived(t('About these figures', 'À propos de ces chiffres'));
	type Result = Awaited<NonNullable<typeof record.answer>>;
	type Reference = Awaited<typeof record.reference> | null;
	/** A ranking with the names of its entries, and the network reference once the table needs it. */
	type ShownRanking = RankingsRecord & {
		identities: RankingIdentities;
		networkReference: Reference;
	};
	const settledReference = createSettledAwait(() => record.reference, { onReject: () => null });
	// Day 1: the title explains once that there is no Record yet, and no section repeats it.
	const readAvailability = recordAvailabilityReader();
	const noRecordYet = $derived(readAvailability() === 'no_record_yet');

	/** A reference that fails reads as none, as it does in About these figures. */
	function quietly<T>(value: Awaitable<T>): Awaitable<T | null> {
		return isSettled(value) ? value : value.catch(() => null);
	}
	function shown(result: Result, reference: Reference): EngineResult<ShownRanking> {
		if (result.kind !== 'answer') return result;
		const { identities, ...rest } = result;
		return { ...rest, answer: { ...result.answer, identities, networkReference: reference } };
	}
	const ranking = $derived(
		record.answer ? whenAll([record.answer] as const, ([result]) => shown(result, null)) : null,
	);
	// Draw the table once both ranking and network reference arrive so the verdict never shifts rows.
	const table = $derived(
		record.answer
			? whenAll(
					[record.answer, record.reference ? quietly(record.reference) : null] as const,
					([answer, reference]) => shown(answer, reference),
				)
			: null,
	);
	/** The ranking a section lists: measured, or with a gap it still explains; never one not tracked. */
	function listed(result: EngineResult<ShownRanking> | null): ShownRanking | null {
		const outcome = result ? recordOutcome(result) : null;
		return outcome?.kind === 'measured' ||
			outcome?.kind === 'not_measured' ||
			outcome?.kind === 'not_published'
			? outcome.answer
			: null;
	}

	function select(selection: RankingSelection) {
		if (
			selection.kind === kind &&
			selection.measure === measure &&
			selection.serviceClass === serviceClass
		)
			return;
		void goto(rankingHref(selection, locale, url.searchParams), { reset: false });
	}
	function selectKind(next: RankingKind) {
		const nextMeasure = rankingMeasures[next].includes(measure)
			? measure
			: rankingMeasures[next][0];
		void select({ kind: next, measure: nextMeasure, serviceClass: null });
	}
	function selectMeasure(next: RankingMeasure) {
		void select({ kind, measure: next, serviceClass });
	}
	function entityHref(path: string) {
		return frameHref(new URL(localizeHref(path, locale, record.city), url), {
			mode: 'record',
			period: record.period,
		});
	}

	type Entry = RankingsRecord['rows'][number] | RankingsRecord['excluded'][number];
	type Ranked = RecordTableRow & { entry: RankingsRecord['rows'][number] };
	type Excluded = RecordTableRow & { entry: RankingsRecord['excluded'][number] };
	function name(row: Entry, identities: RankingIdentities): RecordTableRow {
		const id = row.id;
		if (kind === 'line') {
			const line = display.lineName(id);
			const direction = display.directory.subtitle(id);
			return {
				id,
				label: line.name ?? line.label,
				plate: line.number ? { code: line.number } : line.name ? undefined : { code: id },
				href: entityHref(`/lines/${encodeURIComponent(id)}`),
				detail:
					[
						direction,
						(serviceClass ?? 'all') === 'all'
							? row.classes.map((key) => classText(key, locale, row.classes)).join(', ')
							: '',
					]
						.filter(Boolean)
						.join(' · ') || undefined,
			};
		}
		if (kind === 'stop') {
			const stop = Object.hasOwn(identities.stops, id) ? identities.stops[id] : null;
			return {
				id,
				label: stop ? stopDisplayName(stop.name) : stopNameFallback(id, locale),
				leadingCode: { text: stop?.code ?? id, outline: true },
				href: entityHref(`/stop/${encodeURIComponent(id)}`),
			};
		}
		if (kind === 'vehicle') {
			const displayId = row.label ?? id;
			return {
				id,
				label: t(`Vehicle ${displayId}`, `Véhicule ${displayId}`),
				href: entityHref(`/vehicle/${encodeURIComponent(id)}`),
			};
		}
		const line = row.line ? display.lineName(row.line) : null;
		const clock = scheduledClock(row.departure, locale);
		const sign = display.directory.headsign(
			row.line,
			row.direction == null || !row.line || !Object.hasOwn(identities.headsigns, row.line)
				? null
				: identities.headsigns[row.line]?.[row.direction],
		);
		const label = [clock, sign ? display.toward(sign, locale, false) : null]
			.filter(Boolean)
			.join(' ');
		const href =
			row.line && row.departure
				? departureHref(pinned, locale, record.city, row.line, row.direction ?? null, row.departure)
				: null;
		return {
			id,
			label: label || t('Departure time unknown', 'Heure de départ inconnue'),
			plate: line
				? line.number
					? { code: line.number }
					: line.name
						? undefined
						: { code: row.line! }
				: undefined,
			detail: line?.name ?? undefined,
			href: href ?? (row.line ? entityHref(`/lines/${encodeURIComponent(row.line)}`) : undefined),
		};
	}
	function rankedCount(data: RankingsRecord) {
		const noun =
			rankedNoun(data.kind, data.class, data.available_classes, locale, data.ranked_count) ??
			(data.ranked_count === 1 ? rowHeader : listLabel).toLocaleLowerCase(locale);
		return t(
			`${tally(data.ranked_count, locale)} ${noun} with enough to judge`,
			`${tally(data.ranked_count, locale)} ${noun} avec assez de données pour conclure`,
		);
	}
	function leader(entry: RecordTableRow) {
		const number = entry.plate?.code;
		if (!number) return entry.label;
		const line = t(`line ${number}`, `ligne ${number}`);
		if (kind === 'departure') return `${entry.label}, ${line}`;
		return kind === 'line' && display.lineName(entry.id).name
			? `${line} ${entry.label}`
			: entry.label;
	}
	function exclusions(data: RankingsRecord) {
		const groups = new SvelteMap<string, { count: number; label: string }>();
		for (const row of data.excluded.filter(showExclusion)) {
			const key = `${row.reason}:${row.coverage_reason ?? ''}`;
			groups.set(key, {
				count: (groups.get(key)?.count ?? 0) + 1,
				label: exclusionLabel(row, locale),
			});
		}
		// "No live data: 4. Low coverage: 7." One short sentence for each reason.
		return [...groups.values()]
			.map(({ count, label }) => `${label}${t(': ', '\u00a0: ')}${tally(count, locale)}.`)
			.join(' ');
	}
	function showExclusion(row: RankingsRecord['excluded'][number]) {
		return kind !== 'departure' || row.reason !== 'no_live_data';
	}
	/** Excluded rows in the order riders read numbers: 1, 2, 4, 139, not 1, 139, 2. */
	function excludedRows(data: RankingsRecord, identities: RankingIdentities) {
		const compare = compareLineLabels(locale);
		const key = (row: RecordTableRow) => row.plate?.code ?? row.leadingCode?.text ?? row.label;
		return data.excluded
			.filter(showExclusion)
			.map((entry): Excluded => ({ ...name(entry, identities), entry }))
			.sort((a, b) => compare(key(a), key(b)) || compare(a.id, b.id));
	}
	function resultState(data: RankingsRecord) {
		const reasons = [...new Set(data.excluded.map(({ reason }) => reason))];
		const [only] = reasons;
		return recordStateFor(data.state ?? (reasons.length === 1 && only ? only : 'not_measured'));
	}
	function emptySentence(data: RankingsRecord) {
		const state = resultState(data);
		if (state === 'low_coverage' || state === 'no_frequent_periods') {
			const text = data.state_text?.[locale] ?? recordState(state)[locale];
			return text.endsWith('.') ? text : `${text}.`;
		}
		return t(
			'No entries can be ranked on these dates.',
			'Aucun élément ne peut être classé à ces dates.',
		);
	}

	function domain(data: RankingsRecord): [number, number] {
		if (measure !== reporting && measure !== 'median_delay' && measure !== 'excess_wait_time')
			return [0, 1];
		let low = 0,
			high = 0;
		for (const row of data.rows) {
			low = Math.min(low, row.range.lower ?? row.value, row.value);
			high = Math.max(high, row.range.upper ?? row.value, row.value);
		}
		return [low, high === low ? high + 1 : high];
	}
</script>

<!-- The rail fits a 1280x720 laptop with every choice in view: the card's own
     label names the first choice, "By" sits beside its box, and only "Compare lines" keeps a label
     line above its box, its French label being too long to share a row. -->
{#snippet choice(
	label: string,
	options: readonly { key: string; label: string }[],
	value: string,
	selectValue: (key: string) => void,
	layout: 'named' | 'inline' | 'stacked' = 'stacked',
)}
	<div
		class={layout === 'inline'
			? 'grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-2'
			: 'grid min-w-0 gap-0.5'}
	>
		{#if layout !== 'named'}<p
				aria-hidden="true"
				class="text-small leading-tight text-muted-foreground"
			>
				{label}
			</p>{/if}
		<Combobox
			searchable={false}
			{label}
			{value}
			options={options.map(({ key, label }) => ({ value: key, label }))}
			onValueChange={(key) => {
				if (key) selectValue(key);
			}}
		/>
	</div>
{/snippet}

{#snippet controls()}
	<RailCard
		label={t('Rank', 'Classer')}
		summary={kindOptions.find((option) => option.key === kind)?.label}
		persistKey="transit:rail-rank"
		style={railCardStyle}
	>
		<div class="grid w-full min-w-0 gap-2">
			{@render choice(
				t('Rank', 'Classer'),
				kindOptions,
				kind,
				(key) => selectKind(key as RankingKind),
				'named',
			)}
			{@render choice(
				t('By', 'Par'),
				byOptions,
				measure,
				(key) => selectMeasure(key as RankingMeasure),
				'inline',
			)}
			{#if kind === 'line'}
				{#await record.answer then result}
					{#if result?.kind === 'answer'}
						{@const data = result.answer}
						{@const classes = [...new Set(data.available_classes)]}
						{#if classes.length > 1}
							{@const options = ['all', ...classes].map((key) => ({
								key,
								label: classText(key, locale, classes),
							}))}
							{@render choice(
								t('Compare lines', 'Comparer les lignes'),
								options,
								serviceClass ?? data.class ?? 'all',
								(key) => select({ kind, measure, serviceClass: key }),
							)}
						{/if}
					{/if}
				{/await}
			{/if}
		</div>
	</RailCard>
{/snippet}

{#snippet noEntries()}
	<p>
		{t(
			'No entries can be ranked on these dates.',
			'Aucun élément ne peut être classé à ces dates.',
		)}
	</p>
{/snippet}

{#snippet notMeasured()}<StateMark state="not_measured" {locale} />{/snippet}

<!-- A section with nothing to list: a gap it cannot explain, or no question asked. -->
{#snippet unlisted(reading: Awaitable<EngineResult<ShownRanking>> | null, shape: RecordWaiting)}
	<RecordOutcome {reading} {locale} {shape} none={notMeasured}>
		{#snippet gap({ kind })}
			{#if kind === 'not_tracked'}{@render noEntries()}{:else}{@render notMeasured()}{/if}
		{/snippet}
	</RecordOutcome>
{/snippet}

{#snippet untrackedAnswer()}
	<RecordAnswer
		{locale}
		value={null}
		state="not_tracked"
		time={stamp}
		sentence={untrackedVehiclesText(page.data.provider, locale)}
	/>
{/snippet}

{#snippet renderAnswer(
	data: RankingsRecord,
	identities: RankingIdentities,
	lastGood: true | undefined,
)}
	{@const first = data.rows[0]}
	{@const entry = first ? name(first, identities) : null}
	{@const way = first ? rankingWay(first, measure, locale) : null}
	{@const notice = excludedLowCoverageText(data.evidence.days_excluded_low_coverage, locale)}
	{#snippet actions()}
		<RecordActionGroup {locale} href={links.share} files={[{ href: links.csv, label: listLabel }]}>
			{#snippet citation()}<CiteBlock
					{locale}
					text={rankingCitation(
						listLabel,
						measureLabel,
						operator ?? record.city,
						data,
						locale,
						links.share,
						lastGood,
						citationSource(operator ?? record.city, page.data.provider, locale),
					)}
				/>{/snippet}
		</RecordActionGroup>
	{/snippet}
	{#if first && entry}
		<RecordAnswer
			{locale}
			value={rankingValue(first.value, measure, locale)}
			sentence={rankingLead(data, first, measure, rankedCount(data), locale) +
				' ' +
				leader(entry) +
				rankingHeadlineEnd(way)}
			time={stamp}
			{actions}
			evidence={notice || lastGood ? { sample: '', notice, lastGood } : undefined}
			fullStatement
		>
			{#snippet statement()}
				<p class="ranking-reading">
					<span
						class="font-heading text-title leading-none font-extrabold text-foreground tabular-nums"
						>{rankingValue(first.value, measure, locale)}</span
					>
					<span>
						{rankingLead(data, first, measure, rankedCount(data), locale)}
						{#if entry.href}<a class="py-1 text-primary underline" href={entry.href}
								>{leader(entry)}</a
							>{:else}{leader(entry)}{/if}{rankingHeadlineEnd(way)}
					</span>
				</p>
			{/snippet}
		</RecordAnswer>
	{:else}
		<RecordAnswer
			{locale}
			value={null}
			sentence={emptySentence(data)}
			state={resultState(data)}
			time={stamp}
			{actions}
			evidence={notice ? { sample: '', notice } : undefined}
		/>
	{/if}
{/snippet}

{#snippet tableCard(
	data: RankingsRecord,
	identities: RankingIdentities,
	reference: Awaited<typeof record.reference> | null,
)}
	{@const failing = measure === 'cancelled_trips' || measure === 'missing_trips'}
	{@const none = failing ? data.rows.filter((entry) => entry.value === 0).length : 0}
	{@const rows = data.rows
		// A row with no cancelled or missing trip did not fail: it is counted, not listed.
		.filter((entry) => !failing || entry.value !== 0)
		.map((entry): Ranked => {
			const row = name(entry, identities);
			const facts = [
				row.detail,
				rankingWay(entry, measure, locale),
				coverageText(entry, locale),
			].filter((fact): fact is string => !!fact);
			return { ...row, entry, detail: facts.join(' · ') || undefined };
		})}
	{@const plates = rows.some((row) => row.plate || row.leadingCode)}
	{@const bounded = rows.filter(
		({ entry }) => entry.range.lower != null && entry.range.upper != null,
	)}
	{@const ref = bounded.length ? rankingReference(reference ?? null, data, measure, locale) : null}
	{@const against = kind === 'vehicle' ? t('Fleet', 'Parc de véhicules') : t('Network', 'Réseau')}
	{@const higherSide = worseIsHigher(measure)}
	{@const worse = neutral
		? higherSide
			? t('Higher than the network', 'Plus élevé que le réseau')
			: t('Lower than the network', 'Plus bas que le réseau')
		: t('Worse than the network', 'Moins bien que le réseau')}
	{@const shown = rows.slice(0, 20)}
	{@const firstPageWorse =
		shown.length > 1 &&
		shown.every(
			({ entry }) =>
				rankingVerdict(entry, ref, data.evidence.method_version, measure, locale, neutral) ===
				worse,
		)}
	{@const quietVerdict = new Set(firstPageWorse ? shown.map(({ id }) => id) : [])}
	{@const wilson = bounded.some(({ entry }) => entry.range.method.endsWith('wilson_95'))}
	{@const scale = domain(data)}
	{#snippet value(row: Ranked)}<strong>{rankingValue(row.entry.value, measure, locale)}</strong
		>{/snippet}
	{#snippet phoneValue(row: Ranked)}<span class="whitespace-nowrap"
			>{rankingValue(
				row.entry.value,
				measure,
				locale,
			)}{#if measure === reporting}&nbsp;/&nbsp;h{/if}</span
		>{/snippet}
	{#snippet rank(row: Ranked)}<span class="sr-only">{t('Rank', 'Rang')} </span>{tally(
			row.entry.rank,
			locale,
		)}{/snippet}
	{#snippet counted(row: Ranked)}
		{#each rankingCountLines(row.entry, measure, locale) as reading (reading)}<span
				class="block text-right text-small @min-[60rem]:whitespace-nowrap">{reading}</span
			>{/each}
	{/snippet}
	{#snippet range(row: Ranked, showVerdict = true)}
		{@const { lower, upper } = row.entry.range}
		{#if lower != null && upper != null}
			{@const caption = rankingRange(row.entry, measure, locale)}
			{@const range = ref
				? ([Math.min(scale[0], ref.value), Math.max(scale[1], ref.value)] as const)
				: scale}
			{@const verdict = rankingVerdict(
				row.entry,
				ref,
				data.evidence.method_version,
				measure,
				locale,
				neutral,
			)}
			<div class="inline-grid min-w-0 max-w-full">
				<ChartDetails
					label={row.label}
					readings={[
						{
							key: row.id,
							heading: row.label,
							rows: [
								{ label: measureLabel, value: rankingValue(row.entry.value, measure, locale) },
								{ label: t('Range', 'Intervalle'), value: caption },
								...(ref
									? [{ label: against, value: rankingValue(ref.value, measure, locale) }]
									: []),
								{
									label: t('Counted', 'Ce qui est compté'),
									value: rankingCountLines(row.entry, measure, locale).join(', '),
								},
							],
						},
					]}
				>
					<RangeMark
						low={lower}
						high={upper}
						value={row.entry.value}
						domain={range}
						reference={ref ?? undefined}
						label={`${t('Range:', 'Intervalle\u00a0:')} ${caption}`}
						{caption}
					/>
				</ChartDetails>
				<!-- The range is a figure; the verdict under it is words. -->
				{#if verdict && !quietVerdict.has(row.id)}<span
						class={showVerdict ? 'font-sans text-small text-muted-foreground' : 'sr-only'}
						>{verdict}</span
					>{/if}
			</div>
		{:else}<span class="sr-only">{t('Range unavailable', 'Plage indisponible')}</span>{/if}
	{/snippet}
	{#snippet phoneRange(row: Ranked)}{@render range(row, false)}{/snippet}
	{@const columns = [
		{
			key: 'value',
			header: measure === reporting ? t('Times an hour', 'Par heure') : measureLabel,
			numeric: true,
			cell: value,
		},
		{
			key: 'counted',
			header: t('Counted', 'Ce qui est compté'),
			align: 'end',
			cell: counted,
			font: 'body',
		},
		...(bounded.length
			? [
					{
						key: 'range',
						header: ref
							? kind === 'vehicle'
								? t(
										`Range, against the fleet (${rankingValue(ref.value, measure, locale)})`,
										`Plage, parc de véhicules (${rankingValue(ref.value, measure, locale)})`,
									)
								: t(
										`Range, against the network (${rankingValue(ref.value, measure, locale)})`,
										`Plage, réseau (${rankingValue(ref.value, measure, locale)})`,
									)
							: t('Range', 'Plage'),
						cell: range,
					},
				]
			: []),
	] satisfies DataTableColumn<Ranked>[]}
	{#snippet heading(row: Ranked)}
		<div
			class="ranking-heading grid min-w-0 grid-cols-[3ch_minmax(0,1fr)] items-baseline gap-x-2 @max-[13rem]:grid-cols-1"
		>
			<span class="font-mono text-small tabular-nums">{@render rank(row)}</span>
			<RecordTableName {row} {plates} columnCount={columns.length + 1} plateOnName />
		</div>
	{/snippet}
	<div
		class="grid min-w-0 grid-cols-1 gap-3"
		data-sparse-ranking={rows.length > 0 && rows.length < 20 ? '' : undefined}
	>
		{#if rows.length}
			{@const first = shown}
			{#if firstPageWorse}<p class="text-small">
					{neutral
						? higherSide
							? rows.length > shown.length
								? t(
										`The first ${shown.length} have a higher figure than the network as a whole.`,
										`Les ${shown.length} premiers rangs ont une valeur plus élevée que celle du réseau dans son ensemble.`,
									)
								: t(
										'Every entry in this list has a higher figure than the network as a whole.',
										'Chaque entrée de cette liste a une valeur plus élevée que celle du réseau dans son ensemble.',
									)
							: rows.length > shown.length
								? t(
										`The first ${shown.length} have a lower figure than the network as a whole.`,
										`Les ${shown.length} premiers rangs ont une valeur plus basse que celle du réseau dans son ensemble.`,
									)
								: t(
										'Every entry in this list has a lower figure than the network as a whole.',
										'Chaque entrée de cette liste a une valeur plus basse que celle du réseau dans son ensemble.',
									)
						: rows.length > shown.length
							? t(
									`The first ${shown.length} did worse than the network as a whole.`,
									`Les ${shown.length} premiers ont fait moins bien que le réseau dans son ensemble.`,
								)
							: t(
									'Every entry in this list did worse than the network as a whole.',
									'Chaque entrée de cette liste a fait moins bien que le réseau dans son ensemble.',
								)}
				</p>{/if}
			{#if data.ranked_count > data.rows.length}<p class="text-small">
					{neutral
						? t(
								`Showing ${tally(shown.length, locale)} of the ${tally(data.rows.length, locale)} in this list (out of ${tally(data.ranked_count, locale)} with enough to judge).`,
								`${tally(shown.length, locale)} sur les ${tally(data.rows.length, locale)} de cette liste (parmi ${tally(data.ranked_count, locale)} avec assez de données pour conclure).`,
							)
						: t(
								`Showing ${tally(shown.length, locale)} of the ${tally(data.rows.length, locale)} worst (out of ${tally(data.ranked_count, locale)} with enough to judge).`,
								`${tally(shown.length, locale)} sur les ${tally(data.rows.length, locale)} pires (parmi ${tally(data.ranked_count, locale)} avec assez de données pour conclure).`,
							)}
				</p>{/if}
			{#if data.rows.some((row) => row.ranking_bound != null)}<p class="text-small">
					{cautiousOrder[locale]}
				</p>{/if}
			{#if kind === 'stop' && measure === 'on_time' && first.filter(({ entry }) => (entry.counts?.early ?? 0) > (entry.counts?.late ?? 0)).length * 2 > first.length}
				<p class="text-small">
					{t(
						'Most of these stops miss by being early. Vehicles left more than a minute before the timetable. To see late stops, rank by Late share.',
						'La plupart de ces arrêts sont en avance. Les véhicules sont partis plus d’une minute avant l’heure prévue. Pour voir les arrêts en retard, classez par Part en retard.',
					)}
				</p>
			{/if}
			{#if bounded.length}<p class="text-small">
					{t(
						'Nearby positions may not really differ. When the ranges of two rows overlap, the gap between them can be chance.',
						'Deux rangs proches peuvent se valoir. Quand leurs plages se chevauchent, l’écart peut être dû au hasard.',
					)}
				</p>{/if}
			<RecordDataTable
				{locale}
				title={listLabel}
				{rowHeader}
				{rows}
				{columns}
				value="value"
				pageSize={rows.length > 20 ? 20 : undefined}
				rowHeading={heading}
				phone={{
					includeRailTier: true,
					before: rank,
					value: phoneValue,
					line: (row) => {
						const way = rankingWay(row.entry, measure, locale);
						const counts = rankingCountLines(row.entry, measure, locale);
						return rowSentence(way ? [way, counts[1] ?? counts[0]] : counts, locale);
					},
					below: phoneRange,
				}}
			/>
			{#if !bounded.length}<p class="text-small text-muted-foreground">
					{t(
						'No range is available for these ranks.',
						'Aucune plage n’est disponible pour ces rangs.',
					)}
				</p>{:else}<p class="text-small text-muted-foreground">
					{#if ref}{t(
							'The dashed tick is the network over the same dates.',
							'Le trait pointillé représente le réseau aux mêmes dates.',
						)}
					{/if}
					{wilson
						? t(
								'The line is the range in which the value would fall about 95 times in 100 for another equal period.',
								'Le trait indique l’intervalle où la valeur se situerait environ 95 fois sur 100 sur une autre période de même durée.',
							)
						: bounded[0] && Object.hasOwn(data.range_notes, bounded[0].entry.range.method)
							? data.range_notes[bounded[0].entry.range.method]?.[locale]
							: undefined}
					{#if bounded.length < rows.length}{t(
							'A blank range means none is available for that rank.',
							'Une plage vide signifie qu’aucune n’est disponible pour ce rang.',
						)}{/if}
				</p>{/if}
		{:else if !none}
			{@const emptyState = resultState(data)}
			<StateMark state={emptyState} {locale} />
			{#if emptyState === 'not_measured' && data.evidence.days_measured.length}
				<p class="text-small text-muted-foreground">{emptySentence(data)}</p>
			{/if}
		{/if}
		{#if none}<p class="text-small text-muted-foreground">
				{measure === 'cancelled_trips'
					? t(
							`Not listed: ${tally(none, locale)} with no cancelled trips.`,
							`Non listés\u00a0: ${tally(none, locale)} sans trajet annulé.`,
						)
					: t(
							`Not listed: ${tally(none, locale)} with no missing trips.`,
							`Non listés\u00a0: ${tally(none, locale)} sans trajet manquant.`,
						)}
			</p>{/if}
		{#if failing && rows.length < 5 && Date.parse(data.evidence.end_date) - Date.parse(data.evidence.start_date) < 27 * 86_400_000}<p
				class="text-small"
			>
				{t(
					'Few entries reach the minimum on these dates. Choose 28 days or more.',
					'Peu d’entrées atteignent le minimum à ces dates. Choisissez 28 jours ou plus.',
				)}
			</p>{/if}
		{#if data.coverage_note}<p class="text-muted-foreground">{data.coverage_note[locale]}</p>{/if}
	</div>
{/snippet}

{#snippet excludedCard(data: RankingsRecord, identities: RankingIdentities)}
	{@const title = excludedTitle}
	{@const shown = excludedRows(data, identities)}
	{#if data.excluded.length}
		{#snippet reason(row: Excluded)}{exclusionText(row.entry, measure, locale)}{/snippet}
		{@const without = t(
			'Departures on lines without live data are excluded.',
			'Les départs des lignes sans données en direct sont exclus.',
		)}
		<RecordCard {title} disclosure={{ id: 'excluded', description: exclusions(data) || without }}>
			{#if shown.length !== data.excluded.length}
				<p class="mb-3">
					{without}
					<a
						class="text-primary underline"
						href={carryFrameState(
							localizeHref('/lines#lines-without-live-data', locale, record.city),
							pinned,
						)}>{t('See those lines', 'Voir ces lignes')}</a
					>
				</p>
			{/if}
			{#if shown.length}
				<RecordDataTable
					{locale}
					{title}
					{rowHeader}
					rows={shown}
					columns={[{ key: 'reason', header: t('Reason', 'Motif'), cell: reason, font: 'body' }]}
					phone={{
						line: (row) =>
							rowSentence([row.detail, exclusionText(row.entry, measure, locale)], locale),
					}}
				/>
			{/if}
		</RecordCard>
	{:else}<RecordCard {title}
			><p>{t('No exclusions for this list.', 'Aucune exclusion pour cette liste.')}</p></RecordCard
		>{/if}
{/snippet}

{#snippet about(data: RankingsRecord)}
	{@const info = data.info[0]}
	{@const minimum = info
		? sampleText(info.ranking_minimum_sample ?? info.minimum_sample, measure, locale)
		: null}
	{@const result = settledReference() ?? null}
	{@const reference = rankingReference(result, data, measure, locale)}
	<AboutFigures
		title={aboutTitle}
		class="lg:min-h-[27rem]"
		fields={[
			{
				key: 'period',
				label: t('Period', 'Période'),
				text: dateRange({ from: data.evidence.start_date, to: data.evidence.end_date }, locale),
			},
			{
				key: 'counted',
				label: t('Counted', 'Ce qui est compté'),
				text: `${rankedCount(data)} · ${countedUnit(data.evidence.days_included.length, 'day', locale)}`,
			},
			{
				key: 'observed',
				label: t('Observed', 'Ce qui est observé'),
				text:
					reference && result?.kind === 'answer' && result.answer.form === 'measure'
						? coverageText(result.answer.evidence, locale) || null
						: null,
			},
			{
				key: 'means',
				label: measureLabel,
				text: info ? measureMeaning(measure, info.text[locale].definition, locale) : null,
			},
			{
				key: 'ordering',
				label: t('Rank order', 'Ordre du classement'),
				text: data.rows.some((row) => row.ranking_bound != null) ? cautiousRanking[locale] : null,
			},
			{
				key: 'class',
				label: data.class ? classText(data.class, locale, data.available_classes) : '',
				text:
					data.kind === 'line' && data.class ? serviceClassDefinition(data.class, locale) : null,
			},
			{
				key: 'minimum',
				label: t('Minimum', 'Minimum'),
				text: lineRankingFloor(measure, info?.ranking_floors?.line, locale) ?? minimum,
			},
			{
				key: 'comparison',
				label: t('Reference', 'Repère'),
				text:
					reference?.label ??
					t(
						'A comparable reference is unavailable for these dates.',
						'Aucune référence comparable n’est disponible à ces dates.',
					),
			},
			aboutMethodField(entityHref('/metrics'), locale),
			{ key: 'source', label: t('Source', 'Source'), text: sourceLine },
		]}
	/>
{/snippet}

<div class="ranking-screen @container">
	<Surface class="@max-[13rem]:[--space-page-x:var(--space-card-gap)]">
		<RecordScreen>
			<div data-slot="screen-content" class="ranking-content min-w-0">
				<RecordGroup class="gap-(--space-card-gap)">
					<ScreenTitle
						{title}
						subtitle={[
							operator,
							kind === 'line' && serviceClass && serviceClass !== 'all'
								? classText(serviceClass, locale).toLocaleLowerCase(locale)
								: null,
							neutral ? null : by,
						]
							.filter(Boolean)
							.join(', ')}
					/>
					{#if !noRecordYet}
						<div data-slot="screen-answer" class="ranking-answer">
							{#if record.notTracked}
								{@render untrackedAnswer()}
							{:else}
								<RecordOutcome
									reading={ranking}
									{locale}
									shape="answer"
									waitFor={record.answer ?? undefined}
								>
									{#snippet none()}
										<RecordAnswer
											{locale}
											value={null}
											time={stamp}
											state="not_measured"
											sentence={t(
												'No entries can be ranked on these dates.',
												'Aucun élément ne peut être classé à ces dates.',
											)}
										/>
									{/snippet}
									{#snippet gap(missing)}
										{#if missing.kind === 'not_tracked'}
											{@render untrackedAnswer()}
										{:else}
											{@render renderAnswer(
												missing.answer,
												missing.answer.identities,
												missing.lastGood,
											)}
										{/if}
									{/snippet}
									{#snippet children(data, outcome)}
										{@render renderAnswer(data, data.identities, outcome.lastGood)}
									{/snippet}
								</RecordOutcome>
							{/if}
						</div>
					{/if}
					{#if !record.notTracked && !noRecordYet}
						<RecordCard title={cardTitle} {stamp} stampRule interactive class="ranking-card">
							<div
								id="ranking"
								class="ranking-list"
								style:--ranking-rows-wide={rowHeight?.wide}
								style:--ranking-rows-phone={rowHeight?.phone}
							>
								<RecordOutcome
									reading={table}
									{locale}
									shape={rowShape}
									waitFor={record.answer ?? undefined}
									none={notMeasured}
								>
									{#snippet gap(missing)}
										{#if missing.kind === 'not_tracked'}
											{@render noEntries()}
										{:else}
											{@render tableCard(
												missing.answer,
												missing.answer.identities,
												missing.answer.networkReference,
											)}
										{/if}
									{/snippet}
									{#snippet children(data)}
										{@render tableCard(data, data.identities, data.networkReference)}
									{/snippet}
								</RecordOutcome>
							</div>
							{#snippet evidence()}
								{#await ranking then result}
									{@const data = listed(result)}
									{#if data}
										<RecordEvidenceLine sample={rankedCount(data)} />
									{/if}
								{/await}
							{/snippet}
						</RecordCard>
					{/if}
				</RecordGroup>
				{#if !record.notTracked && !noRecordYet}
					<RecordGroup class="ranking-below gap-(--space-card-gap)">
						{#await ranking}
							<RecordCard title={excludedTitle} reserve="line"
								><RecordPending {locale} shape="line" /></RecordCard
							>
						{:then result}
							{@const data = listed(result)}
							{#if data}
								{@render excludedCard(data, data.identities)}
							{:else}
								<RecordCard title={excludedTitle}>{@render unlisted(result, 'line')}</RecordCard>
							{/if}
						{/await}
					</RecordGroup>
					<RecordGroup class="ranking-below gap-(--space-card-gap)">
						{#await ranking}
							<AboutFiguresWaiting
								title={aboutTitle}
								fields={[
									{
										key: 'period',
										label: t('Period', 'Période'),
										text: record.period ? dateRange(record.period, locale) : null,
									},
									{
										key: 'counted',
										label: t('Counted', 'Ce qui est compté'),
										text: null,
										waiting: 2,
									},
									{ key: 'means', label: measureLabel, text: null, waiting: 3 },
									aboutMethodField(entityHref('/metrics'), locale),
									{ key: 'source', label: t('Source', 'Source'), text: sourceLine },
								]}
							/>
						{:then result}
							{@const data = listed(result)}
							{#if data}
								{@render about(data)}
							{:else}
								<AboutFigures
									title={aboutTitle}
									fields={[aboutMethodField(entityHref('/metrics'), locale)]}
								/>
							{/if}
						{/await}
					</RecordGroup>
				{/if}
			</div>
		</RecordScreen>
	</Surface>
</div>

<style>
	.ranking-reading {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.25rem 0.75rem;
		margin: 0;
	}
	/* Keep Counted hugging its text by default. Below 60rem (when side rails narrow the table
	   or at 200% text), align the line description under the plate and let Counted/Range headers
	   wrap. Cap Counted/Range widths only in the 48rem..60rem band below 960px (100% text with
	   docked rails), so 200% text keeps its natural compact column widths. */
	.ranking-list :global(thead th[data-column='counted']) {
		width: 1%;
	}
	@container phone-switch (inline-size < 60rem) {
		.ranking-list
			:global(
				th[data-column='name'] .name-cell.with-plate.plate-on-name:not(.schedule-only) .detail
			) {
			grid-column: 1 / -1;
		}
		.ranking-list :global(thead th[data-column='range']),
		.ranking-list :global(thead th[data-column='counted']) {
			white-space: normal;
		}
	}
	@container phone-switch (inline-size >= 48rem) and (inline-size < 60rem) and (inline-size < 960px) {
		.ranking-list :global(thead th[data-column='counted']) {
			width: min(10.5rem, 20cqi);
		}
		.ranking-list :global(thead th[data-column='range']) {
			width: min(11rem, 21cqi);
		}
	}
	.ranking-answer {
		min-block-size: 6.75rem;
	}
	/* The rows are held only while they load: a short, failed or empty answer takes its own height. */
	.ranking-list:has(:global([data-record-pending])) {
		min-block-size: var(--ranking-rows-wide);
	}
	/* While the table loads, hide content below it so a short answer pulls it up before paint. */
	.ranking-screen:has(.ranking-list :global([data-record-pending]))
		:is(.ranking-content > :global(:not(:first-child)), :global(.ranking-card footer)) {
		visibility: hidden;
	}
	@media (width < 40rem) {
		.ranking-answer {
			min-block-size: 13.25rem;
		}
		.ranking-list:has(:global([data-record-pending])) {
			min-block-size: var(--ranking-rows-phone);
		}
	}
</style>
