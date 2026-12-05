<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import {
		ChartAxis,
		ChartDetails,
		ChartFrame,
		ChartLegend,
		ChartLineSeries,
	} from '@yesid/ui/chart';
	import { Field, Input } from '@yesid/ui/input';
	import { DashboardGrid, Surface, type SurfaceRailContext } from '@yesid/ui/layout';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import type { DataTableColumn } from '@yesid/ui/table';
	import ChartPlotTargets from '#lib/components/dataviz/chart/ChartPlotTargets.svelte';
	import { railCardStyle } from '#lib/components/shell/railCard.ts';
	import {
		frameSurfaceRailContext,
		type RegisterFrameSurfaceRail,
	} from '#lib/components/shell/shellContext.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { EngineResult, FleetSupply } from '#lib/server/engine.ts';
	import { recordStart } from '#lib/site/frameState.ts';
	import {
		agencyName,
		dateRange,
		frenchAgency,
		recordCitation,
		recordStamp,
	} from '#lib/site/presenter.ts';
	import { providerDisplayNames } from '#lib/site/providerDisplay.ts';
	import { overviewCopy } from '#lib/features/home/overviewRecord.copy.ts';
	import AboutFigures from '#lib/features/record/AboutFigures.svelte';
	import CiteBlock from '#lib/features/record/CiteBlock.svelte';
	import RecordActionGroup from '#lib/features/record/RecordActionGroup.svelte';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordChartToggle from '#lib/features/record/charts/RecordChartToggle.svelte';
	import RecordDataTable from '#lib/features/record/RecordDataTable.svelte';
	import RecordEvidenceLine from '#lib/features/record/RecordEvidenceLine.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import RecordPending from '#lib/features/record/RecordPending.svelte';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordUnavailable from '#lib/features/record/RecordUnavailable.svelte';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { choose, tally } from '#lib/features/record/recordText.ts';
	import { recordCsvHref } from '#lib/features/record/recordLinks.ts';
	import {
		fleetSupplyChart,
		formatConcurrency,
		formatCoveragePercent,
		formatDayType,
		formatFleetHours,
		formatFleetSupplyReason,
		formatSignedGap,
		formatSlotClock,
		formatSupplyRatio,
		isIsoDate,
		shiftIsoDate,
	} from './fleetSupply.ts';

	let {
		city,
		provider,
		date,
		step,
		supply,
		locale,
	}: {
		city: string;
		provider: PublicCity | null | undefined;
		date: string | null;
		step: 15 | 60;
		supply: Promise<EngineResult<FleetSupply>> | EngineResult<FleetSupply> | null;
		locale: Locale;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const about = $derived(overviewCopy[locale]);
	const names = $derived(providerDisplayNames(provider, locale, city));
	const agency = $derived(agencyName(names.short, provider));
	const minDate = $derived(recordStart(provider) ?? undefined);
	const maxDate = $derived(provider?.record_through ?? undefined);
	const stamp = $derived(
		date
			? { kind: 'record' as const, label: recordStamp({ from: date, to: date }, locale) }
			: undefined,
	);
	const methodHref = $derived(localizeHref('/metrics', locale, city));
	const register = getContext<RegisterFrameSurfaceRail | undefined>(frameSurfaceRailContext);
	const railSummary = $derived(date ? `${date}${step === 15 ? ' · 15 min' : ''}` : undefined);
	$effect(() => untrack(() => register?.(controls, () => railSummary)));

	let dateInput = $state(untrack(() => date) ?? '');
	let selectedStep = $state<'60' | '15'>(untrack(() => (step === 15 ? '15' : '60')));
	let showTable = $state(false);

	$effect(() => {
		dateInput = date ?? '';
		selectedStep = step === 15 ? '15' : '60';
	});

	const stepOptions = $derived([
		{ key: '60' as const, label: t('Hourly', 'Par heure') },
		{ key: '15' as const, label: t('15 min', '15 min') },
	]);

	function buildUrl(nextDate: string, nextStep: '60' | '15') {
		const target = new URL(localizeHref('/fleet-supply', locale, city), page.url.origin);
		target.searchParams.set('date', nextDate);
		if (nextStep === '15') target.searchParams.set('step', '15');
		return `${target.pathname}${target.search}`;
	}

	function applySelection(event?: SubmitEvent, context?: SurfaceRailContext) {
		event?.preventDefault();
		if (!isIsoDate(dateInput)) return;
		context?.closeSheet();
		void goto(buildUrl(dateInput, selectedStep));
	}

	function stepDay(delta: number, context?: SurfaceRailContext) {
		const anchor = isIsoDate(dateInput) ? dateInput : (maxDate ?? '');
		if (!isIsoDate(anchor)) return;
		const shifted = shiftIsoDate(anchor, delta);
		if (minDate && shifted < minDate) return;
		if (maxDate && shifted > maxDate) return;
		dateInput = shifted;
		applySelection(undefined, context);
	}

	const shareHref = $derived(
		date ? new URL(buildUrl(date, step === 15 ? '15' : '60'), page.url.origin).href : page.url.href,
	);

	const canStepBack = $derived(
		isIsoDate(dateInput) && (!minDate || shiftIsoDate(dateInput, -1) >= minDate),
	);
	const canStepForward = $derived(
		isIsoDate(dateInput) && (!maxDate || shiftIsoDate(dateInput, 1) <= maxDate),
	);

	const csvHref = $derived(
		date
			? recordCsvHref(
					'/fleet-supply',
					locale,
					city,
					{ date, step: step === 15 ? '15' : undefined },
					page.url.origin,
				)
			: null,
	);

	type SlotRow = {
		id: string;
		label: string;
		scheduled: string;
		active: string;
		outOfService: string;
		gap: string;
		ratio: string;
		cancelled: string;
		missing: string;
		coverage: string;
	};

	const slotColumns = $derived<DataTableColumn<SlotRow>[]>([
		{ key: 'scheduled', header: t('Scheduled', 'Prévus'), numeric: true, cell: slotScheduled },
		{ key: 'active', header: t('In service', 'En service'), numeric: true, cell: slotActive },
		{ key: 'gap', header: t('Gap', 'Écart'), numeric: true, cell: slotGap },
		{ key: 'ratio', header: t('Ratio', 'Ratio'), numeric: true, cell: slotRatio },
		{
			key: 'outOfService',
			header: t('Out of service', 'Hors service'),
			numeric: true,
			cell: slotOut,
		},
		{ key: 'cancelled', header: t('Cancelled', 'Annulés'), numeric: true, cell: slotCancelled },
		{ key: 'missing', header: t('Missing', 'Manquants'), numeric: true, cell: slotMissing },
		{ key: 'coverage', header: t('Capture', 'Capture'), numeric: true, cell: slotCoverage },
	]);
</script>

{#snippet slotScheduled(row: SlotRow)}{row.scheduled}{/snippet}
{#snippet slotActive(row: SlotRow)}{row.active}{/snippet}
{#snippet slotGap(row: SlotRow)}{row.gap}{/snippet}
{#snippet slotRatio(row: SlotRow)}{row.ratio}{/snippet}
{#snippet slotOut(row: SlotRow)}{row.outOfService}{/snippet}
{#snippet slotCancelled(row: SlotRow)}{row.cancelled}{/snippet}
{#snippet slotMissing(row: SlotRow)}{row.missing}{/snippet}
{#snippet slotCoverage(row: SlotRow)}{row.coverage}{/snippet}

{#snippet dateControls(context?: SurfaceRailContext)}
	<form class="grid w-full min-w-0 gap-3" onsubmit={(event) => applySelection(event, context)}>
		<input type="hidden" name="provider" value={city} />
		{#if selectedStep === '15'}
			<input type="hidden" name="step" value="15" />
		{/if}
		<Field label={t('Date', 'Date')}>
			{#snippet children({ id })}
				<Input
					{id}
					type="date"
					name="date"
					bind:value={dateInput}
					min={minDate}
					max={maxDate}
					required
				/>
			{/snippet}
		</Field>
		<Button type="submit" size="cta-sm" wrap class="w-full">
			{t('Show fleet supply', 'Afficher l’offre')}
		</Button>
		<div class="grid grid-cols-2 gap-2">
			<Button
				type="button"
				variant="outline"
				size="cta-sm"
				wrap
				class="w-full"
				disabled={!canStepBack}
				onclick={() => stepDay(-1, context)}
			>
				{t('Previous', 'Précédent')}
			</Button>
			<Button
				type="button"
				variant="outline"
				size="cta-sm"
				wrap
				class="w-full"
				disabled={!canStepForward}
				onclick={() => stepDay(1, context)}
			>
				{t('Next', 'Suivant')}
			</Button>
		</div>
	</form>
{/snippet}

{#snippet stepControl(context?: SurfaceRailContext)}
	<SegmentedChoice
		options={stepOptions}
		value={selectedStep}
		label={t('Time bucket', 'Granularité')}
		variant="fit-row"
		onSelect={(next) => {
			selectedStep = next;
			context?.closeSheet();
			if (isIsoDate(dateInput)) void goto(buildUrl(dateInput, next));
		}}
	/>
{/snippet}

{#snippet controls(context: SurfaceRailContext)}
	<RailCard
		label={t('Service day', 'Journée')}
		summary={dateInput || undefined}
		persistKey="transit:rail-service-day"
		style={railCardStyle}
	>
		{@render dateControls(context)}
	</RailCard>
	<RailCard
		label={t('Time bucket', 'Granularité')}
		summary={stepOptions.find((option) => option.key === selectedStep)?.label}
		persistKey="transit:rail-time-bucket"
		style={railCardStyle}
	>
		{@render stepControl(context)}
	</RailCard>
{/snippet}

{#snippet citation()}
	{#if date}
		<CiteBlock
			{locale}
			text={recordCitation({
				subject: t('Fleet supply vs. schedule', 'Offre de véhicules et horaire prévu'),
				section: step === 15 ? t('15-minute slots', 'Plages de 15 min') : t('Hourly', 'Par heure'),
				period: { from: date, to: date },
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
					label: t('Fleet supply CSV', 'Offre de véhicules (CSV)'),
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
				title={t('Fleet supply vs. schedule', 'Offre de véhicules et horaire prévu')}
				subtitle={names.operatorCity}
			/>

			<div class="grid min-w-0 grid-cols-1 gap-(--space-card-gap)" data-slot="screen-content">
				{#if !register}
					<RecordCard
						interactive
						title={t(
							'Choose a service date and resolution',
							'Choisir une date de service et une granularité',
						)}
					>
						<div class="grid gap-4">
							{@render dateControls()}
							{@render stepControl()}
						</div>
					</RecordCard>
				{/if}

				{#if !date || !supply}
					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={null}
							state="not_measured"
							sentence={t(
								'No published service dates are available yet for this network.',
								'Aucune date de service publiée n’est encore disponible pour ce réseau.',
							)}
						/>
					</div>
				{:else}
					{#await supply}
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
									state={result.answer.state === 'not_tracked' ? 'not_tracked' : 'not_measured'}
									sentence={formatFleetSupplyReason(result.answer.reason, locale)}
									time={stamp}
								/>
							</div>
						{:else if result.answer.state === 'measured' && result.answer.summary}
							{@const answer = result.answer}
							{@const summary = result.answer.summary}
							{@const chart = fleetSupplyChart(answer, locale)}
							{@const chartTitle = t(
								'Active vehicles in service vs. scheduled trips',
								'Véhicules actifs en service vs trajets prévus',
							)}
							{@const slotRows = answer.slots.map((slot) => ({
								id: slot.slot,
								label: formatSlotClock(slot.slot, locale),
								scheduled: formatConcurrency(slot.scheduled_trips_active, locale),
								active: formatConcurrency(
									slot.state === 'measured' ? slot.vehicles_in_service : null,
									locale,
								),
								outOfService: formatConcurrency(
									slot.state === 'measured' ? slot.vehicles_out_of_service : null,
									locale,
								),
								gap: formatSignedGap(slot.supply_gap, locale),
								ratio: formatSupplyRatio(slot.supply_ratio, locale),
								cancelled: formatConcurrency(slot.trips_cancelled_active, locale),
								missing: formatConcurrency(slot.trips_missing_active, locale),
								coverage: formatCoveragePercent(slot.capture_coverage, locale),
							}))}

							<div data-slot="screen-answer">
								<RecordAnswer
									{locale}
									value={formatConcurrency(summary.peak_vehicles_in_service, locale)}
									sentence={t(
										`peak active ${agency.name} vehicles reporting on scheduled trips, compared with ${formatConcurrency(summary.peak_scheduled_trips, locale)} scheduled live-tracked trips at peak.`,
										`véhicules actifs ${frenchAgency(agency).of} en pointe sur des trajets prévus, face à ${formatConcurrency(summary.peak_scheduled_trips, locale)} trajets prévus suivis en pointe.`,
									)}
									time={stamp}
									evidence={{
										sample: t(
											`${tally(summary.distinct_vehicles_in_service, locale)} distinct vehicles`,
											`${tally(summary.distinct_vehicles_in_service, locale)} véhicules distincts`,
										),
										coverage: t(
											`${summary.measured_slots} of ${summary.total_slots} slots measured (${formatCoveragePercent(summary.capture_coverage_share, locale)} capture).`,
											`${summary.measured_slots} plages sur ${summary.total_slots} mesurées (capture de ${formatCoveragePercent(summary.capture_coverage_share, locale)}).`,
										),
									}}
									actions={csvHref ? recordActions : undefined}
								/>
							</div>

							<DashboardGrid gutter={false} minTile="24rem" class="items-start">
								<RecordCard title={t('Daily fleet summary', 'Résumé de la flotte')}>
									<FactList>
										<FactRow
											label={t('Peak active vehicles', 'Pointe de véhicules actifs')}
											emphasis
											detail={summary.peak_vehicles_slot
												? t(
														`Mean concurrent vehicles at ${formatSlotClock(summary.peak_vehicles_slot, locale)}`,
														`Moyenne simultanée à ${formatSlotClock(summary.peak_vehicles_slot, locale)}`,
													)
												: undefined}
										>
											{formatConcurrency(summary.peak_vehicles_in_service, locale)}
										</FactRow>
										<FactRow
											label={t('Peak scheduled trips', 'Pointe de trajets prévus')}
											detail={summary.peak_scheduled_slot
												? t(
														`Mean concurrent live-tracked trips at ${formatSlotClock(summary.peak_scheduled_slot, locale)}`,
														`Moyenne simultanée (lignes suivies) à ${formatSlotClock(summary.peak_scheduled_slot, locale)}`,
													)
												: undefined}
										>
											{formatConcurrency(summary.peak_scheduled_trips, locale)}
										</FactRow>
										<FactRow
											label={t('Largest supply deficit', 'Plus grand déficit d’offre')}
											detail={summary.worst_deficit_slot
												? t(
														`At ${formatSlotClock(summary.worst_deficit_slot, locale)}`,
														`À ${formatSlotClock(summary.worst_deficit_slot, locale)}`,
													)
												: t(
														'No measured slot fell below scheduled concurrency',
														'Aucune plage mesurée sous l’horaire prévu',
													)}
										>
											{summary.worst_deficit === null
												? t('None', 'Aucun')
												: formatSignedGap(summary.worst_deficit, locale)}
										</FactRow>
										<FactRow
											label={t('Distinct vehicles in service', 'Véhicules distincts en service')}
											detail={t(
												`${tally(summary.distinct_vehicles_out_of_service, locale)} only seen out of service`,
												`${tally(summary.distinct_vehicles_out_of_service, locale)} vus seulement hors service`,
											)}
										>
											{tally(summary.distinct_vehicles_in_service, locale)}
										</FactRow>
										<FactRow
											label={t(
												'Vehicle-hours vs. scheduled hours',
												'Heures-véhicules vs heures prévues',
											)}
											detail={t(
												`Scheduled live-tracked: ${formatFleetHours(summary.scheduled_hours, locale)}`,
												`Prévues (suivies)\u00a0: ${formatFleetHours(summary.scheduled_hours, locale)}`,
											)}
										>
											{formatFleetHours(summary.observed_vehicle_hours, locale)}
										</FactRow>
									</FactList>
									{#snippet evidence()}
										<RecordEvidenceLine
											versions=""
											{locale}
											sample={`${answer.service_date} (${formatDayType(answer.day_type, locale)}) · ${t(
												`Mean capture coverage ${formatCoveragePercent(summary.capture_coverage_share, locale)}. ${summary.measured_slots} of ${summary.total_slots} slots measured.`,
												`Couverture de capture moyenne de ${formatCoveragePercent(summary.capture_coverage_share, locale)}. ${summary.measured_slots} plages sur ${summary.total_slots} mesurées.`,
											)}`}
										/>
									{/snippet}
								</RecordCard>

								<RecordCard title={t('Scheduled trip outcomes', 'Issue des trajets prévus')}>
									<FactList>
										<FactRow
											label={t('Scheduled (live-tracked)', 'Prévus (lignes suivies)')}
											emphasis
										>
											{tally(summary.scheduled_live_trips, locale)}
										</FactRow>
										<FactRow label={t('Ran', 'Effectués')}>
											{tally(summary.trips_ran, locale)}
										</FactRow>
										<FactRow label={t('Cancelled', 'Annulés')}>
											{tally(summary.trips_cancelled, locale)}
										</FactRow>
										<FactRow label={t('Missing', 'Manquants')}>
											{tally(summary.trips_missing, locale)}
										</FactRow>
										<FactRow label={t('Unconfirmed', 'Non confirmés')}>
											{tally(summary.trips_unconfirmed, locale)}
										</FactRow>
										<FactRow label={t('Not measured', 'Non mesurés')}>
											{tally(summary.trips_not_measured, locale)}
										</FactRow>
										<FactRow
											label={t(
												'Excluded: lines without live data',
												'Exclus\u00a0: lignes sans données en direct',
											)}
										>
											{tally(summary.scheduled_no_live_data_trips, locale)}
										</FactRow>
									</FactList>
									{#snippet evidence()}
										<RecordEvidenceLine
											versions=""
											{locale}
											sample={t(
												'Each slot compares time-weighted mean concurrent vehicles on scheduled trips against time-weighted mean scheduled live-tracked trips. Lines without live feeds and unscheduled extra trips are excluded.',
												'Chaque plage compare la moyenne pondérée de véhicules simultanés en trajet prévu avec celle des trajets prévus sur lignes suivies. Les lignes sans suivi en direct et les trajets ajoutés hors horaire sont exclus.',
											)}
										/>
									{/snippet}
								</RecordCard>
							</DashboardGrid>

							<RecordCard interactive title={chartTitle}>
								{#snippet toggle()}
									<RecordChartToggle
										bind:table={showTable}
										controls="fleet-supply-chart"
										{locale}
									/>
								{/snippet}
								<div id="fleet-supply-chart" class="grid gap-4">
									{#if summary.unmeasured_slots > 0}
										<p class="text-small text-muted-foreground">
											<StateMark state="not_measured" {locale} />
											{t(
												`${summary.unmeasured_slots} of ${summary.total_slots} time slots fell below ${formatCoveragePercent(answer.evidence.min_slot_coverage_share, locale)} vehicle-position capture coverage and are left unmeasured instead of counted as zero.`,
												`${summary.unmeasured_slots} plages sur ${summary.total_slots} avaient une couverture de capture inférieure à ${formatCoveragePercent(answer.evidence.min_slot_coverage_share, locale)} et restent non mesurées au lieu d’être comptées comme zéro.`,
											)}
										</p>
									{/if}

									{#if showTable}
										<RecordDataTable
											{locale}
											title={chartTitle}
											rowHeader={t('Time slot', 'Plage horaire')}
											columns={slotColumns}
											rows={slotRows}
											value="active"
											pageSize={step === 15 ? 24 : undefined}
											scrollMinWidth="38rem"
											phone={{ line: (row) => `${row.active} / ${row.scheduled} · ${row.gap}` }}
										/>
									{:else}
										<ChartDetails label={chartTitle} readings={chart.details}>
											<ChartFrame
												class="sm:min-h-80"
												label={chartTitle}
												xDomain={chart.xDomain}
												yDomain={chart.yDomain}
											>
												{#snippet children(plot)}
													<ChartAxis {plot} axis="x" ticks={chart.xTicks} />
													<ChartAxis {plot} axis="y" ticks={chart.yTicks} />
													<ChartLineSeries {plot} points={chart.scheduledPoints} reference />
													<ChartLineSeries {plot} points={chart.activePoints} />
													<ChartPlotTargets {plot} positions={chart.positions} />
												{/snippet}
												{#snippet legend()}
													<ChartLegend
														label={chartTitle}
														items={[
															{
																kind: 'line',
																label: t(
																	'Active vehicles in service',
																	'Véhicules actifs en service',
																),
															},
															{
																kind: 'reference',
																label: t(
																	'Scheduled trips (live-tracked)',
																	'Trajets prévus (suivis)',
																),
															},
														]}
													/>
												{/snippet}
											</ChartFrame>
										</ChartDetails>
									{/if}
								</div>
							</RecordCard>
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
						key: 'date',
						label: about.period,
						text: date ? dateRange({ from: date, to: date }, locale) : null,
					},
					{
						key: 'counted',
						label: about.counted,
						text: t(
							'Time-weighted concurrent vehicles on scheduled trips vs. scheduled live-tracked trips.',
							'Moyenne pondérée des véhicules simultanés en trajet prévu face aux trajets prévus suivis.',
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
