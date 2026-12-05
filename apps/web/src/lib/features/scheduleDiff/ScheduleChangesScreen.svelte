<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Combobox, type ComboboxOption } from '@yesid/ui/combobox';
	import { StateNotice } from '@yesid/ui/feedback';
	import { Field, Input } from '@yesid/ui/input';
	import { DashboardGrid, Surface, type SurfaceRailContext } from '@yesid/ui/layout';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import type { DataTableColumn } from '@yesid/ui/table';
	import { railCardStyle } from '#lib/components/shell/railCard.ts';
	import {
		frameSurfaceRailContext,
		type RegisterFrameSurfaceRail,
	} from '#lib/components/shell/shellContext.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { EngineResult, ScheduleDiff } from '#lib/server/engine.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { recordStart } from '#lib/site/frameState.ts';
	import {
		agencyName,
		countedUnit,
		dateRange,
		frenchAgency,
		recordCitation,
		recordStamp,
		scheduledClock,
	} from '#lib/site/presenter.ts';
	import { providerDisplayNames } from '#lib/site/providerDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { overviewCopy } from '#lib/features/home/overviewRecord.copy.ts';
	import AboutFigures from '#lib/features/record/AboutFigures.svelte';
	import CiteBlock from '#lib/features/record/CiteBlock.svelte';
	import RecordActionGroup from '#lib/features/record/RecordActionGroup.svelte';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordDataTable from '#lib/features/record/RecordDataTable.svelte';
	import RecordEvidenceLine from '#lib/features/record/RecordEvidenceLine.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordUnavailable from '#lib/features/record/RecordUnavailable.svelte';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import { choose, tally } from '#lib/features/record/recordText.ts';
	import { recordCsvHref } from '#lib/features/record/recordLinks.ts';
	import {
		formatCountSummary,
		formatDayReceiptStatus,
		formatEditionNotice,
		formatFrequencyPerHour,
		formatGapMinutes,
		formatHours,
		formatSignedHours,
		formatSignedInt,
		formatTripsDeltaPct,
		isIsoDate,
		scheduleDiffDayType,
		scheduleDiffStatusLabel,
		shiftIsoDate,
	} from './scheduleDiff.ts';

	interface RouteChoice {
		id: string;
		short?: string | null;
		long?: string | null;
	}
	interface StopChoice {
		id: string;
		name: string;
	}
	interface RouteDirectionChoice {
		dir: number;
		headsign?: string | null;
	}

	let {
		city,
		provider,
		before,
		after,
		line,
		direction,
		diff,
		routes,
		stops = [],
		routeDirections = {},
		locale,
	}: {
		city: string;
		provider: PublicCity | null | undefined;
		before: string | null;
		after: string | null;
		line: string | null;
		direction: '0' | '1' | null;
		diff: Promise<EngineResult<ScheduleDiff>> | EngineResult<ScheduleDiff> | null;
		routes: readonly RouteChoice[];
		stops?: readonly StopChoice[];
		routeDirections?: Readonly<Record<string, readonly RouteDirectionChoice[]>>;
		locale: Locale;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const display = transitDisplay();
	const about = $derived(overviewCopy[locale]);
	const names = $derived(providerDisplayNames(provider, locale, city));
	const agency = $derived(agencyName(names.short, provider));
	const minDate = $derived(recordStart(provider) ?? undefined);
	const maxDate = $derived(provider?.record_through ?? undefined);
	const stamp = $derived(
		before && after
			? { kind: 'record' as const, label: recordStamp({ from: before, to: after }, locale) }
			: undefined,
	);
	const methodHref = $derived(localizeHref('/metrics', locale, city));
	const register = getContext<RegisterFrameSurfaceRail | undefined>(frameSurfaceRailContext);
	const railSummary = $derived(before && after ? `${before} → ${after}` : undefined);
	$effect(() => untrack(() => register?.(controls, () => railSummary)));

	let beforeInput = $state(untrack(() => before) ?? '');
	let afterInput = $state(untrack(() => after) ?? '');
	let selectedLine = $state<string | null>(untrack(() => line));
	let selectedDirection = $state<'all' | '0' | '1'>(untrack(() => direction) ?? 'all');
	let orderError = $state(false);

	$effect(() => {
		beforeInput = before ?? '';
		afterInput = after ?? '';
		selectedLine = line;
		selectedDirection = direction ?? 'all';
		orderError = Boolean(before && after && before >= after);
	});

	const routeOptions = $derived<ComboboxOption[]>(
		routes.map((route) => {
			const code = route.short?.trim() || route.id;
			const name = route.long ? display.readName(route.long, locale) : '';
			return {
				value: route.id,
				label: name && name !== code ? `${code} ${name}` : code,
				glyph: code,
				search: foldSearchText(`${route.id} ${code} ${name}`),
			};
		}),
	);

	const routeMeta = $derived(
		new Map(
			routes.map((route) => {
				const code = route.short?.trim() || route.id;
				const name = route.long ? display.readName(route.long, locale) : '';
				const cleanName = name && name !== code ? name : '';
				return [
					route.id,
					{
						code,
						name: cleanName,
						full: cleanName ? `${code} · ${cleanName}` : code,
					},
				];
			}),
		),
	);

	const routeLabels = $derived(
		new Map([...routeMeta.entries()].map(([id, meta]) => [id, meta.full])),
	);

	const stopLabels = $derived(
		new Map(stops.map((stop) => [stop.id, display.readName(stop.name, locale)])),
	);

	function directionLabel(routeId: string | null, dir: 0 | 1): string {
		if (routeId) {
			const match = routeDirections[routeId]?.find((item) => item.dir === dir && item.headsign);
			if (match?.headsign) return display.toward(match.headsign, locale, false);
		}
		return t(`Direction ${dir}`, `Direction ${dir}`);
	}

	const directionOptions = $derived([
		{ key: 'all' as const, label: t('Both directions', 'Les deux directions') },
		{ key: '0' as const, label: directionLabel(selectedLine, 0) },
		{ key: '1' as const, label: directionLabel(selectedLine, 1) },
	]);

	function buildUrl(next: {
		before: string;
		after: string;
		line: string | null;
		direction: 'all' | '0' | '1';
	}) {
		const target = new URL(localizeHref('/schedule-changes', locale, city), page.url.origin);
		target.searchParams.set('before', next.before);
		target.searchParams.set('after', next.after);
		if (next.line) {
			target.searchParams.set('line', next.line);
			if (next.direction !== 'all') target.searchParams.set('direction', next.direction);
		}
		return `${target.pathname}${target.search}`;
	}

	function applySelection(event?: SubmitEvent, context?: SurfaceRailContext) {
		event?.preventDefault();
		if (!isIsoDate(beforeInput) || !isIsoDate(afterInput)) return;
		if (beforeInput >= afterInput) {
			orderError = true;
			return;
		}
		orderError = false;
		context?.closeSheet();
		void goto(
			buildUrl({
				before: beforeInput,
				after: afterInput,
				line: selectedLine,
				direction: selectedLine ? selectedDirection : 'all',
			}),
		);
	}

	function applyPreset(daysBack: number, context?: SurfaceRailContext) {
		const anchor = isIsoDate(afterInput) ? afterInput : (maxDate ?? '');
		if (!isIsoDate(anchor)) return;
		const shifted = shiftIsoDate(anchor, -daysBack);
		const nextBefore = minDate && shifted < minDate ? minDate : shifted;
		if (nextBefore >= anchor) {
			orderError = true;
			return;
		}
		beforeInput = nextBefore;
		afterInput = anchor;
		applySelection(undefined, context);
	}

	const shareHref = $derived(
		before && after && before < after
			? new URL(
					buildUrl({
						before,
						after,
						line,
						direction: direction ?? 'all',
					}),
					page.url.origin,
				).href
			: page.url.href,
	);

	const csvHref = $derived(
		before && after && before < after
			? recordCsvHref(
					'/schedule-changes',
					locale,
					city,
					{
						before,
						after,
						line: line ?? undefined,
						direction: line && direction ? direction : undefined,
					},
					page.url.origin,
				)
			: null,
	);

	type PeriodRow = {
		id: string;
		label: string;
		before: string;
		after: string;
		delta: string;
		frequency: string;
	};
	type LineRow = {
		id: string;
		label: string;
		plate: { code: string };
		href: string;
		status: string;
		before: string;
		after: string;
		delta: string;
		hours: string;
	};
	type DepartureRow = {
		id: string;
		label: string;
		status: string;
		beforeGap: string;
		afterGap: string;
		delta: string;
	};

	const periodColumns = $derived<DataTableColumn<PeriodRow>[]>([
		{ key: 'before', header: t('Before', 'Avant'), numeric: true, cell: periodBefore },
		{ key: 'after', header: t('After', 'Après'), numeric: true, cell: periodAfter },
		{ key: 'delta', header: t('Change', 'Écart'), numeric: true, cell: periodDelta },
		{ key: 'frequency', header: t('Trips / hr', 'Trajets / h'), numeric: true, cell: periodFreq },
	]);
	const lineColumns = $derived<DataTableColumn<LineRow>[]>([
		{ key: 'status', header: t('Status', 'État'), cell: lineStatus },
		{ key: 'before', header: t('Before', 'Avant'), numeric: true, cell: lineBefore },
		{ key: 'after', header: t('After', 'Après'), numeric: true, cell: lineAfter },
		{ key: 'delta', header: t('Trips change', 'Écart'), numeric: true, cell: lineDelta },
		{ key: 'hours', header: t('Hours change', 'Écart (h)'), numeric: true, cell: lineHours },
	]);
	const departureColumns = $derived<DataTableColumn<DepartureRow>[]>([
		{ key: 'status', header: t('Status', 'État'), cell: depStatus },
		{ key: 'delta', header: t('Trips change', 'Écart'), numeric: true, cell: depDelta },
		{
			key: 'beforeGap',
			header: t('Interval before', 'Intervalle avant'),
			numeric: true,
			cell: depBeforeGap,
		},
		{
			key: 'afterGap',
			header: t('Interval after', 'Intervalle après'),
			numeric: true,
			cell: depAfterGap,
		},
	]);
</script>

{#snippet periodBefore(row: PeriodRow)}{row.before}{/snippet}
{#snippet periodAfter(row: PeriodRow)}{row.after}{/snippet}
{#snippet periodDelta(row: PeriodRow)}{row.delta}{/snippet}
{#snippet periodFreq(row: PeriodRow)}{row.frequency}{/snippet}

{#snippet lineStatus(row: LineRow)}{row.status}{/snippet}
{#snippet lineBefore(row: LineRow)}{row.before}{/snippet}
{#snippet lineAfter(row: LineRow)}{row.after}{/snippet}
{#snippet lineDelta(row: LineRow)}{row.delta}{/snippet}
{#snippet lineHours(row: LineRow)}{row.hours}{/snippet}

{#snippet depStatus(row: DepartureRow)}{row.status}{/snippet}
{#snippet depDelta(row: DepartureRow)}{row.delta}{/snippet}
{#snippet depBeforeGap(row: DepartureRow)}{row.beforeGap}{/snippet}
{#snippet depAfterGap(row: DepartureRow)}{row.afterGap}{/snippet}

{#snippet controlForm(context?: SurfaceRailContext)}
	<form class="grid w-full min-w-0 gap-3" onsubmit={(event) => applySelection(event, context)}>
		<input type="hidden" name="provider" value={city} />
		<Field
			label={t('Before date', 'Date avant')}
			error={orderError
				? t(
						'Choose a before date earlier than the after date.',
						'Choisissez une date avant antérieure à la date après.',
					)
				: undefined}
		>
			{#snippet children({ id, describedBy, invalid })}
				<Input
					{id}
					type="date"
					name="before"
					bind:value={beforeInput}
					min={minDate}
					max={maxDate}
					aria-describedby={describedBy}
					{invalid}
					required
				/>
			{/snippet}
		</Field>
		<Field label={t('After date', 'Date après')}>
			{#snippet children({ id })}
				<Input
					{id}
					type="date"
					name="after"
					bind:value={afterInput}
					min={minDate}
					max={maxDate}
					required
				/>
			{/snippet}
		</Field>
		<div class="grid grid-cols-2 gap-2">
			<Button
				type="button"
				variant="outline"
				size="cta-sm"
				wrap
				class="w-full"
				onclick={() => applyPreset(7, context)}
			>
				{t('1 week earlier', '1 sem. avant')}
			</Button>
			<Button
				type="button"
				variant="outline"
				size="cta-sm"
				wrap
				class="w-full"
				onclick={() => applyPreset(28, context)}
			>
				{t('4 weeks earlier', '4 sem. avant')}
			</Button>
		</div>
		<div class="grid min-w-0 gap-1.5">
			<p aria-hidden="true" class="text-small font-medium text-foreground">
				{t('Line (optional)', 'Ligne (facultatif)')}
			</p>
			<Combobox
				searchable
				name="line"
				fold={foldSearchText}
				options={routeOptions}
				bind:value={selectedLine}
				label={t('Filter by line', 'Filtrer par ligne')}
				placeholder={t('Whole network', 'Tout le réseau')}
				emptyLabel={t('No matching lines', 'Aucune ligne correspondante')}
				clearLabel={t('Clear line filter', 'Effacer le filtre de ligne')}
			/>
		</div>
		{#if selectedLine}
			<div class="grid min-w-0 gap-1.5">
				<p aria-hidden="true" class="text-small font-medium text-foreground">
					{t('Direction', 'Direction')}
				</p>
				<SegmentedChoice
					options={directionOptions}
					value={selectedDirection}
					label={t('Direction filter', 'Filtre de direction')}
					variant="joined-grid"
					onSelect={(next) => (selectedDirection = next)}
				/>
			</div>
		{/if}
		<Button type="submit" size="cta-sm" wrap class="w-full">
			{t('Compare timetables', 'Comparer les horaires')}
		</Button>
	</form>
{/snippet}

{#snippet controls(context: SurfaceRailContext)}
	<RailCard
		label={t('Compare', 'Comparer')}
		summary={beforeInput && afterInput ? `${beforeInput} → ${afterInput}` : undefined}
		persistKey="transit:rail-compare"
		style={railCardStyle}
	>
		{@render controlForm(context)}
	</RailCard>
{/snippet}

{#snippet citation()}
	{#if before && after}
		<CiteBlock
			{locale}
			text={recordCitation({
				subject: t('Schedule changes', 'Changements d’horaire'),
				section: line
					? t(`Line ${routeLabels.get(line) ?? line}`, `Ligne ${routeLabels.get(line) ?? line}`)
					: t('Whole network', 'Tout le réseau'),
				period: { from: before, to: after },
				href: shareHref,
				locale,
			})}
		/>
	{/if}
{/snippet}

{#snippet recordActions()}
	{#if csvHref}
		<RecordActionGroup
			{locale}
			href={shareHref}
			files={[
				{
					href: csvHref,
					label: t('Schedule changes CSV', 'Changements d’horaire (CSV)'),
				},
			]}
			{citation}
		/>
	{/if}
{/snippet}

<Surface>
	<RecordScreen class="min-w-0">
		<RecordGroup>
			<ScreenTitle
				title={t('Schedule changes', 'Changements d’horaire')}
				subtitle={names.operatorCity}
			/>

			<div class="grid min-w-0 grid-cols-1 gap-(--space-card-gap)" data-slot="screen-content">
				{#if !register}
					<RecordCard
						interactive
						title={t('Choose two dates to compare', 'Choisir deux dates à comparer')}
					>
						{@render controlForm()}
					</RecordCard>
				{/if}

				{#if before && after && before >= after}
					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={null}
							state="not_measured"
							sentence={t(
								'Choose a before date earlier than the after date to compare published timetables.',
								'Choisissez une date avant antérieure à la date après pour comparer les horaires publiés.',
							)}
						/>
					</div>
				{:else if !before || !after || !diff}
					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={null}
							state="not_measured"
							sentence={t(
								'No published record dates are available yet for this network.',
								'Aucune date de bilan publiée n’est encore disponible pour ce réseau.',
							)}
						/>
					</div>
				{:else}
					{#await diff}
						<div data-slot="screen-answer">
							<RecordPending {locale} shape="answer" />
						</div>
					{:then result}
						{#if result.kind === 'busy'}
							<div data-slot="screen-answer">
								<RecordPending {locale} busy shape="answer" />
							</div>
						{:else if result.kind !== 'answer'}
							<div data-slot="screen-answer">
								<RecordUnavailable {locale} />
							</div>
						{:else if result.answer.state !== 'measured' || !result.answer.summary}
							<div data-slot="screen-answer">
								<RecordAnswer
									{locale}
									value={null}
									state="not_measured"
									sentence={t(
										'Both service dates need a validated published timetable before Transit compares them.',
										'Les deux dates de service doivent avoir un horaire publié validé pour être comparées.',
									)}
									time={stamp}
								/>
							</div>
							<RecordCard title={t('Comparison unavailable', 'Comparaison indisponible')}>
								<ul class="grid gap-1 text-small text-muted-foreground">
									<li>{formatDayReceiptStatus(result.answer.before_day, locale)}</li>
									<li>{formatDayReceiptStatus(result.answer.after_day, locale)}</li>
								</ul>
							</RecordCard>
						{:else if result.answer.state === 'measured' && result.answer.summary}
							{@const answer = result.answer}
							{@const summary = result.answer.summary}
							{@const pct = formatTripsDeltaPct(summary.trips_delta_pct, locale)}
							{@const periodRows = answer.periods.map((period) => ({
								id: period.period,
								label: period.period_text[locale],
								before: tally(period.before_trips, locale),
								after: tally(period.after_trips, locale),
								delta: formatSignedInt(period.trips_delta, locale),
								frequency: `${formatFrequencyPerHour(period.before_frequency, locale)} → ${formatFrequencyPerHour(period.after_frequency, locale)}`,
							}))}
							{@const lineRows = answer.lines.map((row) => {
								const meta = routeMeta.get(row.route_id);
								return {
									id: row.route_id,
									plate: { code: meta?.code ?? row.route_id },
									label: meta?.name || meta?.code || row.route_id,
									href: buildUrl({
										before: answer.before,
										after: answer.after,
										line: row.route_id,
										direction: 'all',
									}),
									status: scheduleDiffStatusLabel(row.status, locale),
									before: tally(row.before_trips, locale),
									after: tally(row.after_trips, locale),
									delta: formatSignedInt(row.trips_delta, locale),
									hours: formatSignedHours(row.hours_delta, locale),
								};
							})}
							{@const originStopsPerDir = new Set(
								answer.departures.map(
									(row) => `${row.direction_id ?? 'none'}:${row.first_stop_id ?? ''}`,
								),
							)}
							{@const showOriginStop =
								originStopsPerDir.size >
								new Set(answer.departures.map((row) => row.direction_id ?? 'none')).size}
							{@const departureRows = answer.departures.map((row) => {
								const dirText =
									row.direction_id === 0 || row.direction_id === 1
										? directionLabel(answer.cuts.line ?? null, row.direction_id)
										: null;
								const originText =
									showOriginStop && row.first_stop_id
										? (stopLabels.get(row.first_stop_id) ?? row.first_stop_id)
										: null;
								return {
									id: `${row.direction_id ?? 'none'}-${row.first_stop_id ?? 'none'}-${row.departure_seconds}`,
									label: [scheduledClock(row.departure, locale), dirText, originText]
										.filter(Boolean)
										.join(' · '),
									status: scheduleDiffStatusLabel(row.status, locale),
									delta: formatSignedInt(row.delta, locale),
									beforeGap: formatGapMinutes(row.before_gap_seconds, row.before_count, locale),
									afterGap: formatGapMinutes(row.after_gap_seconds, row.after_count, locale),
								};
							})}

							<div data-slot="screen-answer">
								<RecordAnswer
									{locale}
									value={formatSignedInt(summary.trips_delta, locale)}
									sentence={answer.cuts.line
										? t(
												`scheduled trips changed on line ${routeLabels.get(answer.cuts.line) ?? answer.cuts.line} between published ${agency.name} timetables.`,
												`trajets prévus modifiés sur la ligne ${routeLabels.get(answer.cuts.line) ?? answer.cuts.line} entre les horaires publiés ${frenchAgency(agency).of}.`,
											)
										: t(
												`scheduled trips changed between published ${agency.name} timetables.`,
												`trajets prévus modifiés entre les horaires publiés ${frenchAgency(agency).of}.`,
											)}
									time={stamp}
									evidence={{
										sample: `${formatCountSummary(summary.before_trips, summary.after_trips, locale)}${pct ? ` (${pct})` : ''}`,
										coverage: formatEditionNotice(answer, locale),
									}}
									actions={csvHref ? recordActions : undefined}
								/>
							</div>

							<DashboardGrid gutter={false} minTile="24rem" class="items-start">
								<RecordCard title={t('Timetable summary', 'Résumé de l’horaire')}>
									<FactList>
										<FactRow
											label={t('Scheduled trips change', 'Écart de trajets prévus')}
											emphasis
											detail={`${formatCountSummary(summary.before_trips, summary.after_trips, locale)}${pct ? ` (${pct})` : ''}`}
										>
											{formatSignedInt(summary.trips_delta, locale)}
										</FactRow>
										<FactRow
											label={t('Scheduled hours change', 'Écart d’heures prévues')}
											emphasis
											detail={`${formatHours(summary.before_hours, locale)} → ${formatHours(summary.after_hours, locale)}`}
										>
											{formatSignedHours(summary.hours_delta, locale)}
										</FactRow>
										{#if !answer.cuts.line}
											<FactRow
												label={t('Lines in timetable', 'Lignes à l’horaire')}
												detail={t(
													`${countedUnit(summary.lines_added, 'line', locale)} added · ${countedUnit(summary.lines_removed, 'line', locale)} removed`,
													`${countedUnit(summary.lines_added, 'line', locale)} ${summary.lines_added === 1 ? 'ajoutée' : 'ajoutées'} · ${countedUnit(summary.lines_removed, 'line', locale)} ${summary.lines_removed === 1 ? 'supprimée' : 'supprimées'}`,
												)}
											>
												{formatCountSummary(summary.before_lines, summary.after_lines, locale)}
											</FactRow>
										{/if}
									</FactList>
									{#snippet evidence()}
										<RecordEvidenceLine
											versions=""
											{locale}
											sample={`${answer.before} (${scheduleDiffDayType(answer.before_day.day_type, locale)}) → ${answer.after} (${scheduleDiffDayType(answer.after_day.day_type, locale)})`}
										/>
									{/snippet}
								</RecordCard>

								<RecordCard title={t('By time of day', 'Par période de la journée')}>
									<RecordDataTable
										{locale}
										title={t('Scheduled trips by period', 'Trajets prévus par période')}
										rowHeader={t('Period', 'Période')}
										columns={periodColumns}
										rows={periodRows}
										value="delta"
										scrollMinWidth="26rem"
										phone={{ line: (row) => `${row.before} → ${row.after} · ${row.frequency}` }}
									/>
								</RecordCard>
							</DashboardGrid>

							{#if answer.cuts.line}
								<RecordCard
									interactive
									title={t(
										`Departures on line ${routeLabels.get(answer.cuts.line) ?? answer.cuts.line}`,
										`Départs de la ligne ${routeLabels.get(answer.cuts.line) ?? answer.cuts.line}`,
									)}
								>
									{#if departureRows.length}
										<RecordDataTable
											{locale}
											title={t('Scheduled departures comparison', 'Comparaison des départs prévus')}
											rowHeader={t('Departure', 'Départ')}
											columns={departureColumns}
											rows={departureRows}
											value="status"
											pageSize={25}
											scrollMinWidth="30rem"
											phone={{ line: (row) => `${row.beforeGap} → ${row.afterGap}` }}
										/>
									{:else}
										<StateNotice
											presentation="frameless"
											role="status"
											title={t(
												'No scheduled departures found for this line on either date.',
												'Aucun départ prévu pour cette ligne à ces deux dates.',
											)}
										/>
									{/if}
								</RecordCard>
							{:else}
								<RecordCard interactive title={t('Changes by line', 'Changements par ligne')}>
									{#if lineRows.length}
										<RecordDataTable
											{locale}
											title={t('Schedule changes by line', 'Changements d’horaire par ligne')}
											rowHeader={t('Line', 'Ligne')}
											columns={lineColumns}
											rows={lineRows}
											value="delta"
											pageSize={25}
											scrollMinWidth="32rem"
											phone={{ line: (row) => `${row.status} · ${row.before} → ${row.after}` }}
										/>
									{:else}
										<StateNotice
											presentation="frameless"
											role="status"
											title={t(
												'No scheduled lines found on either date.',
												'Aucune ligne prévue à ces deux dates.',
											)}
										/>
									{/if}
									{#snippet evidence()}
										{#if lineRows.length}
											<RecordEvidenceLine
												versions=""
												{locale}
												sample={t(
													'Ordered by largest change in scheduled trips. Select any line to inspect departure-by-departure headway shifts.',
													'Classé selon le plus grand écart de trajets prévus. Sélectionnez une ligne pour voir chaque départ et son intervalle.',
												)}
											/>
										{/if}
									{/snippet}
								</RecordCard>
							{/if}
						{/if}
					{/await}
				{/if}
			</div>
		</RecordGroup>

		<RecordGroup>
			<AboutFigures
				title={about.about}
				compact
				fields={[
					{
						key: 'dates',
						label: about.period,
						text: before && after ? dateRange({ from: before, to: after }, locale) : null,
					},
					{
						key: 'counted',
						label: about.counted,
						text: t(
							'Published GTFS scheduled trips and first-to-last stop hours on each date.',
							'Trajets prévus au GTFS publié et heures entre le premier et le dernier arrêt à chaque date.',
						),
					},
					{
						key: 'method',
						label: about.methodRow,
						text: null,
						links: [
							{ href: methodHref, label: about.method },
							{ href: `${methodHref}#about-transit`, label: about.errorRow },
						],
					},
					{
						key: 'source',
						label: about.source,
						text: about.feeds(agency),
					},
				]}
			/>
		</RecordGroup>
	</RecordScreen>
</Surface>
