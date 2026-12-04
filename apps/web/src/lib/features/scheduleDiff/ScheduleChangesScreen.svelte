<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Combobox, type ComboboxOption } from '@yesid/ui/combobox';
	import { Input } from '@yesid/ui/input';
	import { DashboardGrid, Surface } from '@yesid/ui/layout';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import type { DataTableColumn } from '@yesid/ui/table';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { EngineResult, ScheduleDiff } from '#lib/server/engine.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { recordStart } from '#lib/site/frameState.ts';
	import { agencyName, countedUnit, frenchAgency, scheduledClock } from '#lib/site/presenter.ts';
	import { providerDisplayNames } from '#lib/site/providerDisplay.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordDataTable from '#lib/features/record/RecordDataTable.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { choose, recordConnection, tally } from '#lib/features/record/recordText.ts';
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
		short_name?: string | null;
		long_name?: string | null;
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
	const names = $derived(providerDisplayNames(provider, locale, city));
	const agency = $derived(agencyName(names.short, provider));
	const minDate = $derived(recordStart(provider) ?? undefined);
	const maxDate = $derived(provider?.record_through ?? undefined);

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
			const code = route.short_name?.trim() || route.id;
			const name = route.long_name ? display.readName(route.long_name, locale) : '';
			return {
				value: route.id,
				label: name && name !== code ? `${code} ${name}` : code,
				glyph: code,
				search: foldSearchText(`${route.id} ${code} ${name}`),
			};
		}),
	);

	const routeLabels = $derived(
		new Map(
			routes.map((route) => {
				const code = route.short_name?.trim() || route.id;
				const name = route.long_name ? display.readName(route.long_name, locale) : '';
				return [route.id, name && name !== code ? `${code} · ${name}` : code];
			}),
		),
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

	function applySelection(event?: SubmitEvent) {
		event?.preventDefault();
		if (!isIsoDate(beforeInput) || !isIsoDate(afterInput)) return;
		if (beforeInput >= afterInput) {
			orderError = true;
			return;
		}
		orderError = false;
		void goto(
			buildUrl({
				before: beforeInput,
				after: afterInput,
				line: selectedLine,
				direction: selectedLine ? selectedDirection : 'all',
			}),
		);
	}

	function applyPreset(daysBack: number) {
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
		applySelection();
	}

	const csvHref = $derived.by(() => {
		if (!before || !after || before >= after) return null;
		const target = new URL(
			localizeHref('/schedule-changes/record.csv', locale, city),
			page.url.origin,
		);
		target.searchParams.set('provider', city);
		target.searchParams.set('before', before);
		target.searchParams.set('after', after);
		if (line) {
			target.searchParams.set('line', line);
			if (direction) target.searchParams.set('direction', direction);
		}
		return `${target.pathname}${target.search}`;
	});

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

<Surface>
	<RecordScreen>
		<ScreenTitle
			title={t('Schedule changes', 'Changements d’horaire')}
			subtitle={t(
				`Compare published ${agency.name} timetables between any two service dates.`,
				`Comparez les horaires publiés ${frenchAgency(agency).of} entre deux dates de service.`,
			)}
			back={{
				href: localizeHref('/network', locale, city),
				label: t('Network record', 'Bilan du réseau'),
				compactLabel: t('Network', 'Réseau'),
			}}
		/>

		<RecordGroup>
			<RecordCard
				interactive
				title={t('Choose two dates to compare', 'Choisir deux dates à comparer')}
			>
				<form class="grid gap-4" onsubmit={applySelection}>
					<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
						<label class="grid gap-1.5 text-small text-muted-foreground">
							<span>{t('Before date', 'Date avant')}</span>
							<Input
								type="date"
								name="before"
								bind:value={beforeInput}
								min={minDate}
								max={maxDate}
								required
							/>
						</label>
						<label class="grid gap-1.5 text-small text-muted-foreground">
							<span>{t('After date', 'Date après')}</span>
							<Input
								type="date"
								name="after"
								bind:value={afterInput}
								min={minDate}
								max={maxDate}
								required
							/>
						</label>
						<div class="grid gap-1.5 text-small text-muted-foreground">
							<span>{t('Line (optional)', 'Ligne (facultatif)')}</span>
							<Combobox
								searchable
								fold={foldSearchText}
								options={routeOptions}
								bind:value={selectedLine}
								label={t('Filter by line', 'Filtrer par ligne')}
								placeholder={t('Whole network', 'Tout le réseau')}
								emptyLabel={t('No matching lines', 'Aucune ligne correspondante')}
								clearLabel={t('Clear line filter', 'Effacer le filtre de ligne')}
							/>
						</div>
					</div>

					{#if selectedLine}
						<div class="grid gap-1.5">
							<p class="text-small text-muted-foreground">{t('Direction', 'Direction')}</p>
							<SegmentedChoice
								options={directionOptions}
								value={selectedDirection}
								label={t('Direction filter', 'Filtre de direction')}
								variant="fit-row"
								onSelect={(next) => (selectedDirection = next)}
							/>
						</div>
					{/if}

					<div class="flex flex-wrap items-center gap-2">
						<Button type="submit" class="min-h-11">
							{t('Compare timetables', 'Comparer les horaires')}
						</Button>
						<Button type="button" variant="outline" class="min-h-11" onclick={() => applyPreset(7)}>
							{t('1 week earlier', '1 semaine plus tôt')}
						</Button>
						<Button
							type="button"
							variant="outline"
							class="min-h-11"
							onclick={() => applyPreset(28)}
						>
							{t('4 weeks earlier', '4 semaines plus tôt')}
						</Button>
						{#if csvHref}
							<a
								class="inline-flex min-h-11 items-center px-2 text-primary underline"
								href={csvHref}
							>
								{t('Download CSV', 'Télécharger le CSV')}
							</a>
						{/if}
					</div>
					{#if orderError}
						<p role="alert" class="text-small text-muted-foreground">
							{t(
								'Choose a before date earlier than the after date.',
								'Choisissez une date avant antérieure à la date après.',
							)}
						</p>
					{/if}
				</form>
			</RecordCard>
		</RecordGroup>

		{#if before && after && before >= after}
			<RecordGroup>
				<RecordCard title={t('Comparison unavailable', 'Comparaison indisponible')}>
					<p class="text-muted-foreground">
						{t(
							'Choose a before date earlier than the after date to compare published timetables.',
							'Choisissez une date avant antérieure à la date après pour comparer les horaires publiés.',
						)}
					</p>
				</RecordCard>
			</RecordGroup>
		{:else if !before || !after || !diff}
			<RecordGroup>
				<RecordCard title={t('Comparison', 'Comparaison')}>
					<p class="text-muted-foreground">
						<StateMark state="not_measured" {locale} />
						{t(
							'No published record dates are available yet for this network.',
							'Aucune date de bilan publiée n’est encore disponible pour ce réseau.',
						)}
					</p>
				</RecordCard>
			</RecordGroup>
		{:else}
			{#await diff}
				<RecordGroup>
					<RecordCard title={t('Comparison', 'Comparaison')}>
						<RecordPending {locale} shape={{ shape: 'table', rows: 6 }} />
					</RecordCard>
				</RecordGroup>
			{:then result}
				{#if result.kind === 'busy'}
					<RecordGroup>
						<RecordCard title={t('Comparison', 'Comparaison')}>
							<RecordPending {locale} busy shape={{ shape: 'table', rows: 6 }} />
						</RecordCard>
					</RecordGroup>
				{:else if result.kind !== 'answer'}
					<RecordGroup>
						<RecordCard title={t('Comparison', 'Comparaison')}>
							<p>{recordConnection[result.kind][locale]}</p>
						</RecordCard>
					</RecordGroup>
				{:else if result.answer.state !== 'measured' || !result.answer.summary}
					<RecordGroup>
						<RecordCard title={t('Comparison unavailable', 'Comparaison indisponible')}>
							<div class="grid gap-3">
								<p>
									<StateMark state="not_measured" {locale} />
									{t(
										'Both service dates need a validated published timetable before Transit compares them.',
										'Les deux dates de service doivent avoir un horaire publié validé pour être comparées.',
									)}
								</p>
								<ul class="grid gap-1 text-small text-muted-foreground">
									<li>{formatDayReceiptStatus(result.answer.before_day, locale)}</li>
									<li>{formatDayReceiptStatus(result.answer.after_day, locale)}</li>
								</ul>
							</div>
						</RecordCard>
					</RecordGroup>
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
						frequency: `${formatFrequencyPerHour(period.before_frequency, locale)} -> ${formatFrequencyPerHour(period.after_frequency, locale)}`,
					}))}
					{@const lineRows = answer.lines.map((row) => ({
						id: row.route_id,
						label: routeLabels.get(row.route_id) ?? row.route_id,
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
					}))}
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

					<RecordGroup>
						<DashboardGrid gutter={false} minTile="22rem">
							<RecordCard title={t('Timetable summary', 'Résumé de l’horaire')}>
								<div class="grid gap-4">
									<p class="text-small text-muted-foreground">
										{answer.before} ({scheduleDiffDayType(answer.before_day.day_type, locale)}) -> {answer.after}
										({scheduleDiffDayType(answer.after_day.day_type, locale)})
									</p>
									<p class="text-small text-muted-foreground">
										{formatEditionNotice(answer, locale)}
									</p>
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
											detail={`${formatHours(summary.before_hours, locale)} -> ${formatHours(summary.after_hours, locale)}`}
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
								</div>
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
									phone={{ line: (row) => `${row.before} -> ${row.after} · ${row.frequency}` }}
								/>
							</RecordCard>
						</DashboardGrid>
					</RecordGroup>

					<RecordGroup>
						{#if answer.cuts.line}
							<RecordCard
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
										phone={{ line: (row) => `${row.beforeGap} -> ${row.afterGap}` }}
									/>
								{:else}
									<p class="text-muted-foreground">
										{t(
											'No scheduled departures found for this line on either date.',
											'Aucun départ prévu pour cette ligne à ces deux dates.',
										)}
									</p>
								{/if}
							</RecordCard>
						{:else}
							<RecordCard title={t('Changes by line', 'Changements par ligne')}>
								{#if lineRows.length}
									<div class="grid gap-2">
										<p class="text-small text-muted-foreground">
											{t(
												'Ordered by largest change in scheduled trips. Select any line to inspect departure-by-departure headway shifts.',
												'Classé selon le plus grand écart de trajets prévus. Sélectionnez une ligne pour voir chaque départ et son intervalle.',
											)}
										</p>
										<RecordDataTable
											{locale}
											title={t('Schedule changes by line', 'Changements d’horaire par ligne')}
											rowHeader={t('Line', 'Ligne')}
											columns={lineColumns}
											rows={lineRows}
											value="delta"
											pageSize={25}
											scrollMinWidth="32rem"
											phone={{ line: (row) => `${row.status} · ${row.before} -> ${row.after}` }}
										/>
									</div>
								{:else}
									<p class="text-muted-foreground">
										{t(
											'No scheduled lines found on either date.',
											'Aucune ligne prévue à ces deux dates.',
										)}
									</p>
								{/if}
							</RecordCard>
						{/if}
					</RecordGroup>
				{/if}
			{/await}
		{/if}
	</RecordScreen>
</Surface>
