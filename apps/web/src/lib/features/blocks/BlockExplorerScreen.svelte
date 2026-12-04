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
	import type { BlockShifts, EngineResult } from '#lib/server/engine.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { recordStart } from '#lib/site/frameState.ts';
	import { agencyName, frenchAgency, scheduledClock } from '#lib/site/presenter.ts';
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
		formatBlockTrackingBanner,
		formatBlocksReason,
		formatDayType,
		formatDelaySpan,
		formatLayoverSeconds,
		formatTripState,
		isIsoDate,
		shiftIsoDate,
		type BlockLookupMode,
	} from './blocks.ts';

	interface RouteChoice {
		id: string;
		short_name?: string | null;
		long_name?: string | null;
	}

	let {
		city,
		provider,
		date,
		mode,
		block,
		vehicle,
		line,
		invalidSelector = false,
		shifts,
		routes,
		locale,
	}: {
		city: string;
		provider: PublicCity | null | undefined;
		date: string | null;
		mode: BlockLookupMode;
		block: string | null;
		vehicle: string | null;
		line: string | null;
		invalidSelector?: boolean;
		shifts: Promise<EngineResult<BlockShifts>> | EngineResult<BlockShifts> | null;
		routes: readonly RouteChoice[];
		locale: Locale;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const display = transitDisplay();
	const names = $derived(providerDisplayNames(provider, locale, city));
	const agency = $derived(agencyName(names.short, provider));
	const minDate = $derived(recordStart(provider) ?? undefined);
	const maxDate = $derived(provider?.record_through ?? undefined);

	let dateInput = $state(untrack(() => date) ?? '');
	let lookupMode = $state<BlockLookupMode>(untrack(() => mode));
	let selectedLine = $state<string | null>(untrack(() => line));
	let vehicleInput = $state(untrack(() => vehicle) ?? '');
	let blockInput = $state(untrack(() => block) ?? '');

	$effect(() => {
		dateInput = date ?? '';
		lookupMode = mode;
		selectedLine = line;
		vehicleInput = vehicle ?? '';
		blockInput = block ?? '';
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

	const routeShort = $derived(
		new Map(routes.map((route) => [route.id, route.short_name?.trim() || route.id])),
	);

	const modeOptions = $derived([
		{ key: 'line' as const, label: t('Browse by line', 'Parcourir par ligne') },
		{ key: 'vehicle' as const, label: t('By vehicle', 'Par véhicule') },
		{ key: 'block' as const, label: t('By block ID', 'Par bloc') },
	]);

	function buildUrl(
		nextDate: string,
		selector: { block?: string | null; vehicle?: string | null; line?: string | null },
	) {
		const target = new URL(localizeHref('/blocks', locale, city), page.url.origin);
		target.searchParams.set('date', nextDate);
		if (selector.block) target.searchParams.set('block', selector.block);
		else if (selector.vehicle) target.searchParams.set('vehicle', selector.vehicle);
		else if (selector.line) target.searchParams.set('line', selector.line);
		return `${target.pathname}${target.search}`;
	}

	function applySelection(event?: SubmitEvent) {
		event?.preventDefault();
		if (!isIsoDate(dateInput)) return;
		if (lookupMode === 'block' && blockInput.trim()) {
			void goto(buildUrl(dateInput, { block: blockInput.trim() }));
		} else if (lookupMode === 'vehicle' && vehicleInput.trim()) {
			void goto(buildUrl(dateInput, { vehicle: vehicleInput.trim() }));
		} else if (lookupMode === 'line' && selectedLine) {
			void goto(buildUrl(dateInput, { line: selectedLine }));
		}
	}

	const prevDayHref = $derived.by(() => {
		if (!isIsoDate(dateInput)) return null;
		const shifted = shiftIsoDate(dateInput, -1);
		if (minDate && shifted < minDate) return null;
		const selector =
			lookupMode === 'block' && blockInput.trim()
				? { block: blockInput.trim() }
				: lookupMode === 'vehicle' && vehicleInput.trim()
					? { vehicle: vehicleInput.trim() }
					: selectedLine
						? { line: selectedLine }
						: {};
		return buildUrl(shifted, selector);
	});
	const nextDayHref = $derived.by(() => {
		if (!isIsoDate(dateInput)) return null;
		const shifted = shiftIsoDate(dateInput, 1);
		if (maxDate && shifted > maxDate) return null;
		const selector =
			lookupMode === 'block' && blockInput.trim()
				? { block: blockInput.trim() }
				: lookupMode === 'vehicle' && vehicleInput.trim()
					? { vehicle: vehicleInput.trim() }
					: selectedLine
						? { line: selectedLine }
						: {};
		return buildUrl(shifted, selector);
	});

	const csvHref = $derived.by(() => {
		if (!date || (!block && !vehicle && !line)) return null;
		const target = new URL(localizeHref('/blocks/record.csv', locale, city), page.url.origin);
		target.searchParams.set('provider', city);
		target.searchParams.set('date', date);
		if (block) target.searchParams.set('block', block);
		else if (vehicle) target.searchParams.set('vehicle', vehicle);
		else if (line) target.searchParams.set('line', line);
		return `${target.pathname}${target.search}`;
	});

	type CandidateRow = {
		id: string;
		label: string;
		href: string;
		trips: string;
		disrupted: string;
		span: string;
		routes: string;
	};

	type TripRow = {
		id: string;
		label: string;
		line: string;
		block: string;
		vehicle: string;
		state: string;
		delay: string;
		layover: string;
	};

	const candidateColumns = $derived<DataTableColumn<CandidateRow>[]>([
		{ key: 'trips', header: t('Trips', 'Trajets'), numeric: true, cell: candTrips },
		{
			key: 'disrupted',
			header: t('Cancelled / missing', 'Annulés / manquants'),
			numeric: true,
			cell: candDisrupted,
		},
		{
			key: 'span',
			header: t('First and last departure', 'Premier et dernier départ'),
			cell: candSpan,
		},
		{ key: 'routes', header: t('Lines worked', 'Lignes desservies'), cell: candRoutes },
	]);

	const tripColumns = $derived<DataTableColumn<TripRow>[]>([
		{ key: 'line', header: t('Line', 'Ligne'), cell: tripLine },
		{ key: 'block', header: t('Block', 'Bloc'), cell: tripBlock },
		{ key: 'vehicle', header: t('Vehicle', 'Véhicule'), cell: tripVehicle },
		{ key: 'state', header: t('Outcome', 'Issue'), cell: tripState },
		{
			key: 'delay',
			header: t('Start -> end delay', 'Retard début -> fin'),
			numeric: true,
			cell: tripDelay,
		},
		{
			key: 'layover',
			header: t('Layover before', 'Battement avant'),
			numeric: true,
			cell: tripLayover,
		},
	]);
</script>

{#snippet candTrips(row: CandidateRow)}{row.trips}{/snippet}
{#snippet candDisrupted(row: CandidateRow)}{row.disrupted}{/snippet}
{#snippet candSpan(row: CandidateRow)}{row.span}{/snippet}
{#snippet candRoutes(row: CandidateRow)}{row.routes}{/snippet}

{#snippet tripLine(row: TripRow)}{row.line}{/snippet}
{#snippet tripBlock(row: TripRow)}{row.block}{/snippet}
{#snippet tripVehicle(row: TripRow)}{row.vehicle}{/snippet}
{#snippet tripState(row: TripRow)}{row.state}{/snippet}
{#snippet tripDelay(row: TripRow)}{row.delay}{/snippet}
{#snippet tripLayover(row: TripRow)}{row.layover}{/snippet}

<Surface>
	<RecordScreen>
		<ScreenTitle
			title={t('Blocks and vehicle shifts', 'Blocs et quarts de véhicules')}
			subtitle={t(
				`Trace one ${agency.name} vehicle or GTFS block through its daily trip sequence, layovers, delays and mid-day swaps.`,
				`Suivez un véhicule ou un bloc GTFS ${frenchAgency(agency).of} à travers sa séquence quotidienne de trajets, battements, retards et changements de véhicule.`,
			)}
			back={{
				href: localizeHref('/vehicles', locale, city),
				label: t('Vehicles', 'Véhicules'),
				compactLabel: t('Vehicles', 'Véhicules'),
			}}
		/>

		<RecordGroup>
			<RecordCard
				interactive
				title={t(
					'Choose a service date and block, vehicle or line',
					'Choisir une date de service et un bloc, un véhicule ou une ligne',
				)}
			>
				<form class="grid gap-4" onsubmit={applySelection}>
					<input type="hidden" name="provider" value={city} />
					<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
						<label class="grid gap-1.5 text-small text-muted-foreground">
							<span>{t('Service date', 'Date de service')}</span>
							<Input
								type="date"
								name="date"
								bind:value={dateInput}
								min={minDate}
								max={maxDate}
								required
							/>
						</label>
						<div class="grid gap-1.5 text-small text-muted-foreground">
							<span>{t('Lookup by', 'Rechercher par')}</span>
							<SegmentedChoice
								options={modeOptions}
								value={lookupMode}
								label={t('Lookup mode', 'Mode de recherche')}
								variant="fit-row"
								onSelect={(next) => (lookupMode = next)}
							/>
						</div>
						{#if lookupMode === 'line'}
							<div class="grid gap-1.5 text-small text-muted-foreground">
								<span>{t('Line', 'Ligne')}</span>
								<Combobox
									searchable
									name="line"
									fold={foldSearchText}
									options={routeOptions}
									bind:value={selectedLine}
									label={t('Choose a line', 'Choisir une ligne')}
									placeholder={t('Select a line', 'Sélectionner une ligne')}
									emptyLabel={t('No matching lines', 'Aucune ligne correspondante')}
									clearLabel={t('Clear line', 'Effacer la ligne')}
								/>
							</div>
						{:else if lookupMode === 'vehicle'}
							<label class="grid gap-1.5 text-small text-muted-foreground">
								<span>{t('Vehicle number', 'Numéro de véhicule')}</span>
								<Input
									type="text"
									name="vehicle"
									bind:value={vehicleInput}
									placeholder={t('e.g. 4401', 'ex. 4401')}
								/>
							</label>
						{:else}
							<label class="grid gap-1.5 text-small text-muted-foreground">
								<span>{t('GTFS block ID', 'Identifiant de bloc GTFS')}</span>
								<Input
									type="text"
									name="block"
									bind:value={blockInput}
									placeholder={t('Enter block ID', 'Saisir l’identifiant de bloc')}
								/>
							</label>
						{/if}
					</div>

					<div class="flex flex-wrap items-center gap-2">
						<Button type="submit" class="min-h-11">
							{lookupMode === 'line'
								? t('List shifts on line', 'Lister les quarts de la ligne')
								: t('Inspect shift', 'Inspecter le quart')}
						</Button>
						{#if prevDayHref}
							<Button href={prevDayHref} variant="outline" class="min-h-11">
								{t('Previous day', 'Jour précédent')}
							</Button>
						{/if}
						{#if nextDayHref}
							<Button href={nextDayHref} variant="outline" class="min-h-11">
								{t('Next day', 'Jour suivant')}
							</Button>
						{/if}
						{#if csvHref}
							<a
								class="inline-flex min-h-11 items-center px-2 text-primary underline"
								href={csvHref}
							>
								{t('Download CSV', 'Télécharger le CSV')}
							</a>
						{/if}
					</div>
				</form>
			</RecordCard>
		</RecordGroup>

		{#if invalidSelector}
			<RecordGroup>
				<RecordCard title={t('Invalid selection', 'Sélection invalide')}>
					<p role="alert" class="text-muted-foreground">
						{t(
							'Enter a valid line, vehicle number, or block ID (up to 256 characters, no control characters).',
							'Saisissez une ligne, un numéro de véhicule ou un identifiant de bloc valide (256 caractères maximum, sans caractères de contrôle).',
						)}
					</p>
				</RecordCard>
			</RecordGroup>
		{:else if !date || (!block && !vehicle && !line) || !shifts}
			<RecordGroup>
				<RecordCard title={t('How to explore a shift', 'Comment explorer un quart')}>
					<p class="text-muted-foreground">
						{t(
							'Pick a line to list its blocks or vehicles for the day, or enter a vehicle number or GTFS block ID directly.',
							'Choisissez une ligne pour lister ses blocs ou véhicules de la journée, ou saisissez directement un numéro de véhicule ou un identifiant de bloc GTFS.',
						)}
					</p>
				</RecordCard>
			</RecordGroup>
		{:else}
			{#await shifts}
				<RecordGroup>
					<RecordCard title={t('Shift sequence', 'Séquence du quart')}>
						<RecordPending {locale} shape={{ shape: 'table', rows: 6 }} />
					</RecordCard>
				</RecordGroup>
			{:then result}
				{#if result.kind === 'busy'}
					<RecordGroup>
						<RecordCard title={t('Shift sequence', 'Séquence du quart')}>
							<RecordPending {locale} busy shape={{ shape: 'table', rows: 6 }} />
						</RecordCard>
					</RecordGroup>
				{:else if result.kind !== 'answer'}
					<RecordGroup>
						<RecordCard title={t('Shift sequence', 'Séquence du quart')}>
							<p>{recordConnection[result.kind][locale]}</p>
						</RecordCard>
					</RecordGroup>
				{:else if result.answer.state !== 'measured' || !result.answer.summary}
					<RecordGroup>
						<RecordCard title={t('Shift unavailable', 'Quart indisponible')}>
							<p>
								<StateMark
									state={result.answer.state === 'not_published'
										? 'not_published'
										: result.answer.state === 'not_tracked'
											? 'not_tracked'
											: 'not_measured'}
									{locale}
								/>
								{formatBlocksReason(result.answer.reason, locale)}
							</p>
						</RecordCard>
					</RecordGroup>
				{:else if result.answer.state === 'measured' && result.answer.summary}
					{@const answer = result.answer}
					{@const summary = result.answer.summary}
					{@const banner = formatBlockTrackingBanner(answer.block_tracking, locale)}

					{#if answer.mode === 'line'}
						{@const candidateRows = answer.candidates.map((cand) => ({
							id: cand.id,
							label:
								cand.kind === 'block'
									? t(`Block ${cand.id}`, `Bloc ${cand.id}`)
									: t(`Vehicle ${cand.id}`, `Véhicule ${cand.id}`),
							href: buildUrl(
								answer.service_date,
								cand.kind === 'block' ? { block: cand.id } : { vehicle: cand.id },
							),
							trips: tally(cand.trip_count, locale),
							disrupted: `${tally(cand.cancelled_count, locale)} / ${tally(cand.missing_count, locale)}`,
							span:
								cand.first_departure && cand.last_departure
									? `${scheduledClock(cand.first_departure, locale)} -> ${scheduledClock(cand.last_departure, locale)}`
									: t('Unknown', 'Inconnu'),
							routes: cand.routes.map((r) => routeShort.get(r) ?? r).join(', '),
						}))}

						<RecordGroup>
							<RecordCard
								title={t(
									`Shifts on line ${routeShort.get(answer.query) ?? answer.query}`,
									`Quarts sur la ligne ${routeShort.get(answer.query) ?? answer.query}`,
								)}
							>
								<div class="grid gap-4">
									<p class="text-small text-muted-foreground">
										{answer.service_date} ({formatDayType(answer.day_type, locale)}) · {t(
											`${tally(summary.trip_count, locale)} scheduled trips on this line (${tally(summary.cancelled_count, locale)} cancelled, ${tally(summary.missing_count, locale)} missing).`,
											`${tally(summary.trip_count, locale)} trajets prévus sur cette ligne (${tally(summary.cancelled_count, locale)} annulés, ${tally(summary.missing_count, locale)} manquants).`,
										)}
									</p>
									{#if banner}
										<p class="text-small text-muted-foreground">
											<StateMark
												state={answer.block_tracking === 'not_published'
													? 'not_published'
													: 'not_tracked'}
												{locale}
											/>
											{banner}
										</p>
									{/if}
									{#if candidateRows.length}
										<RecordDataTable
											{locale}
											title={t('Shifts working this line', 'Quarts desservant cette ligne')}
											rowHeader={answer.block_tracking === 'published'
												? t('Block', 'Bloc')
												: t('Vehicle', 'Véhicule')}
											columns={candidateColumns}
											rows={candidateRows}
											value="trips"
											pageSize={25}
											scrollMinWidth="32rem"
											phone={{ line: (row) => `${row.span} · ${row.routes}` }}
										/>
									{:else}
										<p class="text-muted-foreground">
											{t(
												'No blocks or vehicles with confirmed trips were found on this line on this date.',
												'Aucun bloc ni véhicule avec trajets confirmés trouvé sur cette ligne à cette date.',
											)}
										</p>
									{/if}
								</div>
							</RecordCard>
						</RecordGroup>
					{:else}
						{@const tripRows = answer.trips.map((trip) => ({
							id: trip.trip_id,
							label:
								trip.scheduled_start && trip.scheduled_end
									? `${scheduledClock(trip.scheduled_start, locale)} -> ${scheduledClock(trip.scheduled_end, locale)}`
									: trip.trip_id,
							line: trip.route_id
								? (routeShort.get(trip.route_id) ?? trip.route_id)
								: t('Unknown', 'Inconnu'),
							block:
								trip.block_id ??
								(answer.block_tracking === 'not_tracked'
									? t('Not tracked', 'Non suivi')
									: t('Not published', 'Non publié')),
							vehicle: trip.vehicle_id
								? trip.swapped_from_vehicle
									? t(
											`${trip.vehicle_id} (swap from ${trip.swapped_from_vehicle})`,
											`${trip.vehicle_id} (relève de ${trip.swapped_from_vehicle})`,
										)
									: trip.vehicle_id
								: t('None reported', 'Aucun signalé'),
							state: formatTripState(trip.state, locale),
							delay: formatDelaySpan(trip.first_delay_seconds, trip.last_delay_seconds, locale),
							layover: formatLayoverSeconds(trip.scheduled_layover_seconds, locale),
						}))}

						<RecordGroup>
							<DashboardGrid gutter={false} minTile="22rem">
								<RecordCard title={t('Shift summary', 'Résumé du quart')}>
									<div class="grid gap-4">
										<p class="text-small text-muted-foreground">
											{answer.service_date} ({formatDayType(answer.day_type, locale)}) · {answer.mode ===
											'block'
												? t(`Block ${answer.query}`, `Bloc ${answer.query}`)
												: t(`Vehicle ${answer.query}`, `Véhicule ${answer.query}`)}
										</p>
										{#if banner}
											<p class="text-small text-muted-foreground">
												<StateMark
													state={answer.block_tracking === 'not_published'
														? 'not_published'
														: 'not_tracked'}
													{locale}
												/>
												{banner}
											</p>
										{/if}
										{#if summary.graph_truncated}
											<p class="text-small text-muted-foreground">
												{t(
													'The swap graph reached the display limit and shows the nearest connected blocks and vehicles.',
													'Le graphe de relèves a atteint la limite d’affichage et montre les blocs et véhicules les plus proches.',
												)}
											</p>
										{/if}
										<FactList>
											<FactRow
												label={t('Trips in shift sequence', 'Trajets dans la séquence')}
												emphasis
											>
												{tally(summary.trip_count, locale)}
											</FactRow>
											<FactRow
												label={t('Ran / cancelled / missing', 'Effectués / annulés / manquants')}
											>
												{`${tally(summary.ran_count, locale)} / ${tally(summary.cancelled_count, locale)} / ${tally(summary.missing_count, locale)}`}
											</FactRow>
											<FactRow label={t('Connected blocks', 'Blocs reliés')}>
												{tally(summary.block_count, locale)}
											</FactRow>
											<FactRow label={t('Vehicles involved', 'Véhicules impliqués')}>
												{tally(summary.vehicle_count, locale)}
											</FactRow>
											<FactRow
												label={t('Mid-block vehicle swaps', 'Changements de véhicule en bloc')}
											>
												{tally(summary.swap_count, locale)}
											</FactRow>
											<FactRow label={t('Lines touched', 'Lignes desservies')}>
												{summary.routes_touched.map((r) => routeShort.get(r) ?? r).join(', ') ||
													t('None', 'Aucune')}
											</FactRow>
										</FactList>
									</div>
								</RecordCard>

								<RecordCard title={t('Connected blocks and vehicles', 'Blocs et véhicules reliés')}>
									<div class="grid gap-3">
										{#if answer.blocks.length}
											<div class="grid gap-1.5">
												<p class="text-small text-muted-foreground">{t('Blocks', 'Blocs')}</p>
												<div class="flex flex-wrap gap-2">
													{#each answer.blocks as blk (blk.block_id)}
														<a
															class="inline-flex min-h-11 items-center px-2 text-primary underline"
															href={buildUrl(answer.service_date, { block: blk.block_id })}
														>
															{t(`Block ${blk.block_id}`, `Bloc ${blk.block_id}`)} ({tally(
																blk.trip_count,
																locale,
															)})
														</a>
													{/each}
												</div>
											</div>
										{/if}
										{#if answer.vehicles.length}
											<div class="grid gap-1.5">
												<p class="text-small text-muted-foreground">{t('Vehicles', 'Véhicules')}</p>
												<div class="flex flex-wrap gap-2">
													{#each answer.vehicles as veh (veh.vehicle_id)}
														<a
															class="inline-flex min-h-11 items-center px-2 text-primary underline"
															href={localizeHref(
																`/vehicle/${encodeURIComponent(veh.vehicle_id)}`,
																locale,
																city,
															)}
														>
															{t(`Vehicle ${veh.vehicle_id}`, `Véhicule ${veh.vehicle_id}`)} ({tally(
																veh.trip_count,
																locale,
															)})
														</a>
													{/each}
												</div>
											</div>
										{/if}
									</div>
								</RecordCard>
							</DashboardGrid>
						</RecordGroup>

						<RecordGroup>
							<RecordCard
								title={t('Chronological trip sequence', 'Séquence chronologique des trajets')}
							>
								<RecordDataTable
									{locale}
									title={t('Chronological shift trips', 'Trajets du quart')}
									rowHeader={t('Scheduled window', 'Horaire prévu')}
									columns={tripColumns}
									rows={tripRows}
									value="state"
									pageSize={30}
									scrollMinWidth="40rem"
									phone={{ line: (row) => `${row.line} · ${row.vehicle} · ${row.delay}` }}
								/>
							</RecordCard>
						</RecordGroup>
					{/if}
				{/if}
			{/await}
		{/if}
	</RecordScreen>
</Surface>
