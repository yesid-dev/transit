<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import type { StampProps } from '@yesid/ui/brand';
	import RecordBandBar from '../record/charts/RecordBandBar.svelte';
	import { Skeleton } from '@yesid/ui/skeleton';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordSkeleton from '../record/RecordSkeleton.svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { Manifest, NetworkFile } from '#lib/schemas/index.ts';
	import { createLiveStore, type LiveFamilyState } from '#lib/live/store.svelte.ts';
	import { feedAge, feedGap, feedRetained, feedWarning } from '#lib/live/feedHealth.ts';
	import { lateNotice, pauseNotice } from '#lib/live/liveNotice.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';
	import {
		alertsNotPublished,
		countedUnit,
		liveDataLateShort,
		liveDataPausedStatus,
		officialAlertsLabel,
		recordRatio,
		singularCount,
		tickingLiveStamp,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordDataTable, { type RecordTableRow } from '../record/RecordDataTable.svelte';
	import StateMark from '../record/StateMark.svelte';
	import { recordState } from '../record/recordStates';
	import { overviewCopy } from './overviewRecord.copy';
	import { OVERVIEW_LATE_LINE_LIMIT, tally } from './overviewRecord';
	import { selectLivePulse } from './homePulse';
	import { liveSummaryReaderFor, summaryAlertCount, summaryLateLines } from './liveSummaryReader';
	import LiveModeNotice from '#lib/components/shared/LiveModeNotice.svelte';

	let {
		locale,
		manifest,
		alertsAvailable,
		operator,
		officialAlertsUrl,
		operatorOf,
		link,
		onCaptureAge,
		onNetwork,
		routeType,
		routeTypesById,
		modeNotice,
	}: {
		locale: Locale;
		manifest: Manifest | null;
		alertsAvailable: boolean;
		operator: string;
		officialAlertsUrl?: string;
		/** The French form of the agency after "de", as the city declares it. */
		operatorOf?: string | null;
		link: (path: string, live?: boolean) => string;
		onCaptureAge?: (age: number | null) => void;
		/** Shares the card's reading with the page, which has no live store of its own; null when late. */
		onNetwork?: (network: NetworkFile | null) => void;
		/** The rail's Mode; the parent re-keys the card when it changes. */
		routeType?: number;
		routeTypesById?: ReadonlyMap<string, number | null | undefined>;
		/** The agency publishes no real-time data for the chosen vehicle type. */
		modeNotice?: { short: string; long: string };
	} = $props();

	const t = $derived(overviewCopy[locale]);
	const networkAvailable = $derived(manifest?.capabilities?.live_map === 'enabled');
	const display = transitDisplay();
	// The light live summary: the card's figures without the vehicle positions and alert texts.
	const live = untrack(() =>
		manifest
			? createLiveStore(manifest, liveSummaryReaderFor(routeType, routeTypesById), {
					families: [
						...(networkAvailable && !modeNotice ? (['network'] as const) : []),
						...(alertsAvailable ? (['alerts'] as const) : []),
					],
				})
			: null,
	);
	onMount(() => {
		live?.start();
		return () => live?.stop();
	});

	const pulse = $derived(selectLivePulse(live?.network ?? null, locale));
	const agency = $derived({ name: operator, frenchOf: operatorOf });
	const health = $derived(live?.familyStates.network.health);
	const alertHealth = $derived(live?.familyStates.alerts.health);
	const healthAge = $derived(health ? (feedAge(health)?.seconds ?? null) : null);
	$effect(() => onCaptureAge?.(healthAge));
	const paused = $derived(health ? pauseNotice([health], locale) : null);
	const late = $derived(
		health && !paused ? lateNotice([health], { agency, locale, countNoData: false }) : null,
	);
	$effect(() => onNetwork?.(late || paused ? null : (live?.network ?? null)));
	const alertPaused = $derived(alertHealth ? pauseNotice([alertHealth], locale) : null);
	const alertLate = $derived(
		alertHealth && !alertPaused
			? lateNotice([alertHealth], { agency, locale, countNoData: false })
			: null,
	);
	const distribution = $derived(paused ? undefined : live?.network?.status_dist);
	const lines = $derived(paused ? [] : summaryLateLines(live?.network));
	const generated = $derived(live?.network?.generated_utc);
	const stamp: StampProps = $derived(
		paused
			? {
					kind: 'live' as const,
					label: stampText(
						liveStamp({ ageSeconds: null, pausedLabel: paused.short }),
						locale,
						undefined,
					),
					late: false,
				}
			: tickingLiveStamp(generated ? new Date(generated) : new Date(Number.NaN), locale, {
					label: late
						? stampText(
								liveStamp({
									ageSeconds: late.ageSeconds,
									notResponding: true,
									lateLabel: late.short,
								}),
								locale,
								undefined,
							)
						: t.live,
					late: !!late || health?.state === 'failed-no-data',
				}),
	);
	function reading(
		value: number | null | undefined,
		family: LiveFamilyState | undefined,
		available: boolean,
	) {
		if (!available) return { kind: 'absent', state: 'no_live_data' } as const;
		if (value != null) return { kind: 'value', value } as const;
		if (!family || family.health.state === 'failed-no-data') return { kind: 'failed' } as const;
		if (!feedRetained(family.health) && (family.phase === 'idle' || family.phase === 'loading'))
			return { kind: 'pending' } as const;
		return { kind: 'absent', state: 'not_measured' } as const;
	}
	const reporting = $derived(
		reading(pulse?.reporting, live?.familyStates.network, networkAvailable),
	);
	const silent = $derived(
		reading(
			pulse?.silentReading ? pulse.silent : null,
			live?.familyStates.network,
			networkAvailable,
		),
	);
	const alerts = $derived(
		alertsAvailable
			? reading(summaryAlertCount(live?.alerts), live?.familyStates.alerts, true)
			: ({ kind: 'absent', state: 'not_published' } as const),
	);
	const statuses = ['early', 'on_time', 'late', 'unknown'] as const;
	const bands = $derived(
		distribution
			? statuses.map((status) => ({
					id: status,
					status,
					label:
						status === 'unknown'
							? recordState('delay_unknown')[locale]
							: status === 'on_time'
								? t.onTime
								: t[status],
					share: distribution[status],
					valueLabel: countedUnit(distribution[status], 'vehicle', locale),
				}))
			: [],
	);
</script>

{#snippet readingValue(
	entry: ReturnType<typeof reading> | { kind: 'absent'; state: 'not_published' },
)}
	{#if entry.kind === 'value'}{tally(entry.value, locale)}
	{:else if entry.kind === 'pending'}<Skeleton class="h-lh w-16 max-w-full" />
	{:else if entry.kind === 'failed'}<span>{t.unavailable}</span>
	{:else}<StateMark state={entry.state} {locale} />{/if}
{/snippet}

<!-- Service alerts stay readable when the chosen vehicle type has no real-time positions. -->
{#snippet alertsFact()}
	<FactRow
		label={t.alerts}
		busy={!alertPaused && alerts.kind === 'pending'}
		detail={!alertsAvailable
			? alertsNotPublished(agency, locale, Boolean(officialAlertsUrl))
			: alertPaused
				? undefined
				: alertLate
					? stampText(
							liveStamp({
								subject: 'alerts',
								ageSeconds: alertLate.ageSeconds,
								notResponding: true,
								lateLabel: alertLate.short,
							}),
							locale,
							undefined,
						)
					: alertHealth && feedRetained(alertHealth) && feedWarning(alertHealth) != null
						? stampText(
								liveStamp({
									subject: 'alerts',
									ageSeconds: feedAge(alertHealth)?.seconds ?? null,
									notResponding: true,
									lateLabel: liveDataLateShort(feedGap(alertHealth), agency, locale),
								}),
								locale,
								undefined,
							)
						: undefined}
	>
		{#if alertPaused}
			<span>{liveDataPausedStatus(alertPaused.pause, locale)}</span>
		{:else}
			{@render readingValue(alerts)}
		{/if}
	</FactRow>
{/snippet}

{#snippet alertsLink()}
	{#if alertsAvailable}<a
			class="inline-flex min-h-11 items-center text-primary underline"
			href={link('/alerts', true)}>{t.readAlerts}</a
		>{:else if officialAlertsUrl}<a
			class="inline-flex min-h-11 items-center text-primary underline"
			href={officialAlertsUrl}>{officialAlertsLabel(locale)}</a
		>{/if}
{/snippet}

<!-- No ticking Live stamp while the chosen vehicle type has no real-time positions. -->
<RecordCard
	interactive
	title={t.live}
	class="overview-live"
	stamp={modeNotice ? undefined : stamp}
	stampRule
	links={alertsAvailable || officialAlertsUrl ? alertsLink : undefined}
>
	<div class="live-readings" class:no-agency-alerts={!alertsAvailable}>
		{#if modeNotice}
			<LiveModeNotice notice={modeNotice} />
			<FactList class="mt-3">{@render alertsFact()}</FactList>
		{:else if reporting.kind === 'pending'}
			<RecordPending {locale} live>
				{#snippet skeleton()}
					<div class="grid min-w-0 gap-3" aria-hidden="true">
						<div class="grid min-h-16 content-start gap-2">
							<Skeleton class="h-12 w-28 max-w-full" />
							<Skeleton class="h-5 w-64 max-w-full" />
						</div>
						<RecordSkeleton shape="bands" />
						<RecordSkeleton shape={{ shape: 'facts', count: 2 }} />
						<div class="late-lines-waiting grid gap-3">
							<Skeleton class="h-6 w-48 max-w-full" />
							<RecordSkeleton shape={{ shape: 'table', rows: OVERVIEW_LATE_LINE_LIMIT }} />
						</div>
					</div>
				{/snippet}
			</RecordPending>
		{:else if paused}
			<div class="min-h-16">
				<RecordAnswer {locale} value={null} sentence={paused.message} />
			</div>
			{#if alertsAvailable}
				<FactList class="mt-3">
					{@render alertsFact()}
				</FactList>
			{/if}
		{:else}
			<div class="min-h-16">
				{#snippet lateMeta()}
					{#if late}<p>{late.message}</p>{/if}
				{/snippet}
				<RecordAnswer
					{locale}
					state={reporting.kind === 'absent' ? reporting.state : undefined}
					value={reporting.kind === 'value' ? tally(reporting.value, locale) : null}
					sentence={reporting.kind === 'failed'
						? t.liveUnavailable
						: reporting.kind === 'absent'
							? recordState(reporting.state)[locale]
							: late
								? singularCount(reporting.value, locale)
									? t.reportingLastOne
									: t.reportingLast
								: singularCount(reporting.value, locale)
									? t.reportingOne
									: t.reporting}
					meta={late && reporting.kind === 'value' ? lateMeta : undefined}
				/>
			</div>
			{#if bands.length}
				<div class="mt-3">
					<RecordBandBar
						label={bands.map(({ label, valueLabel }) => `${label}, ${valueLabel}`).join('. ')}
						{bands}
					/>
				</div>
			{/if}
			<FactList class="mt-3">
				<FactRow
					label={t.silent}
					busy={silent.kind === 'pending'}
					detail={silent.kind === 'value' ? pulse?.silentReading?.detail : undefined}
				>
					{#if silent.kind === 'value' && pulse?.silentReading}
						<span class="font-semibold tabular-nums">{pulse.silentReading.value}</span>
					{:else}
						{@render readingValue(silent)}
					{/if}
				</FactRow>
				{@render alertsFact()}
			</FactList>
			{#if lines.length}
				<h3 class="mt-4 font-semibold">{t.lateLines}</h3>
				{#snippet late(row: RecordTableRow & { late: string })}<strong>{row.late}</strong>{/snippet}
				<RecordDataTable
					{locale}
					title={t.lateLines}
					rowHeader={locale === 'fr' ? 'Ligne' : 'Line'}
					rows={lines.map((row) => {
						const line = display.lineName(row.id);
						return {
							id: row.id,
							label: line.name ?? line.label,
							plate: line.number ? { code: line.number } : line.name ? undefined : { code: row.id },
							href: link('/lines/' + encodeURIComponent(row.id), true),
							late: recordRatio(row.late, tally(row.total, locale), locale),
						};
					})}
					columns={[{ key: 'late', header: t.late, numeric: true, cell: late }]}
					value="late"
					rowAlign="middle"
					phone={{}}
				/>
			{/if}
		{/if}
	</div>
</RecordCard>

<style>
	/* Keep the timestamp's place in the header until the first capture supplies its age. */
	:global(.overview-live:has([data-record-pending]) header [data-slot='stamp']) {
		visibility: hidden;
	}
	@media (width >= 64rem) {
		/* Count, status bar, two facts, and up to three late lines. */
		.live-readings {
			min-block-size: 38.5rem;
		}
		/* Allow one more line to explain where the published notices come from. */
		.no-agency-alerts {
			min-block-size: 42rem;
		}
		@container (inline-size >= 32rem) {
			.no-agency-alerts {
				min-block-size: 41rem;
			}
		}
	}
</style>
