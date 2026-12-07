<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { RoutePlate, SegmentedChoice } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Combobox, type ComboboxOption } from '@yesid/ui/combobox';
	import { StateNotice } from '@yesid/ui/feedback';
	import { Field, Input } from '@yesid/ui/input';
	import { DashboardGrid, type SurfaceRailContext } from '@yesid/ui/layout';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import type { DataTableColumn } from '@yesid/ui/table';
	import { railCardStyle } from '#lib/components/shell/railCard.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import {
		blocksHref,
		routeChoiceOptions,
		stepIsoDate,
		strictIsoDate,
		type BlockLookupMode,
		type RouteChoice,
	} from '#lib/record/selection.ts';
	import type { PublicCity } from '#lib/schemas/providers.ts';
	import type { BlockShifts, EngineResult } from '#lib/server/engine.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { recordStart } from '#lib/site/frameState.ts';
	import { recordCitation, scheduledClock } from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import CiteBlock from '#lib/features/record/CiteBlock.svelte';
	import RecordActionGroup from '#lib/features/record/RecordActionGroup.svelte';
	import RecordAnswer from '#lib/features/record/RecordAnswer.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import RecordDataTable from '#lib/features/record/RecordDataTable.svelte';
	import RecordEvidenceLine from '#lib/features/record/RecordEvidenceLine.svelte';
	import RecordOutcome from '#lib/features/record/RecordOutcome.svelte';
	import RecordToolScreen from '#lib/features/record/RecordToolScreen.svelte';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { choose, tally } from '#lib/features/record/recordText.ts';
	import { recordCsvHref } from '#lib/features/record/recordLinks.ts';
	import {
		formatBlockTrackingBanner,
		formatBlocksReason,
		formatDayType,
		formatDelaySpan,
		formatLayoverSeconds,
		formatTripState,
	} from './blocks.ts';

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
		routeChoiceOptions(routes, display.readName, locale),
	);

	const routeShort = $derived(
		new Map(routes.map((route) => [route.id, route.short?.trim() || route.id])),
	);

	const modeOptions = $derived([
		{ key: 'line' as const, label: t('Line', 'Ligne') },
		{ key: 'vehicle' as const, label: t('Vehicle', 'Véhicule') },
		{ key: 'block' as const, label: t('Block', 'Bloc') },
	]);

	const railSummary = $derived.by(() => {
		const target = block
			? t(`Block ${block}`, `Bloc ${block}`)
			: vehicle
				? `#${vehicle}`
				: line
					? t(`Line ${routeShort.get(line) ?? line}`, `Ligne ${routeShort.get(line) ?? line}`)
					: null;
		return [date, target].filter(Boolean).join(' · ') || undefined;
	});

	function buildUrl(
		nextDate: string,
		selector: { block?: string | null; vehicle?: string | null; line?: string | null },
	) {
		return blocksHref({ date: nextDate, ...selector }, { locale, city, origin: page.url.origin });
	}

	function applySelection(event?: SubmitEvent, context?: SurfaceRailContext) {
		event?.preventDefault();
		if (!strictIsoDate(dateInput)) return;
		if (lookupMode === 'block' && blockInput.trim()) {
			context?.closeSheet();
			void goto(buildUrl(dateInput, { block: blockInput.trim() }));
		} else if (lookupMode === 'vehicle' && vehicleInput.trim()) {
			context?.closeSheet();
			void goto(buildUrl(dateInput, { vehicle: vehicleInput.trim() }));
		} else if (lookupMode === 'line' && selectedLine) {
			context?.closeSheet();
			void goto(buildUrl(dateInput, { line: selectedLine }));
		}
	}

	const shareHref = $derived(
		date && (block || vehicle || line)
			? new URL(buildUrl(date, { block, vehicle, line }), page.url.origin).href
			: page.url.href,
	);

	const activeSelector = $derived(
		lookupMode === 'block' && blockInput.trim()
			? { block: blockInput.trim() }
			: lookupMode === 'vehicle' && vehicleInput.trim()
				? { vehicle: vehicleInput.trim() }
				: selectedLine
					? { line: selectedLine }
					: {},
	);

	const prevDayHref = $derived.by(() => {
		const shifted = stepIsoDate(dateInput, -1, { min: minDate });
		return shifted ? buildUrl(shifted, activeSelector) : null;
	});
	const nextDayHref = $derived.by(() => {
		const shifted = stepIsoDate(dateInput, 1, { max: maxDate });
		return shifted ? buildUrl(shifted, activeSelector) : null;
	});

	const csvHref = $derived(
		date && (block || vehicle || line)
			? recordCsvHref(
					'/blocks',
					locale,
					city,
					{
						date,
						block: block ?? undefined,
						vehicle: !block ? (vehicle ?? undefined) : undefined,
						line: !block && !vehicle ? (line ?? undefined) : undefined,
					},
					page.url.origin,
				)
			: null,
	);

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
		lineCode: string | null;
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
			header: t('Start → end delay', 'Retard début → fin'),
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

{#snippet tripLine(row: TripRow)}
	{#if row.lineCode}<RoutePlate code={row.lineCode} />{:else}{row.line}{/if}
{/snippet}
{#snippet tripBlock(row: TripRow)}{row.block}{/snippet}
{#snippet tripVehicle(row: TripRow)}{row.vehicle}{/snippet}
{#snippet tripState(row: TripRow)}{row.state}{/snippet}
{#snippet tripDelay(row: TripRow)}{row.delay}{/snippet}
{#snippet tripLayover(row: TripRow)}{row.layover}{/snippet}

{#snippet controlForm(context?: SurfaceRailContext)}
	<form class="grid w-full min-w-0 gap-3" onsubmit={(event) => applySelection(event, context)}>
		<input type="hidden" name="provider" value={city} />
		<Field label={t('Service date', 'Date de service')}>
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
		<div class="grid min-w-0 gap-1.5">
			<p aria-hidden="true" class="text-small font-medium text-foreground">
				{t('Lookup by', 'Rechercher par')}
			</p>
			<SegmentedChoice
				options={modeOptions}
				value={lookupMode}
				label={t('Lookup mode', 'Mode de recherche')}
				variant="fit-row"
				onSelect={(next) => (lookupMode = next)}
			/>
		</div>
		{#if lookupMode === 'line'}
			<div class="grid min-w-0 gap-1.5">
				<p aria-hidden="true" class="text-small font-medium text-foreground">
					{t('Line', 'Ligne')}
				</p>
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
			<Field label={t('Vehicle number', 'Numéro de véhicule')}>
				{#snippet children({ id })}
					<Input
						{id}
						type="text"
						name="vehicle"
						bind:value={vehicleInput}
						placeholder={t('e.g. 4401', 'ex. 4401')}
					/>
				{/snippet}
			</Field>
		{:else}
			<Field label={t('Block', 'Bloc de service')}>
				{#snippet children({ id })}
					<Input
						{id}
						type="text"
						name="block"
						bind:value={blockInput}
						placeholder={t('Block name in the timetable', 'Nom du bloc dans l’horaire')}
					/>
				{/snippet}
			</Field>
		{/if}
		<Button type="submit" size="cta-sm" wrap class="w-full">
			{lookupMode === 'line'
				? t('List shifts', 'Lister les quarts')
				: t('Inspect shift', 'Inspecter le quart')}
		</Button>
		{#if prevDayHref || nextDayHref}
			<div class="grid grid-cols-2 gap-2">
				<Button
					href={prevDayHref ?? undefined}
					disabled={!prevDayHref}
					variant="outline"
					size="cta-sm"
					wrap
					class="w-full"
					onclick={() => context?.closeSheet()}
				>
					{t('Previous', 'Précédent')}
				</Button>
				<Button
					href={nextDayHref ?? undefined}
					disabled={!nextDayHref}
					variant="outline"
					size="cta-sm"
					wrap
					class="w-full"
					onclick={() => context?.closeSheet()}
				>
					{t('Next', 'Suivant')}
				</Button>
			</div>
		{/if}
	</form>
{/snippet}

{#snippet controls(context: SurfaceRailContext)}
	<RailCard
		label={t('Shift lookup', 'Recherche de quart')}
		summary={blockInput || undefined}
		persistKey="transit:rail-shift-lookup"
		style={railCardStyle}
	>
		{@render controlForm(context)}
	</RailCard>
{/snippet}

{#snippet citation()}
	{#if date}
		<CiteBlock
			{locale}
			text={recordCitation({
				subject: t('Blocks and vehicle shifts', 'Blocs et quarts de véhicules'),
				section: block
					? t(`Block ${block}`, `Bloc ${block}`)
					: vehicle
						? t(`Vehicle ${vehicle}`, `Véhicule ${vehicle}`)
						: line
							? t(`Line ${routeShort.get(line) ?? line}`, `Ligne ${routeShort.get(line) ?? line}`)
							: t('Shift lookup', 'Recherche de quart'),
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
					label: t('Blocks and shifts CSV', 'Blocs et quarts (CSV)'),
				},
			]}
			{citation}
		/>
	{/if}
{/snippet}

{#snippet inlineControls()}
	{@render controlForm()}
{/snippet}

<RecordToolScreen
	title={t('Blocks and vehicle shifts', 'Blocs et quarts de véhicules')}
	{city}
	{provider}
	{locale}
	controlsTitle={t(
		'Choose a service date and block, vehicle or line',
		'Choisir une date de service et un bloc, un véhicule ou une ligne',
	)}
	{controls}
	{inlineControls}
	{railSummary}
	period={date ? { from: date, to: date } : null}
	countedText={t(
		'Scheduled trips grouped into blocks, the chain of trips the timetable gives one vehicle, and the vehicle numbers seen running them across one service day.',
		'Trajets prévus regroupés en blocs de service, l’enchaînement de trajets que l’horaire confie à un même véhicule, et numéros des véhicules vus les effectuer sur une journée.',
	)}
>
	{#snippet children({ agency, stamp })}
		<RecordOutcome
			reading={invalidSelector || !date || (!block && !vehicle && !line) ? null : shifts}
			{locale}
			slot="screen-answer"
			shape="answer"
			time={stamp}
			measured={(answer) =>
				answer.state === 'measured' && answer.summary ? { answer, summary: answer.summary } : null}
			mark={(gap) =>
				gap.kind === 'not_tracked'
					? gap.answer.reason === 'requires_v13'
						? 'blocks_not_tracked'
						: 'not_tracked'
					: gap.kind}
			sentence={(gap) => formatBlocksReason(gap.answer.reason, locale, agency)}
		>
			{#snippet none()}
				{#if invalidSelector}
					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={null}
							state="not_measured"
							sentence={t(
								'Enter a valid line, vehicle number, or block ID (up to 256 characters, no control characters).',
								'Saisissez une ligne, un numéro de véhicule ou un identifiant de bloc valide (256 caractères maximum, sans caractères de contrôle).',
							)}
						/>
					</div>
				{:else}
					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={null}
							sentence={t(
								'Pick a line to list its blocks or vehicles for the day, or enter a vehicle number or a block directly. A block is the chain of trips the timetable gives one vehicle for the day.',
								'Choisissez une ligne pour lister ses blocs ou véhicules de la journée, ou saisissez directement un numéro de véhicule ou un bloc. Un bloc de service est l’enchaînement de trajets que l’horaire confie à un même véhicule pour la journée.',
							)}
							time={stamp}
						/>
					</div>
				{/if}
			{/snippet}
			{#snippet children(shown)}
				{@const answer = shown.answer}
				{@const summary = shown.summary}
				{@const banner = formatBlockTrackingBanner(answer.block_tracking, locale, agency)}

				{#if answer.mode === 'line'}
					{@const candidateRows = answer.candidates.map((cand) => {
						const displayId = cand.label ?? cand.id;
						return {
							id: cand.id,
							label:
								cand.kind === 'block'
									? t(`Block ${cand.id}`, `Bloc ${cand.id}`)
									: t(`Vehicle ${displayId}`, `Véhicule ${displayId}`),
							href: buildUrl(
								answer.service_date,
								cand.kind === 'block' ? { block: cand.id } : { vehicle: cand.id },
							),
							trips: tally(cand.trip_count, locale),
							disrupted: `${tally(cand.cancelled_count, locale)} / ${tally(cand.missing_count, locale)}`,
							span:
								cand.first_departure && cand.last_departure
									? `${scheduledClock(cand.first_departure, locale)} → ${scheduledClock(cand.last_departure, locale)}`
									: t('Unknown', 'Inconnu'),
							routes: cand.routes.map((r) => routeShort.get(r) ?? r).join(', '),
						};
					})}

					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={tally(answer.candidates.length, locale)}
							sentence={answer.block_tracking === 'published'
								? t(
										`blocks working line ${routeShort.get(answer.query) ?? answer.query} across ${tally(summary.trip_count, locale)} scheduled trips.`,
										`blocs desservant la ligne ${routeShort.get(answer.query) ?? answer.query} sur ${tally(summary.trip_count, locale)} trajets prévus.`,
									)
								: t(
										`vehicles working line ${routeShort.get(answer.query) ?? answer.query} across ${tally(summary.trip_count, locale)} scheduled trips.`,
										`véhicules desservant la ligne ${routeShort.get(answer.query) ?? answer.query} sur ${tally(summary.trip_count, locale)} trajets prévus.`,
									)}
							time={stamp}
							evidence={{
								sample: t(
									`${tally(summary.cancelled_count, locale)} cancelled · ${tally(summary.missing_count, locale)} missing`,
									`${tally(summary.cancelled_count, locale)} annulés · ${tally(summary.missing_count, locale)} manquants`,
								),
							}}
							actions={csvHref ? recordActions : undefined}
						/>
					</div>

					<RecordCard
						interactive
						title={t(
							`Shifts on line ${routeShort.get(answer.query) ?? answer.query}`,
							`Quarts sur la ligne ${routeShort.get(answer.query) ?? answer.query}`,
						)}
					>
						<div class="grid gap-4">
							{#if banner}
								<p class="text-small text-muted-foreground">
									<StateMark
										state={answer.block_tracking === 'not_published'
											? 'not_published'
											: 'blocks_not_tracked'}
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
								<StateNotice
									presentation="frameless"
									role="status"
									title={t(
										'No blocks or vehicles with confirmed trips were found on this line on this date.',
										'Aucun bloc ni véhicule avec trajets confirmés trouvé sur cette ligne à cette date.',
									)}
								/>
							{/if}
						</div>
					</RecordCard>
				{:else}
					{@const queryVehicleDisplay =
						answer.mode === 'vehicle'
							? (answer.vehicles.find((v) => v.vehicle_id === answer.query)?.label ?? answer.query)
							: answer.query}
					{@const tripRows = answer.trips.map((trip) => {
						const lineCode = trip.route_id
							? (routeShort.get(trip.route_id) ?? trip.route_id)
							: null;
						const vehicleDisplay = trip.vehicle_label ?? trip.vehicle_id;
						const swappedDisplay = trip.swapped_from_vehicle_label ?? trip.swapped_from_vehicle;
						return {
							id: trip.trip_id,
							label:
								trip.scheduled_start && trip.scheduled_end
									? `${scheduledClock(trip.scheduled_start, locale)} → ${scheduledClock(trip.scheduled_end, locale)}`
									: trip.trip_id,
							line: lineCode ?? t('Unknown', 'Inconnu'),
							lineCode,
							block:
								trip.block_id ??
								(answer.block_tracking === 'not_tracked'
									? t('Not tracked', 'Non suivi')
									: t('Not published', 'Non publié')),
							vehicle: vehicleDisplay
								? swappedDisplay
									? t(
											`${vehicleDisplay} (swap from ${swappedDisplay})`,
											`${vehicleDisplay} (relève de ${swappedDisplay})`,
										)
									: vehicleDisplay
								: t('None reported', 'Aucun signalé'),
							state: formatTripState(trip.state, locale),
							delay: formatDelaySpan(trip.first_delay_seconds, trip.last_delay_seconds, locale),
							layover: formatLayoverSeconds(trip.scheduled_layover_seconds, locale),
						};
					})}

					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={tally(summary.trip_count, locale)}
							sentence={answer.mode === 'block'
								? t(
										`scheduled trips in Block ${answer.query} (${tally(summary.vehicle_count, locale)} vehicles, ${tally(summary.swap_count, locale)} swaps).`,
										`trajets prévus pour le bloc ${answer.query} (${tally(summary.vehicle_count, locale)} véhicules, ${tally(summary.swap_count, locale)} relèves).`,
									)
								: t(
										`scheduled trips in Vehicle ${queryVehicleDisplay}’s shift (${tally(summary.block_count, locale)} blocks, ${tally(summary.swap_count, locale)} swaps).`,
										`trajets prévus dans le quart du véhicule ${queryVehicleDisplay} (${tally(summary.block_count, locale)} blocs, ${tally(summary.swap_count, locale)} relèves).`,
									)}
							time={stamp}
							evidence={{
								sample: t(
									`${tally(summary.ran_count, locale)} ran · ${tally(summary.cancelled_count, locale)} cancelled · ${tally(summary.missing_count, locale)} missing`,
									`${tally(summary.ran_count, locale)} effectués · ${tally(summary.cancelled_count, locale)} annulés · ${tally(summary.missing_count, locale)} manquants`,
								),
							}}
							actions={csvHref ? recordActions : undefined}
						/>
					</div>

					<DashboardGrid gutter={false} minTile="24rem" class="items-start">
						<RecordCard title={t('Shift summary', 'Résumé du quart')}>
							<div class="grid gap-3">
								{#if banner}
									<p class="text-small text-muted-foreground">
										<StateMark
											state={answer.block_tracking === 'not_published'
												? 'not_published'
												: 'blocks_not_tracked'}
											{locale}
										/>
										{banner}
									</p>
								{/if}
								{#if summary.graph_truncated}
									<StateNotice
										presentation="frameless"
										role="status"
										title={t(
											'The swap graph reached the display limit and shows the nearest connected blocks and vehicles.',
											'Le graphe de relèves a atteint la limite d’affichage et montre les blocs et véhicules les plus proches.',
										)}
									/>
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
									<FactRow label={t('Mid-block vehicle swaps', 'Changements de véhicule en bloc')}>
										{tally(summary.swap_count, locale)}
									</FactRow>
									<FactRow label={t('Lines touched', 'Lignes desservies')}>
										{summary.routes_touched.map((r) => routeShort.get(r) ?? r).join(', ') ||
											t('None', 'Aucune')}
									</FactRow>
								</FactList>
							</div>
							{#snippet evidence()}
								<RecordEvidenceLine
									versions=""
									{locale}
									sample={`${answer.service_date} (${formatDayType(answer.day_type, locale)}) · ${
										answer.mode === 'block'
											? t(`Block ${answer.query}`, `Bloc ${answer.query}`)
											: t(`Vehicle ${queryVehicleDisplay}`, `Véhicule ${queryVehicleDisplay}`)
									}`}
								/>
							{/snippet}
						</RecordCard>

						<RecordCard
							interactive
							title={t('Connected blocks and vehicles', 'Blocs et véhicules reliés')}
						>
							<FactList>
								{#if answer.blocks.length}
									<FactRow label={t('Blocks', 'Blocs')} font="body">
										<div class="flex flex-wrap gap-2">
											{#each answer.blocks as blk (blk.block_id)}
												<Button
													variant="outline"
													size="sm"
													wrap
													href={buildUrl(answer.service_date, { block: blk.block_id })}
												>
													{t(`Block ${blk.block_id}`, `Bloc ${blk.block_id}`)} ({tally(
														blk.trip_count,
														locale,
													)})
												</Button>
											{/each}
										</div>
									</FactRow>
								{/if}
								{#if answer.vehicles.length}
									<FactRow label={t('Vehicles', 'Véhicules')} font="body">
										<div class="flex flex-wrap gap-2">
											{#each answer.vehicles as veh (veh.vehicle_id)}
												{@const vehDisplay = veh.label ?? veh.vehicle_id}
												<Button
													variant="outline"
													size="sm"
													wrap
													href={localizeHref(
														`/vehicle/${encodeURIComponent(veh.vehicle_id)}`,
														locale,
														city,
													)}
												>
													{t(`Vehicle ${vehDisplay}`, `Véhicule ${vehDisplay}`)} ({tally(
														veh.trip_count,
														locale,
													)})
												</Button>
											{/each}
										</div>
									</FactRow>
								{/if}
							</FactList>
						</RecordCard>
					</DashboardGrid>

					<RecordCard
						interactive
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
				{/if}
			{/snippet}
		</RecordOutcome>
	{/snippet}
</RecordToolScreen>
