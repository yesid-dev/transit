<script lang="ts">
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { page } from '$app/state';
	import { Button } from '@yesid/ui/button';
	import { alertDetailsAllowed, alertDetailsLimit } from '#lib/features/alerts/alertRecord.ts';
	import {
		groupAlertCards,
		noticeTotal,
		recordAlertCards,
	} from '#lib/features/alerts/alertCards.ts';
	import NoticeRows from '#lib/features/alerts/NoticeRows.svelte';
	import { chartState } from '#lib/features/record/charts/recordCharts.ts';
	import RecordSeriesChart from '#lib/features/record/RecordSeriesChart.svelte';
	import { skeletonBlockSize } from '#lib/features/record/recordWaiting.ts';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import {
		crowdingFinding,
		deliveryFinding,
		deliveryPartialNote,
		departureFinding,
		offeredFinding,
		waitingFinding,
	} from './lineRecordText.ts';
	import { intl, localizeHref, type Locale } from '#lib/i18n/index.ts';
	import {
		cautiousOrder,
		choose,
		coverageText,
		departureRankingFloor,
		tally,
	} from '#lib/features/record/recordText.ts';
	import { departureHref } from '#lib/features/record/departureIdentity.ts';
	import { waitingMeasures, waitingReadingParts } from '#lib/features/record/waitingText.ts';
	import {
		recordPercent,
		vehicleHours,
		scheduleHours,
		scheduledClock,
		countedUnit,
		deliveryFacts,
		recordRatio,
		tooFewDepartures,
		unconfirmedTrips,
		unconfirmedTripsRange,
		tripsAnHour,
		tripsOverDays,
		agencyName,
		alertsNotTrackedOnDates,
		roomOnBoardUnavailable,
		noPublishedNotices,
	} from '#lib/site/presenter.ts';
	import type { RecordAnswer, RecordCell } from '#lib/server/engine.ts';
	import type { LineSection } from '#lib/server/lineRecord.ts';
	import LineReadingTable from './LineReadingTable.svelte';

	let {
		answer,
		section,
		locale,
		title,
		headsigns,
		url,
		line,
		city,
		stopNames,
		operator,
	}: {
		answer: RecordAnswer;
		section: LineSection;
		locale: Locale;
		title: string;
		headsigns: Record<number, string>;
		url: URL;
		line: string;
		city: string;
		stopNames: Record<string, string>;
		operator: string;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const n = (value: number) => tally(value, locale);
	const p = (value: number) => recordPercent(value, locale);
	const display = transitDisplay();
	const dir = (value: string | number | null | undefined) =>
		display.directionLabel(value, headsigns, locale);
	function destination(direction: number | null | undefined) {
		const name = direction == null ? undefined : headsigns[direction]?.trim();
		return name ? display.toward(name, locale, false) : undefined;
	}
	const unknown = $derived(t('Unknown', 'Inconnu'));
	const scheduleDiffHref = $derived.by(() => {
		const target = new URL(localizeHref('/schedule-changes', locale, city), url.origin);
		target.searchParams.set('line', line);
		return `${target.pathname}${target.search}`;
	});
	const provider = $derived(page.data.provider);
	const stopName = (id: string) =>
		Object.hasOwn(stopNames, id) && stopNames[id] ? display.readName(stopNames[id], locale) : id;
	let noticeLimit = $state(3);
	const count = (cell: RecordCell, key: string, trip = false) => {
		const value = cell.evidence.counts[key];
		if (
			cell.state !== 'measured' &&
			!(trip && cell.state === 'too_few_to_judge' && value != null && value > 0)
		)
			return cell.state_text[locale];
		return value == null ? unknown : n(value);
	};
	const levelLabels = $derived({
		crowding_empty: t('Empty', 'Vide'),
		crowding_many_seats: t('Many seats available', 'Plusieurs places assises libres'),
		crowding_few_seats: t('Few seats available', 'Peu de places assises libres'),
		crowding_standing: t('Standing room only', 'Places debout seulement'),
		crowding_crushed: t('Limited standing room', 'Peu de places debout'),
		crowding_full: t('Full', 'Plein'),
	});
	const occupancy = $derived.by(() => {
		if (answer.form !== 'measure' || section !== 'crowding') return [];
		const total = answer.evidence.counts.occupancy_vehicle_seconds;
		return [
			...Object.entries(levelLabels).flatMap(([key, label]) => {
				const share = answer.value[key];
				return share == null
					? []
					: [{ key, label, share, seconds: total == null ? null : share * total }];
			}),
			...(answer.evidence.percentage_levels ?? []).flatMap(
				({ percentage, share, vehicle_seconds }) =>
					share == null || percentage >= 100
						? []
						: [
								{
									key: 'percentage',
									percentage,
									label: t(
										`Occupancy reported at ${p(percentage / 100)}`,
										`Occupation déclarée à ${p(percentage / 100)}`,
									),
									share,
									seconds: vehicle_seconds,
								},
							],
			),
		];
	});
	const topOccupancy = $derived(
		occupancy.reduce<(typeof occupancy)[number] | undefined>(
			(top, level) => (!top || level.share > top.share ? level : top),
			undefined,
		),
	);
</script>

{#snippet opening(finding: string | null)}
	<p class="mb-3">
		{#if finding}{finding}{:else}
			<StateMark state={chartState(answer.state)} {locale} />
		{/if}
	</p>
{/snippet}

{#if answer.form === 'measure'}
	{#if section === 'alerts' && answer.state === 'not_tracked'}
		<p>{alertsNotTrackedOnDates(agencyName(operator, provider), locale)}</p>
	{:else if section === 'crowding' && answer.state === 'not_tracked'}
		<p>
			{roomOnBoardUnavailable(agencyName(operator, provider), locale, provider?.inputs.occupancy)}
		</p>
	{:else if section === 'alerts'}
		{@const messages = groupAlertCards(recordAlertCards(answer.evidence.alert_messages))}
		{@const notices = noticeTotal(answer.value)}
		{#if notices != null && notices > 0}
			<p class="mb-3">{countedUnit(notices, 'distinct-alert', locale)}</p>
		{/if}
		{#if notices === 0}
			<p>
				{noPublishedNotices(
					agencyName(operator, provider),
					'line',
					locale,
					!answer.evidence.days_not_measured.length && !answer.evidence.days_not_tracked?.length,
				)}
			</p>
		{:else if messages.length}
			<NoticeRows
				cards={messages.slice(0, noticeLimit)}
				{locale}
				timeZone={provider?.timezone}
				{stopName}
			/>
			{#if messages.length > noticeLimit}
				<Button
					class="mt-3 min-h-11"
					variant="outline"
					size="sm"
					onclick={() => (noticeLimit += 3)}
				>
					{t('Show more notices', 'Afficher d’autres avis')}
				</Button>
			{/if}
		{:else if !alertDetailsAllowed( { from: answer.evidence.start_date, to: answer.evidence.end_date }, )}
			<p>{alertDetailsLimit[locale]}</p>
		{:else}
			<p>{t('Message text is unavailable.', 'Le texte des avis est indisponible.')}</p>
		{/if}
	{:else if section === 'waiting'}
		{@render opening(waitingFinding(answer, locale))}
		<dl class="grid gap-4 sm:grid-cols-3 tabular-nums">
			{#each waitingMeasures as [id, en, fr] (id)}
				{@const reading = waitingReadingParts(answer, id, locale)}
				<div>
					<dt>{t(en, fr)}</dt>
					<dd class="font-semibold">{reading.value}</dd>
					{#if reading.detail}<dd class="text-small text-muted-foreground">
							{reading.detail}
						</dd>{/if}
				</div>
			{/each}
		</dl>
		{#if coverageText(answer.evidence, locale)}<p class="mt-3 text-small text-muted-foreground">
				{coverageText(answer.evidence, locale)}.
			</p>{/if}
	{:else if section === 'crowding'}
		{@render opening(topOccupancy ? crowdingFinding(topOccupancy, locale) : null)}
		<LineReadingTable
			{title}
			{locale}
			fitReadings
			headers={[t('Room on board', 'Places à bord'), t('Share', 'Part')]}
			rows={occupancy.map(({ label, share, seconds }) => ({
				label,
				values: [
					{
						value: p(share),
						detail: seconds == null ? undefined : vehicleHours(seconds, locale),
					},
				],
			}))}
		/>
	{/if}
{:else if answer.form === 'ranking' && answer.kind === 'departure'}
	{@const floors = answer.info[0]?.ranking_floors?.departure}
	{@render opening(departureFinding(answer, destination(answer.rows[0]?.direction), locale))}
	{#if answer.rows.some((row) => row.ranking_bound != null)}<p class="mb-3 text-small">
			{cautiousOrder[locale]}
		</p>{/if}
	<LineReadingTable
		{title}
		{locale}
		fitReadings
		headers={[t('Departure', 'Départ'), t('Late share', 'Part en retard')]}
		rows={answer.rows.map((row) => ({
			label: `${scheduledClock(row.departure, locale)} · ${dir(row.direction)}`,
			href: departureHref(url, locale, city, line, row.direction, row.departure),
			values: [{ value: p(row.value), detail: countedUnit(row.sample, 'event', locale) }],
		}))}
	/>
	{#if floors}<p class="mt-3 text-small text-muted-foreground">
			{departureRankingFloor(floors, locale)}
		</p>{/if}
{:else if answer.form === 'series'}
	{#if section === 'offered'}
		{@const points = answer.cells
			.flatMap((cell) => {
				const key = cell.key.hour;
				const hour =
					typeof key === 'number' || (typeof key === 'string' && key.trim()) ? Number(key) : NaN;
				const frequency =
					cell.state === 'measured' ? (cell.value.scheduled_frequency ?? null) : null;
				const count = cell.evidence.counts.scheduled_trips;
				return Number.isInteger(hour) && hour >= 0 && hour < 24
					? [
							{
								x: hour,
								y: frequency,
								heading: scheduleHours(hour, hour + 1, locale),
								value: frequency == null ? cell.state_text[locale] : tripsAnHour(frequency, locale),
								sample: count == null ? undefined : countedUnit(count, 'trip', locale),
							},
						]
					: [];
			})
			.toSorted((a, b) => a.x - b.x)}
		{@const tripsPerHour = t('Trips per hour', 'Trajets par heure')}
		{@render opening(offeredFinding(answer, locale))}
		{#if points.some(({ y }) => y !== null)}
			<div class="mb-4 grid" style:min-block-size={skeletonBlockSize('trend')}>
				<RecordSeriesChart
					{title}
					seriesLabel={tripsPerHour}
					{points}
					ticks={points
						.filter((_, index) => index % Math.ceil(points.length / 5) === 0)
						.map(({ x }) => ({
							value: x,
							label: scheduledClock(`${String(x).padStart(2, '0')}:00:00`, locale),
						}))}
					yMax={Math.max(2, ...points.map(({ y }) => y ?? 0))}
					format={(value) => intl.number(locale, { maximumFractionDigits: 1 }).format(value)}
				/>
			</div>
		{/if}
		<LineReadingTable
			{title}
			{locale}
			pageSize={7}
			fitReadings
			fonts={['body']}
			headers={[t('Local time', 'Heure locale'), tripsPerHour]}
			rows={answer.cells.map((cell) => {
				const hour = Number(cell.key.hour);
				const { scheduled_frequency: frequency } = cell.value;
				const { scheduled_trips: trips, scheduled_clock_hours: hours } = cell.evidence.counts;
				return {
					label: scheduleHours(hour, hour + 1, locale),
					values: [
						cell.state !== 'measured'
							? cell.state_text[locale]
							: {
									value:
										frequency == null
											? unknown
											: trips === 0
												? t('No service scheduled', 'Aucun service prévu')
												: tripsAnHour(frequency, locale),
									// Each timetable day gives this clock hour once.
									detail:
										trips == null || hours == null
											? undefined
											: tripsOverDays(trips, hours, locale),
								},
					],
				};
			})}
		/>
		<p class="mt-3 text-small text-muted-foreground">
			{t(
				'The trips the timetable plans in each hour, on average over the days it covers.',
				'Les trajets que l’horaire prévoit dans chaque heure, en moyenne sur les jours qu’il couvre.',
			)}
		</p>
		<div class="flex flex-wrap gap-x-4 gap-y-1">
			<a class="inline-flex min-h-11 items-center text-primary underline" href="#delivery"
				>{t(
					'See scheduled and delivered trips by departure',
					'Voir les trajets prévus et effectués par départ',
				)}</a
			>
			<a class="inline-flex min-h-11 items-center text-primary underline" href={scheduleDiffHref}
				>{t(
					'Compare this line’s timetable between two dates',
					'Comparer l’horaire de cette ligne entre deux dates',
				)}</a
			>
		</div>
	{:else if section === 'delivery'}
		{@const lineCompany = display.directory.operator(line)}
		{@const finding = deliveryFinding(
			answer,
			locale,
			lineCompany ? agencyName(lineCompany) : agencyName(operator, provider),
		)}
		{@const measuredRows = answer.cells.some((cell) => cell.state === 'measured')}
		{@const thin =
			answer.cells.some((cell) => cell.state === 'too_few_to_judge') &&
			answer.cells.every(
				(cell) => cell.state === 'too_few_to_judge' || cell.state === 'not_measured',
			)}
		<!-- No departure has enough trips: the state and its reason, once, in one line. -->
		{#if finding}{@render opening(finding)}
		{:else if measuredRows}<p class="mb-3">{deliveryPartialNote(answer, locale)}</p>
		{:else if !thin}{@render opening(null)}{/if}
		{#if measuredRows}
			{@const deliveryTotals = answer.cells.reduce(
				(totals, cell) => {
					const counts = cell.evidence.counts;
					totals.ran += counts.ran ?? 0;
					totals.eligible += counts.eligible ?? 0;
					totals.unconfirmed += counts.unconfirmed ?? 0;
					return totals;
				},
				{ ran: 0, eligible: 0, unconfirmed: 0 },
			)}
			{@const deliveryBounds = unconfirmedTripsRange(
				deliveryTotals.ran,
				deliveryTotals.eligible,
				deliveryTotals.unconfirmed,
				locale,
			)}
			<LineReadingTable
				{title}
				{locale}
				headers={[
					t('Departure', 'Départ'),
					t('Cancelled', 'Annulés'),
					t('Missing', 'Manquants'),
					t('Ran', 'Effectués'),
					t('Scheduled', 'Prévus'),
				]}
				rows={answer.cells.map((cell) => {
					const { ran, scheduled, cancelled, missing } = cell.evidence.counts;
					return {
						label: `${scheduledClock(cell.key.departure, locale)} · ${dir(cell.key.direction)}`,
						values: ['cancelled', 'missing', 'ran', 'scheduled'].map((field) =>
							count(cell, field, true),
						),
						phone:
							cell.state === 'measured' && ran != null && scheduled != null
								? {
										value: recordRatio(ran, n(scheduled), locale),
										line: deliveryFacts(cancelled ?? null, missing ?? null, locale),
									}
								: { value: cell.state_text[locale], line: null },
					};
				})}
			/>
			{#if deliveryBounds}<p class="mt-3 text-small text-muted-foreground">{deliveryBounds}</p>{/if}
		{:else if thin}
			{@const most = Math.max(...answer.cells.map((cell) => cell.evidence.counts.scheduled ?? 0))}
			{@const minimum = answer.info?.[0]?.minimum_sample}
			{@const unconfirmed = answer.cells.reduce(
				(total, cell) =>
					total + (cell.state === 'not_measured' ? (cell.evidence.counts.unconfirmed ?? 0) : 0),
				0,
			)}
			<p>
				<StateMark state="too_few_to_judge" {locale} />
				{tooFewDepartures(most, minimum ?? null, locale)}
				{#if Date.parse(answer.evidence.end_date) - Date.parse(answer.evidence.start_date) < 7 * 86_400_000}
					{t('Choose 28 days or more.', 'Choisissez 28 jours ou plus.')}
				{/if}
			</p>
			{#if unconfirmed}<p>{unconfirmedTrips(unconfirmed, locale)}</p>{/if}
		{/if}
	{/if}
{/if}
