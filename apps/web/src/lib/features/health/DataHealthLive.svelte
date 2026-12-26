<script lang="ts">
	import type { Awaitable } from '#lib/site/ready.ts';
	import { page } from '$app/state';
	import RecordScreen from '#lib/features/record/RecordScreen.svelte';
	import RecordGroup from '#lib/features/record/RecordGroup.svelte';
	import type { DataTableColumn } from '@yesid/ui/table';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { CityId } from '#lib/schemas/types.ts';
	import type { CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
	import LiveCapture from '#lib/live/LiveCapture.svelte';
	import { pausedLiveStamp } from '#lib/live/liveNotice.ts';
	import { pausePlace } from '#lib/site/providerDisplay.ts';
	import {
		alertsNotPublished,
		officialAlertsLabel,
		singularCount,
		captureAge,
		captureFacts,
		tickingLiveStamp,
		recordRatio,
	} from '#lib/site/presenter.ts';
	import RecordDataTable from '../record/RecordDataTable.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import { localizeHref } from '#lib/i18n/index.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import { aboutTransitHref } from '../record/aboutMethodRow.ts';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import StateMark from '../record/StateMark.svelte';
	import { choose } from '../record/recordText.ts';
	import AgencyCapabilitiesList from './AgencyCapabilitiesList.svelte';
	import { readDataHealthFeeds, type DataHealthFeedRow } from './dataHealthLive.ts';
	import FeedValidationCard from './FeedValidationCard.svelte';
	import type { FeedValidationReport } from '#lib/schemas/feed_validation.ts';
	import {
		agencyCapabilities,
		capabilitySummary,
		type CapabilityProvider,
	} from '#lib/site/providerCapabilities.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	let {
		city,
		capture,
		subject,
		operator,
		operatorOf,
		alerts = { tracked: true },
		provider = null,
		feedValidation = null,
		timeZone,
		locale,
	}: {
		city: CityId | null;
		capture: Awaitable<CaptureSnapshot | null>;
		subject: string;
		operator: string;
		operatorOf?: string | null;
		alerts?: { tracked: boolean; officialUrl?: string };
		/** The city's catalog entry, for what its agency publishes. */
		provider?: CapabilityProvider | null;
		/** The city's published feed audit, when it has one. */
		feedValidation?: Awaitable<FeedValidationReport | null>;
		timeZone?: string;
		locale: Locale;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const table = $derived(
		t('When each feed was last received', 'Dernière réception de chaque flux'),
	);
	const hold = $derived(
		t(
			'A late feed is held: the screens keep showing what was last received, and say so.',
			'Si un flux est en retard, les écrans conservent les dernières données reçues et le signalent.',
		),
	);
	const labels = $derived({
		no_live_data: t('No live data', 'Aucune donnée en direct'),
		unknown: t('Unknown', 'Inconnu'),
		not_measured: t('Not measured', 'Non mesuré'),
	});

	type FeedRow = DataHealthFeedRow;
	const feedColumns = $derived<DataTableColumn<FeedRow>[]>([
		{ key: 'age', header: t('Last received', 'Dernière réception'), cell: ageCell },
		{ key: 'cadence', header: t('Expected', 'Fréquence prévue'), cell: cadenceCell, font: 'body' },
		{ key: 'state', header: t('State', 'État'), cell: stateCell, font: 'body' },
	]);
	const feedShape = { shape: 'table', rows: 4 } as const;
</script>

{#snippet ageCell(row: FeedRow)}{row.age}{/snippet}
{#snippet cadenceCell(row: FeedRow)}{row.cadence}{/snippet}
{#snippet stateCell(row: FeedRow)}{row.state}{/snippet}

<!-- An agency that publishes no notices says so inside the feed card, beside its other feeds. -->
{#snippet alertsGap()}
	{#if !alerts.tracked}
		<div class="mt-3 grid gap-1" data-slot="alerts-not-published">
			<p class="font-semibold">{t('Service alerts', 'Avis de service')}</p>
			<p>
				<StateMark state="not_published" {locale} />{t(':', '\u00a0:')}
				{alertsNotPublished(
					{ name: operator, frenchOf: operatorOf },
					locale,
					Boolean(alerts.officialUrl),
				)}
			</p>
			{#if alerts.officialUrl}<a
					class="inline-flex min-h-11 items-center text-primary underline"
					href={alerts.officialUrl}>{officialAlertsLabel(locale)}</a
				>{/if}
		</div>
	{/if}
{/snippet}

{#snippet about(text: string | null)}
	<AboutLiveFigures
		{locale}
		{operator}
		scope={t(
			`The state of each feed when ${PRODUCT_NAME} last received it.`,
			'L’état de chaque flux à sa dernière réception.',
		)}
		statusLabel={t('How a feed gets its state', 'Comment est déterminé l’état d’un flux')}
		definition={t(
			`A feed is fresh while the data ${PRODUCT_NAME} last received is within its freshness window.`,
			'Un flux reste à jour tant que les dernières données reçues respectent le délai de fraîcheur.',
		)}
		errorLink={aboutTransitHref(localizeHref('/metrics', locale, city ?? undefined))}
		captureText={text ?? labels.no_live_data}
		additionalFields={provider
			? [
					{
						key: 'publishes',
						label: t('What the agency publishes', 'Ce que publie la société'),
						text: capabilitySummary(agencyCapabilities(provider, locale), locale),
					},
				]
			: []}
	/>
{/snippet}

<RecordScreen class="min-w-0">
	<div data-slot="screen-content">
		<LiveCapture {capture} {city}>
			{#snippet pending()}
				<RecordGroup
					><ScreenTitle title={t('Data health', 'Santé des données')} subtitle={subject} />
					<div data-slot="screen-answer"><RecordPending {locale} live shape="answer" /></div>
					<RecordCard title={table} stampRule reserve={feedShape}
						><RecordPending {locale} live shape={feedShape} /></RecordCard
					></RecordGroup
				>
				<RecordGroup>{@render about(null)}</RecordGroup>
			{/snippet}
			{#snippet children(snapshot, now)}
				{@const place = pausePlace(page.data.provider)}
				{@const {
					rows: feedRows,
					freshCount,
					pausedCount,
					paused,
					lateNames,
					lastCapture,
				} = readDataHealthFeeds(snapshot, now, locale, place)}
				{@const schedule = snapshot?.schedule}
				{@const allPaused = Boolean(
					paused && feedRows.length > 0 && pausedCount === feedRows.length,
				)}
				{@const late = lateNames.join(', ')}
				{@const stamp =
					allPaused && paused
						? pausedLiveStamp(paused, locale)
						: snapshot
							? tickingLiveStamp(new Date(snapshot.published_at), locale, { now })
							: undefined}
				<RecordGroup>
					<ScreenTitle title={t('Data health', 'Santé des données')} subtitle={subject} />
					<div data-slot="screen-answer">
						<RecordAnswer
							{locale}
							value={allPaused
								? null
								: feedRows.length
									? recordRatio(freshCount, String(feedRows.length), locale)
									: null}
							state={allPaused ? undefined : feedRows.length ? undefined : 'no_live_data'}
							sentence={allPaused && paused
								? paused.message
								: feedRows.length
									? late
										? t(
												`live feeds are fresh. Late: ${late}.`,
												`${singularCount(freshCount, locale) ? 'flux en direct est à jour' : 'flux en direct sont à jour'}. En retard\u00a0: ${late}.`,
											)
										: t(
												'live feeds are fresh.',
												singularCount(freshCount, locale)
													? 'flux en direct est à jour.'
													: 'flux en direct sont à jour.',
											)
									: labels.no_live_data}
							time={stamp}
						/>
					</div>
					<div class="grid min-w-0 gap-4">
						<RecordCard
							title={table}
							stampRule
							reserve={feedShape}
							interactive={Boolean(provider) || (!alerts.tracked && Boolean(alerts.officialUrl))}
						>
							{#if feedRows.length || schedule}
								<RecordDataTable
									{locale}
									title={table}
									rowHeader={t('Feed', 'Flux')}
									columns={feedColumns}
									rows={[
										...feedRows,
										...(schedule
											? [
													{
														id: 'schedule',
														label: t('Schedule', 'Horaire'),
														age: captureAge(schedule.captured_at, now, locale) ?? labels.unknown,
														cadence: t(
															'when the agency publishes',
															'à la publication par la société de transport',
														),
														state: schedule.effective_date
															? t('In use', 'En vigueur')
															: labels.not_measured,
														facts: captureFacts(
															captureAge(schedule.captured_at, now, locale),
															t(
																'when the agency publishes',
																'à la publication par la société de transport',
															),
															null,
															locale,
														),
													},
												]
											: []),
									]}
									scrollMinWidth="24rem"
									value="state"
									phone={{ line: (row) => row.facts }}
								/>
								<p class="mt-3 text-small text-muted-foreground">{hold}</p>
							{:else}<StateMark state="no_live_data" {locale} />{/if}
							{@render alertsGap()}
							{#if provider}<AgencyCapabilitiesList
									{provider}
									{locale}
									title={t('What this agency publishes', 'Ce que publie cette société')}
								/>{/if}
						</RecordCard>
					</div>
					<FeedValidationCard
						validation={feedValidation}
						{locale}
						{timeZone}
						agency={{ name: operator, frenchOf: operatorOf }}
					/>
				</RecordGroup>
				<RecordGroup>
					{@render about(
						captureAge(lastCapture ?? null, now, locale, { short: false }) ??
							(allPaused && paused ? paused.message : null),
					)}
				</RecordGroup>
			{/snippet}
		</LiveCapture>
	</div>
</RecordScreen>
