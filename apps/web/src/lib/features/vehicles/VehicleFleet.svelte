<script lang="ts">
	import { railCardStyle, railChoiceRow } from '#lib/components/shell/railCard.ts';
	import { page } from '$app/state';
	import { goto, replaceState } from '$app/navigation';
	import { onMount, tick, untrack, type Snippet } from 'svelte';
	import { SvelteMap } from 'svelte/reactivity';
	import { FilterSummary, RoutePlate, StatusMark, filterCountText } from '@yesid/ui/brand';
	import { Combobox, type ComboboxOption } from '@yesid/ui/combobox';
	import { StateNotice } from '@yesid/ui/feedback';
	import type { SurfaceRailContext } from '@yesid/ui/layout';
	import RailCard from '#lib/components/shell/RailCard.svelte';
	import { Skeleton } from '@yesid/ui/skeleton';
	import { ShowMore, type DataTableColumn } from '@yesid/ui/table';
	import type { PageData } from '../../../routes/[[lang=locale]]/vehicles/$types';
	import { getLocale } from '#lib/i18n/index.ts';
	import { compareLineLabels } from '#lib/site/lineOrder.ts';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import { parseFrameRouteType, recordStart, resolveCityRouteType } from '#lib/site/frameState.ts';
	import {
		liveModeUnavailableNotice,
		untrackedVehiclesText,
	} from '#lib/site/providerCapabilities.ts';
	import { routeTypeMap, vehicleRouteType } from '#lib/live/captureProjection.ts';
	import LiveModeNotice from '#lib/components/shared/LiveModeNotice.svelte';
	import {
		countLabels as countTemplates,
		countedUnit,
		singularCount,
		agencyName,
		cityAgency,
		feedCodesNote,
		delayUnknownNote,
		dateRange,
		daysInService,
		didNotReport,
		hoursInService,
		hoursReading,
		lastReport,
		liveDelayLabels,
		liveStatusWords,
		noHeadingNote,
		tickingLiveStamp,
		recordCitation,
		recordRatio,
		recordStamp,
		relativeReportAge,
		rowSentence,
		shownVehicleName,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { liveTimingFor } from '#lib/components/map/liveTiming.ts';
	import { notReporting } from '#lib/components/map/vehicleProjection.ts';
	import { liveReader } from '#lib/live/adapter/index.ts';
	import { createLiveStore } from '#lib/live/store.svelte.ts';
	import { feedAge, feedIsStale } from '#lib/live/feedHealth.ts';
	import { lateNotice, pauseNotice, pausedLiveStamp } from '#lib/live/liveNotice.ts';
	import { pausePlace } from '#lib/site/providerDisplay.ts';
	import { getRoute } from '#lib/providers/repositories/static.ts';
	import { getV1Runtime } from '#lib/live/runtime.ts';
	import type { RouteFile, Vehicle } from '#lib/schemas/index.ts';
	import { overviewCopy } from '../home/overviewRecord.copy.ts';
	import { countedRecordDays, recordConnection, tally } from '../record/recordText.ts';
	import { recordSectionLinks } from '../record/recordLinks.ts';
	import { pinnedRecordUrl } from '../record/recordScreen.ts';
	import { createSettledAwait } from '../record/settledRecord.svelte.ts';
	import AboutFigures from '../record/AboutFigures.svelte';
	import { aboutMethodField } from '../record/aboutMethodRow.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordDataTable from '../record/RecordDataTable.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordUnavailable from '../record/RecordUnavailable.svelte';
	import { pendingBlockSize, type RecordWaiting } from '../record/recordWaiting.ts';
	import RecordTableValue from '../record/RecordTableValue.svelte';
	import ListingScreen from '../listing/ListingScreen.svelte';
	import StateMark from '../record/StateMark.svelte';
	import {
		clearFleetHref,
		fleetPageSize,
		fleetView,
		writeFleetUrl,
	} from '../listing/addressState.ts';
	import type { VehicleFleetAnswer } from './vehicleFleet.ts';
	import { vehicleHeadsign } from './vehicleHeadsign.ts';
	import { answered, recordOutcome } from '../record/recordOutcome.ts';
	import FleetLiveAnswer from './FleetLiveAnswer.svelte';
	import { vehicleHref } from './vehicleLinks.ts';
	import { fleetLateSentence, sectionTitles } from './vehicleText.ts';

	let { data: incomingData }: { data: PageData } = $props();
	const incoming = $derived({ data: incomingData, location: page.shallow?.url ?? page.url });
	let lastFleet = $state.raw(untrack(() => incoming));
	$effect.pre(() => {
		if (incoming.data.view) lastFleet = incoming;
	});
	// The outgoing listing can still render as navigation hands over the detail data.
	const fleet = $derived(incoming.data.view ? incoming : lastFleet);
	const data = $derived(fleet.data);
	const location = $derived(fleet.location);
	const locale = getLocale();
	const t = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const display = transitDisplay();
	const about = $derived(overviewCopy[locale]);
	const operator = $derived(data.provider?.labels[locale].operator);
	const agency = $derived(cityAgency(data.provider));
	const liveMode = $derived(data.mode === 'live');
	// A list that came drawn on the server is shown at once; a streamed one when it arrives.
	const fleetResult = createSettledAwait(() => data.fleet);
	const result = $derived<VehicleFleetAnswer | null>(fleetResult());
	// The fleet listing keeps its Day-1 view: on Day 1 the page opens on Live (dayOneRecord.ts).
	const outcome = $derived(recordOutcome(result));
	const untracked = $derived(
		data.provider?.inputs.vehicle_positions === false ||
			data.provider?.inputs.stable_vehicle_ids === false ||
			outcome.kind === 'not_tracked',
	);
	const title = $derived(t('Find a vehicle', 'Trouver un véhicule'));
	const url = $derived(new URL(location.href));
	const pinned = $derived(
		pinnedRecordUrl(url, { mode: data.mode, period: data.period, keepPreset: true }),
	);
	const view = $derived(liveMode ? fleetView(location.searchParams) : data.view);
	// The rail's Mode: Live lists only this vehicle type's vehicles.
	const routeType = $derived(
		liveMode
			? resolveCityRouteType(
					parseFrameRouteType(location.searchParams.get('route_type')),
					data.routeTypes,
				)
			: undefined,
	);
	const routeTypesById = $derived(routeTypeMap(data.schedule?.routes));
	const modeNotice = $derived(liveModeUnavailableNotice(data.provider, routeType, locale));
	// A line filter left from another vehicle type no longer applies.
	const lineFilter = $derived.by(() => {
		if (!view.line || routeType === undefined) return view.line;
		const type = routeTypesById.get(view.line);
		return type != null && type !== routeType ? null : view.line;
	});
	const href = (path: string) => vehicleHref(path, pinned, locale, data.city);
	// Named "Open the live map", so it opens Live from the Record view too.
	const liveMap = $derived(
		frameLink('/map', { locale, city: data.city, source: pinned, mode: 'live' }),
	);

	const record = $derived(
		outcome.kind === 'measured' && 'fleet' in outcome.answer ? outcome.answer : null,
	);
	const periodDays = $derived(
		data.period
			? (Date.parse(data.period.to) - Date.parse(data.period.from)) / 86_400_000 + 1
			: null,
	);
	const recordStampProps = $derived(
		data.period ? { kind: 'record' as const, label: recordStamp(data.period, locale) } : undefined,
	);
	const manifest = untrack(() =>
		data.mode === 'live' && !untracked ? data.v1?.manifest : undefined,
	);
	const live = manifest ? createLiveStore(manifest, liveReader, { families: ['vehicles'] }) : null;
	const { clock } = getV1Runtime();
	const health = $derived(live?.familyStates.vehicles.health);
	const healthStale = $derived(!!health && feedIsStale(health));
	const paused = $derived(
		health ? pauseNotice([health], locale, pausePlace(data.provider ?? page.data.provider)) : null,
	);
	const late = $derived(
		health && !paused ? lateNotice([health], { agency, locale, countNoData: false }) : null,
	);
	const cutoff = manifest ? liveTimingFor(manifest).staleCutoffS : undefined;
	// Hold the reporting fleet as it was at capture time while the feed is late.
	const membershipTime = $derived(
		healthStale && live?.vehicles ? Date.parse(live.vehicles.generated_utc) : clock.serverNow,
	);
	const reporting = $derived(
		cutoff === undefined || paused
			? []
			: (live?.vehicles?.vehicles ?? []).filter(
					(vehicle) =>
						!notReporting(vehicle, membershipTime, cutoff) &&
						(routeType === undefined || vehicleRouteType(vehicle, routeTypesById) === routeType),
				),
	);
	const reportStamp = $derived(
		paused
			? pausedLiveStamp(paused, locale)
			: live?.vehicles?.generated_utc
				? tickingLiveStamp(new Date(live.vehicles.generated_utc), locale, { late: healthStale })
				: undefined,
	);
	const stamp = $derived(liveMode ? reportStamp : recordStampProps);
	onMount(() => {
		live?.start();
		return () => live?.stop();
	});

	const compare = $derived(compareLineLabels(locale));
	const displayName = (vehicle: { label?: string | null; id: string }) =>
		shownVehicleName(vehicle.label, vehicle.id) ?? vehicle.id;
	const liveMatches = $derived.by(() => {
		const q = view.query.toLowerCase();
		return reporting
			.filter(
				(vehicle) =>
					(!lineFilter || vehicle.route === lineFilter) &&
					(displayName(vehicle).toLowerCase().includes(q) || vehicle.id.toLowerCase().includes(q)),
			)
			.toSorted((a, b) => compare(displayName(a), displayName(b)) || compare(a.id, b.id));
	});
	const liveRows = $derived(
		liveMatches.map((vehicle) => ({
			id: vehicle.id,
			label: displayName(vehicle),
			href: href(`/vehicle/${encodeURIComponent(vehicle.id)}`),
			vehicle,
		})),
	);
	const recordRows = $derived(
		(record?.rows ?? []).map((row) => ({
			...row,
			label: displayName(row),
			href: href(`/vehicle/${encodeURIComponent(row.id)}`),
		})),
	);
	const reportedRows = $derived(recordRows.filter(({ state }) => state !== 'not_reporting'));
	const silentRows = $derived(recordRows.filter(({ state }) => state === 'not_reporting'));
	const silentCount = $derived(record?.reportingCounts?.didNotReport ?? silentRows.length);
	// A list with only feed codes: the finder looks for IDs and says what a code is.
	const codesOnly = $derived(
		liveMode
			? reporting.length > 0 &&
					reporting.every((vehicle) => shownVehicleName(vehicle.label, vehicle.id) === null)
			: (record?.codesOnly ?? false),
	);
	const codesNote = $derived(codesOnly ? feedCodesNote(agency, locale) : null);
	type LiveRow = (typeof liveRows)[number];
	type RecordRow = (typeof recordRows)[number];
	const routes = new SvelteMap<string, RouteFile | null>();
	$effect(() => {
		if (!manifest) return;
		for (const vehicle of liveMatches.slice(0, view.shown)) {
			if (!vehicle.route || routes.has(vehicle.route)) continue;
			const id = vehicle.route;
			routes.set(id, null);
			void getRoute(id, { manifest })
				.then((route) => routes.set(id, route))
				.catch(() => {});
		}
	});
	// A feed that gives no vehicle a direction gets one sentence under the table,
	// not "Unknown direction" on every row.
	const headings = $derived(reporting.some((vehicle) => vehicle.direction_id != null));
	function direction(vehicle: Vehicle) {
		const route = vehicle.route ? routes.get(vehicle.route) : null;
		const sign = display.directory.headsign(
			vehicle.route,
			vehicleHeadsign(route?.directions, vehicle.direction_id, vehicle.next_stop),
		);
		return sign ? display.toward(sign, locale) : null;
	}

	const lineOptions = $derived<ComboboxOption[]>(
		[...new Set(reporting.flatMap(({ route }) => (route ? [route] : [])))]
			.map((value) => {
				const label = display.lineName(value).label;
				return { value, label, search: foldSearchText(`${value} ${label}`) };
			})
			.sort((a, b) => compare(a.label, b.label)),
	);
	const reportingOptions = $derived<ComboboxOption[]>([
		{ value: 'reported', label: t('Reported', 'Signalés'), search: t('reported', 'signales') },
		{
			value: 'silent',
			label: t('Did not report', 'Sans signalement'),
			search: t('did not report', 'sans signalement'),
		},
	]);
	const canFilter = $derived(!untracked && (liveMode ? lineOptions.length > 0 : record?.canFilter));

	let query = $state(untrack(() => view.query));
	let pending = $state(false);
	let searchTyping = $state(false);
	let searchVersion = 0;
	let results = $state<HTMLElement>();
	let nextRow = $state<number | null>(null);
	const liveShown = $derived(Math.min(liveRows.length, view.shown));
	$effect(() => {
		if (
			nextRow === null ||
			pending ||
			(liveMode ? liveShown : recordRows.length) <= nextRow ||
			!results
		)
			return;
		const index = nextRow;
		void tick().then(() => {
			results?.querySelectorAll<HTMLAnchorElement>('tbody a')[index]?.focus();
			nextRow = null;
		});
	});
	const selectedFilter = $derived(liveMode ? lineFilter : view.reporting);
	const clearHref = $derived(clearFleetHref(location, liveMode));
	async function navigate(
		text: string,
		filter: string | null,
		replace = true,
		shown = fleetPageSize,
	) {
		const version = ++searchVersion;
		const next = writeFleetUrl(location, { query: text, filter, shown }, liveMode);
		try {
			if (next.href === location.href) return;
			pending = true;
			if (liveMode) replaceState(next, { ...page.state });
			else await goto(next, { replace, reset: false });
		} finally {
			if (version === searchVersion) pending = false;
		}
	}
	async function moreRows(count: number) {
		const index = liveMode ? liveShown : recordRows.length;
		nextRow = index;
		await navigate(view.query, selectedFilter, false, index + count);
	}

	const rowShape = $derived<RecordWaiting>({
		shape: 'rows',
		count: view.shown,
		lines: 1,
		lead: 'none',
	});
	const rowHeight = $derived(pendingBlockSize(rowShape));
	const count = $derived(liveMode ? liveRows.length : (record?.total ?? 0));
	const hasListing = $derived(liveMode ? Boolean(live?.vehicles) : Boolean(record));
	const summaryDetail = $derived.by(() => {
		if (liveMode) {
			const known = liveMatches.filter(
				(vehicle) => vehicle.status !== 'unknown' && vehicle.delay_min != null,
			).length;
			const unknown = liveMatches.length - known;
			return t(
				`: delay known for ${tally(known, locale)}, unknown for ${tally(unknown, locale)}.`,
				`\u00a0: retard connu pour ${tally(known, locale)}, inconnu pour ${tally(unknown, locale)}.`,
			);
		}
		if (!record?.reportingCounts) return '.';
		const { reported, didNotReport, unmeasured } = record.reportingCounts;
		const parts = [
			t(
				`${tally(reported, locale)} reported on a trip`,
				`${tally(reported, locale)} avec signalement en trajet`,
			),
		];
		if (didNotReport > 0)
			parts.push(
				t(
					`${tally(didNotReport, locale)} did not report`,
					`${tally(didNotReport, locale)} sans signalement`,
				),
			);
		if (unmeasured > 0)
			parts.push(
				t(
					`${tally(unmeasured, locale)} without a reading`,
					`${tally(unmeasured, locale)} sans mesure`,
				),
			);
		return `${t(': ', '\u00a0: ')}${parts.join(', ')}.`;
	});
	const countLabels = $derived(
		countTemplates(
			count,
			{
				singular: t('{count} vehicle listed', '{count} véhicule dans la liste') + summaryDetail,
				plural: t('{count} vehicles listed', '{count} véhicules dans la liste') + summaryDetail,
			},
			locale,
		),
	);
	const paging = $derived({
		showing: (shown: number, total: number) =>
			t(
				`Showing ${tally(shown, locale)} of ${tally(total, locale)}`,
				`${tally(shown, locale)} sur ${tally(total, locale)}`,
			),
		more: (count: number) =>
			t(`Show ${tally(count, locale)} more`, `Afficher ${tally(count, locale)} de plus`),
	});
	// The Live answer gives the count, so the Live subtitle is drawn whole in the server render.
	const subtitle = $derived(
		operator && !liveMode && record
			? `${operator}${t(': ', '\u00a0: ')}${countedUnit(record.fleet, 'vehicle', locale)}`
			: operator,
	);
	const sample = $derived(
		record
			? [
					record.daysInService === null
						? ''
						: `${countedUnit(record.daysInService, 'day', locale)} ${t('in service', 'en service')}`,
					// A trip two vehicles shared counts once for each, so the sum is named for that.
					record.trips === null ? '' : countedUnit(record.trips, 'trip-per-vehicle', locale),
					countedRecordDays(record.evidence, locale),
				]
					.filter(Boolean)
					.join(', ')
			: '',
	);
	const recordColumns = $derived<DataTableColumn<RecordRow>[]>([
		{
			key: 'days',
			header: t('Days in service', 'Jours en service'),
			numeric: true,
			cell: daysCell,
		},
		{ key: 'hours', header: t('Hours', 'Heures'), numeric: true, cell: hoursCell },
		{
			key: 'lines',
			header: t('Lines served', 'Lignes desservies'),
			numeric: true,
			cell: linesCell,
		},
		{ key: 'trips', header: t('Trips', 'Trajets'), numeric: true, cell: tripsCell },
	]);
	const liveColumns = $derived<DataTableColumn<LiveRow>[]>([
		{
			key: 'line',
			header: headings ? t('Line and direction', 'Ligne et direction') : t('Line', 'Ligne'),
			cell: lineCell,
			font: 'body',
		},
		{ key: 'status', header: t('Status', 'État'), cell: statusCell, width: '1%', font: 'body' },
		{
			key: 'report',
			header: t('Last report', 'Dernier signalement'),
			cell: reportCell,
			width: '1%',
		},
	]);
	const archiveLinks = $derived(recordSectionLinks(pinned, 'fleet'));
	// Before the first reading (also while the page is served) the list is loading, not unavailable.
	const liveLoading = $derived(
		!!live && !live.vehicles && live.familyStates.vehicles.phase !== 'failed',
	);
	// While the first rows load, the list keeps the room of a page of rows, so nothing below jumps.
	const waitingForRows = $derived(
		pending ||
			searchTyping ||
			(liveMode ? liveLoading : outcome.kind === 'pending' || outcome.kind === 'busy'),
	);
</script>

{#snippet filters(context: SurfaceRailContext)}
	{@const label = liveMode ? t('Line', 'Ligne') : t('Reporting', 'Signalement')}
	<RailCard
		label={t('Filter', 'Filtrer')}
		summary={(liveMode ? lineOptions : reportingOptions).find(
			(option) => option.value === selectedFilter,
		)?.label ?? t('All', liveMode ? 'Toutes' : 'Tous')}
		persistKey="transit:rail-vehicles-filter"
		style={railCardStyle}
	>
		<div class="w-full {railChoiceRow}">
			<p aria-hidden="true" class="text-small text-muted-foreground">{label}</p>
			<Combobox
				options={liveMode ? lineOptions : reportingOptions}
				value={selectedFilter || null}
				onValueChange={(value) => {
					void navigate(query, value, false);
					context.closeSheet();
				}}
				{label}
				placeholder={t('All', liveMode ? 'Toutes' : 'Tous')}
				clearLabel={t('Clear filter', 'Effacer le filtre')}
				emptyLabel={t('No match', 'Aucune correspondance')}
				fold={foldSearchText}
			/>
		</div>
	</RailCard>
{/snippet}

{#snippet daysCell(row: RecordRow)}
	{#if row.state === 'not_reporting'}
		<span class="inline-flex min-w-0 items-baseline gap-2 font-sans font-semibold"
			><StateMark state="not_reporting" {locale} hiddenLabel />{t(
				'Did not report',
				'Sans signalement',
			)}</span
		>
	{:else}<RecordTableValue
			{locale}
			text={row.days == null
				? null
				: periodDays
					? recordRatio(row.days, tally(periodDays, locale), locale)
					: tally(row.days, locale)}
			state={row.state ?? 'not_measured'}
		/>{/if}
{/snippet}
{#snippet hoursCell(row: RecordRow)}{#if row.state !== 'not_reporting'}<RecordTableValue
			{locale}
			text={row.hours == null ? null : hoursReading(row.hours, locale)}
			state={row.state ?? 'not_measured'}
		/>{/if}{/snippet}
{#snippet linesCell(row: RecordRow)}{#if row.state !== 'not_reporting'}<RecordTableValue
			{locale}
			text={row.lines == null ? null : tally(row.lines, locale)}
			state={row.state ?? 'not_measured'}
		/>{/if}{/snippet}
{#snippet tripsCell(row: RecordRow)}{#if row.state !== 'not_reporting'}<RecordTableValue
			{locale}
			text={row.trips == null ? null : tally(row.trips, locale)}
			state={row.state ?? 'not_measured'}
		/>{/if}{/snippet}
{#snippet lineCell({ vehicle }: LiveRow)}
	{#if vehicle.route}
		{@const toward = headings ? direction(vehicle) : null}
		<span class="inline-flex min-w-0 items-baseline gap-2">
			<span class="shrink-0"
				><RoutePlate code={display.lineName(vehicle.route).number ?? vehicle.route} /></span
			>
			{#if toward}<span class="min-w-0 font-sans [overflow-wrap:normal]">{toward}</span
				>{:else if headings}<span class="font-sans"><StateMark state="unknown" {locale} /></span
				>{/if}
		</span>
	{:else}<span class="font-sans"><StateMark state="unknown" {locale} /></span>{/if}
{/snippet}
{#snippet statusCell({ vehicle }: LiveRow)}
	<span class="font-sans">
		{#if vehicle.status === 'unknown' || vehicle.delay_min == null}<StateMark
				state="delay_unknown"
				{locale}
			/>
		{:else}<StatusMark
				status={vehicle.status}
				{...liveStatusWords(
					vehicle.status,
					liveDelayLabels(locale)[vehicle.status],
					vehicle.delay_min * 60,
					locale,
				)}
				class="@min-[38rem]:flex-nowrap! @min-[38rem]:whitespace-nowrap"
				style="overflow-wrap: normal; word-break: normal"
			/>{/if}
	</span>
{/snippet}
<!-- S9: on a phone the status keeps one line beside the number and plate. -->
{#snippet phoneStatus({ vehicle }: LiveRow)}
	<span class="phone-status font-sans font-normal whitespace-nowrap">
		{#if vehicle.status === 'unknown' || vehicle.delay_min == null}<StateMark
				state="delay_unknown"
				{locale}
			/>
		{:else}<StatusMark
				status={vehicle.status}
				{...liveStatusWords(
					vehicle.status,
					liveDelayLabels(locale)[vehicle.status],
					vehicle.delay_min * 60,
					locale,
				)}
				class="flex-nowrap! whitespace-nowrap"
			/>{/if}
	</span>
{/snippet}
{#snippet phoneDays(row: RecordRow)}<RecordTableValue
		{locale}
		text={row.days == null ? null : daysInService(row.days, periodDays, locale)}
		state={row.state ?? 'not_measured'}
	/>{/snippet}
{#snippet phonePlate({ vehicle }: LiveRow)}{#if vehicle.route}<span
			class="inline-block whitespace-nowrap"
			><RoutePlate code={display.lineName(vehicle.route).number ?? vehicle.route} /></span
		>{/if}{/snippet}
{#snippet reportCell({ vehicle }: LiveRow)}
	{@const report = vehicle.reported_utc || vehicle.updated_utc}
	{#if report && Number.isFinite(Date.parse(report))}<time
			datetime={report}
			class="@min-[38rem]:whitespace-nowrap"
			>{relativeReportAge((clock.serverNow - Date.parse(report)) / 1000, locale)}</time
		>
	{:else}<StateMark state="unknown" {locale} />{/if}
{/snippet}
{#snippet citation()}
	{#if record && data.period}<CiteBlock
			{locale}
			text={recordCitation({
				subject: data.seoTitle,
				section: sectionTitles.fleet[locale === 'fr' ? 1 : 0],
				period: data.period,
				href: archiveLinks.share,
				locale,
			})}
		/>{/if}
{/snippet}
{#snippet actions()}
	{#if liveMode}<a href={liveMap} class="inline-flex min-h-11 items-center text-primary underline"
			>{about.openMap}</a
		>
	{:else if record}<RecordActionGroup
			{locale}
			href={archiveLinks.share}
			files={[{ href: archiveLinks.csv, label: sectionTitles.fleet[locale === 'fr' ? 1 : 0] }]}
			{citation}
		/>{/if}
{/snippet}
{#snippet evidenceFoot()}{#if record}<RecordEvidenceLine
			{sample}
			note={t(
				'Days count dates with a position reported on a trip.',
				'Les jours comptés sont ceux où une position a été signalée pendant un trajet.',
			)}
		/>{/if}{/snippet}

{#snippet lead()}
	{#if liveMode && modeNotice}
		<LiveModeNotice notice={modeNotice} />
	{:else if liveMode && !untracked}
		<FleetLiveAnswer {locale} pending={liveLoading} withAction embedded>
			<RecordAnswer
				listing
				{locale}
				time={stamp}
				value={paused ? null : live?.vehicles ? tally(reporting.length, locale) : null}
				size="md"
				sentence={paused
					? paused.message
					: live?.vehicles
						? late
							? fleetLateSentence(reporting.length, late, locale)
							: singularCount(reporting.length, locale)
								? about.reportingOne
								: about.reporting
						: t(
								'Current vehicle activity is unavailable.',
								'L’activité actuelle des véhicules est indisponible.',
							)}
				{actions}
			/>
		</FleetLiveAnswer>
	{:else if untracked}
		<RecordAnswer
			listing
			{locale}
			value={null}
			state="not_tracked"
			sentence={untrackedVehiclesText(data.provider, locale)}
		/>
	{:else if outcome.kind === 'pending' || outcome.kind === 'busy'}
		<RecordPending {locale} shape="answer" busy={outcome.kind === 'busy'} />
	{:else}
		<RecordAnswer
			listing
			{locale}
			time={stamp}
			value={record?.fleet ? tally(record.active, locale) : null}
			size="md"
			sentence={record?.fleet
				? singularCount(record.active, locale)
					? t(
							'vehicle reported on a trip on these dates.',
							'véhicule a signalé une position pendant un trajet à ces dates.',
						)
					: t(
							'vehicles reported on a trip on these dates.',
							'véhicules ont signalé une position pendant un trajet à ces dates.',
						)
				: codesOnly
					? t('Find a vehicle by its ID.', 'Trouvez un véhicule par son identifiant.')
					: t('Find a vehicle by its number.', 'Trouvez un véhicule par son numéro.')}
			evidence={record
				? {
						sample,
						lastGood: answered(outcome)?.lastGood,
					}
				: undefined}
			actions={record ? actions : undefined}
		/>
	{/if}
{/snippet}

{#snippet summary()}
	{#if !(liveMode && (modeNotice || paused)) && (waitingForRows || hasListing)}
		<div class="fleet-summary" data-slot="fleet-summary">
			{#if waitingForRows}
				<Skeleton class="h-3 w-64 max-w-full" />
			{:else}
				<FilterSummary
					{count}
					countLabel={countLabels}
					{locale}
					clearLabel={t('Clear filters', 'Effacer les filtres')}
					canClear={Boolean(view.query || selectedFilter)}
					onClear={() => {
						query = '';
						void navigate('', null, false);
					}}
				/>
				{#if view.query || selectedFilter}<noscript
						><a href={clearHref}>{t('Clear filters', 'Effacer les filtres')}</a></noscript
					>{/if}
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet more()}
	<ShowMore
		shown={liveMode ? liveShown : recordRows.length}
		total={count}
		pageSize={fleetPageSize}
		labels={paging}
		onMore={(value) => void moreRows(value)}
	/>
{/snippet}

{#snippet fleetRows(moreAction: Snippet | undefined)}
	{#if liveMode && modeNotice}
		<p>
			{t(
				'The map still draws these lines and their stops from the schedule.',
				'La carte trace toujours ces lignes et leurs arrêts selon l’horaire.',
			)}
		</p>
		<a href={liveMap} class="inline-flex min-h-11 items-center text-primary underline"
			>{about.openMap}</a
		>
	{:else if untracked}
		<div class="grid gap-3">
			<p>
				{t(
					'Individual vehicles cannot be followed across dates or compared in the vehicle rankings.',
					'Le suivi des véhicules d’une date à l’autre et leur comparaison dans les classements sont indisponibles.',
				)}
			</p>
			<p>
				{t(
					'The live map and the records for lines and stops are still available.',
					'La carte en direct et les bilans des lignes et des arrêts restent disponibles.',
				)}
			</p>
			<a href={liveMap} class="inline-flex min-h-11 items-center text-primary underline"
				>{about.openMap}</a
			>
		</div>
	{:else}
		<section
			id={liveMode ? 'vehicles-live' : 'fleet'}
			aria-label={title}
			class="fleet-results min-w-0"
			class:record-fleet-results={!liveMode}
			data-reserved={waitingForRows || count === 0 || count >= view.shown ? '' : undefined}
			style:--fleet-rows-wide={rowHeight?.wide}
			style:--fleet-rows-phone={rowHeight?.phone}
			bind:this={results}
		>
			{#if waitingForRows}
				{#key data.fleet}<RecordPending
						{locale}
						live={liveMode}
						answer={data.fleet}
						shape={rowShape}
						busy={!liveMode && outcome.kind === 'busy'}
					/>{/key}
			{:else if liveMode && paused}
				<p role="status">{paused.message}</p>
			{:else if liveMode && !live?.vehicles}
				<p role="status">
					{t(
						'Live reports are temporarily unavailable.',
						'Les signalements en direct sont temporairement indisponibles.',
					)}
				</p>
			{:else if !liveMode && outcome.kind === 'unavailable' && outcome.connection === 'unreachable'}
				<RecordUnavailable {locale} retry={outcome.retry} />
			{:else if !liveMode && outcome.kind === 'unavailable'}
				<p role="status">{recordConnection[outcome.connection][locale]}</p>
			{:else if !count}
				<StateNotice
					presentation="frameless"
					role="status"
					title={view.query
						? codesOnly
							? t('No matching vehicle ID.', 'Aucun identifiant de véhicule correspondant.')
							: t('No matching vehicle number.', 'Aucun numéro de véhicule correspondant.')
						: t('No vehicles in this view.', 'Aucun véhicule dans cette vue.')}
				/>
			{:else if liveMode}
				<p>
					{delayUnknownNote('report', locale)}
				</p>
				<RecordDataTable
					{locale}
					{title}
					rowHeader={t('Vehicle', 'Véhicule')}
					compactName
					compactNameLong={liveRows.some((row) => row.label.length > 14)}
					columns={liveColumns}
					rows={liveRows.slice(0, liveShown)}
					value="status"
					pageSize={0}
					phone={{
						after: phonePlate,
						value: phoneStatus,
						line: ({ vehicle }) => {
							const toward = vehicle.route && headings ? direction(vehicle) : null;
							const report = vehicle.reported_utc || vehicle.updated_utc;
							return rowSentence(
								[
									toward,
									report &&
										Number.isFinite(Date.parse(report)) &&
										lastReport(
											relativeReportAge((clock.serverNow - Date.parse(report)) / 1000, locale),
											locale,
										),
								],
								locale,
							);
						},
					}}
				/>
				{@render moreAction?.()}
				{#if !headings}<p class="text-small text-muted-foreground">
						{noHeadingNote(locale)}
					</p>{/if}
			{:else}
				{#if reportedRows.length}<RecordDataTable
						{locale}
						title={sectionTitles.fleet[locale === 'fr' ? 1 : 0]}
						rowHeader={t('Vehicle', 'Véhicule')}
						compactName
						columns={recordColumns}
						rows={reportedRows}
						value="days"
						pageSize={0}
						phone={{
							value: phoneDays,
							line: (row) =>
								rowSentence(
									[
										row.hours != null && hoursInService(row.hours, locale),
										row.lines != null && countedUnit(row.lines, 'line', locale),
										row.trips != null && countedUnit(row.trips, 'trip', locale),
									],
									locale,
								),
						}}
					/>{/if}
				{#if silentRows.length}
					<p class="fleet-silent-line" data-slot="fleet-silent-line">
						{singularCount(silentCount, locale)
							? t(
									`${tally(silentCount, locale)} vehicle known to the feed did not report on these dates. That is not the same as out of service.`,
									`${tally(silentCount, locale)} véhicule connu du flux n’a rien transmis à ces dates. Cela ne veut pas dire qu’il était hors service.`,
								)
							: t(
									`${tally(silentCount, locale)} vehicles known to the feed did not report on these dates. That is not the same as out of service.`,
									`${tally(silentCount, locale)} véhicules connus du flux n’ont rien transmis à ces dates. Cela ne veut pas dire qu’ils étaient hors service.`,
								)}
					</p>
					<RecordDataTable
						{locale}
						title={t('Did not report on these dates', 'Sans signalement à ces dates')}
						rowHeader={t('Vehicle', 'Véhicule')}
						compactName
						rows={silentRows}
						pageSize={0}
						phone={{ empty: () => true, line: () => didNotReport(locale) }}
					/>
				{/if}
				{@render moreAction?.()}
			{/if}
		</section>
	{/if}
{/snippet}

{#snippet methodology()}
	{#if liveMode}<AboutLiveFigures
			{locale}
			{operator}
			healthLink={href('/status')}
			captureAge={health ? (feedAge(health)?.seconds ?? null) : undefined}
			captureText={paused && (!health || feedAge(health) == null) ? paused.message : undefined}
		/>
	{:else}
		<AboutFigures
			title={about.about}
			compact
			fields={[
				{
					key: 'period',
					label: about.period,
					text: data.period ? dateRange(data.period, locale) : null,
				},
				{
					key: 'counted',
					label: about.counted,
					text: t(
						'A day in service requires a position reported on a trip.',
						'Un jour en service exige une position signalée pendant un trajet.',
					),
				},
				{
					key: 'observed',
					label: about.observed,
					text: record?.coverageNote?.[locale] ?? null,
				},
				aboutMethodField(href('/metrics'), locale, [
					...(!untracked
						? [
								{
									href: href('/fleet-supply'),
									label: t('Fleet supply vs. schedule', 'Offre de véhicules et horaire prévu'),
								},
							]
						: []),
					{
						href: href('/blocks'),
						label: t('Blocks and vehicle shifts', 'Blocs et quarts de véhicules'),
					},
				]),
				{
					key: 'source',
					label: about.source,
					text: operator
						? `${about.feeds(agencyName(operator, page.data.provider))} ${about.recordStart(dateRange({ from: recordStart(page.data.provider), to: recordStart(page.data.provider) }, locale))}`
						: null,
				},
			]}
		/>
	{/if}
{/snippet}

<ListingScreen
	{locale}
	head={{ title: data.seoTitle, subtitle }}
	answer={lead}
	filters={canFilter ? filters : undefined}
	title={untracked
		? t('What changes without vehicle numbers', 'Ce qui change sans numéro de véhicule')
		: title}
	titleAside={untracked || liveMode ? undefined : stamp}
	search={untracked || (liveMode && modeNotice)
		? undefined
		: {
				url: location,
				exclude: ['shown'],
				appliedValue: view.query,
				immediate: liveMode,
				holdSync: pending,
				label: codesOnly
					? t('Vehicle ID', 'Identifiant du véhicule')
					: t('Vehicle number', 'Numéro de véhicule'),
				placeholder: codesOnly
					? t('Vehicle ID', 'Identifiant du véhicule')
					: t('Vehicle number', 'Numéro de véhicule'),
				description:
					codesNote ??
					t('The number painted on the vehicle.', 'Le numéro inscrit sur le véhicule.'),
				onApply: (value, replace) => navigate(value, selectedFilter, replace),
			}}
	bind:searchValue={query}
	bind:searchPending={searchTyping}
	{summary}
	resultCountText={waitingForRows || !hasListing || (liveMode && modeNotice)
		? ''
		: filterCountText(count, countLabels, locale)}
	children={fleetRows}
	{more}
	about={untracked ? undefined : methodology}
	card={{
		class:
			!untracked &&
			!liveMode &&
			!view.query &&
			!selectedFilter &&
			(waitingForRows || count >= fleetPageSize)
				? 'max-sm:min-h-[126.625rem] lg:min-h-[100.125rem]'
				: undefined,
		stampRule: !untracked,
		stampPending: false,
		evidence: !untracked && !liveMode ? evidenceFoot : undefined,
	}}
/>

<style>
	.fleet-summary {
		min-block-size: 1lh;
	}

	.fleet-silent-line {
		margin-block-start: var(--space-card-gap);
	}

	.fleet-results[data-reserved] {
		min-block-size: var(--fleet-rows-wide);
	}
	@media (width < 40rem) {
		.fleet-summary {
			min-block-size: 2lh;
		}

		.record-fleet-results {
			/* Phone rows include the secondary vehicle facts and their touch target. */
			--record-waiting-row-height: 5.25rem;
		}

		.fleet-results[data-reserved] {
			min-block-size: var(--fleet-rows-phone);
		}
	}
</style>
