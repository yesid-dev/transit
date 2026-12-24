<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import { DashboardGrid } from '@yesid/ui/layout';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { Manifest, NetworkFile } from '#lib/schemas/index.ts';
	import { frameLink } from '#lib/site/frameRoutes.ts';
	import { countedUnit } from '#lib/site/presenter.ts';
	import type { Awaitable } from '#lib/site/ready.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import { aboutTransitHref } from '../record/aboutMethodRow.ts';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordGroup from '../record/RecordGroup.svelte';
	import RecordScreen from '../record/RecordScreen.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import OverviewContribute from './OverviewContribute.svelte';
	import { mapEntry, type MapEntryPicture } from '../mapEntry/mapEntry.ts';
	import OverviewContent from './OverviewContent.svelte';
	import OverviewLiveCard from './OverviewLiveCard.svelte';
	import { overviewCopy } from './overviewRecord.copy.ts';

	type Totals = { lines: number; stops: number } | null;

	/*
	 * The Overview of a city that has no record period yet, as on its first capture day: the title,
	 * the introduction, the door to the live map, Live now, and the ways to help. It asks for no Record reading and prints no
	 * Record figure. In Record view the title carries the first-day card; in Live view that
	 * explanation sits beside Live now, where the Record card will be.
	 */
	let {
		locale,
		city,
		operator = city,
		cityOf = null,
		mode = 'record',
		provider,
		href,
		alertsAvailable = true,
		officialAlertsUrl,
		operatorOf,
		cities = [],
		cityGroups,
		manifest,
		totals = null,
		firstDay = null,
		routeType,
		routeTypesById,
		modeNotice,
		mapPicture = null,
	}: {
		locale: Locale;
		city: string;
		/** The city after a noun in French as its labels declare it ("du Grand Montréal"), when the catalog has it. */
		cityOf?: string | null;
		operator?: string;
		mode?: 'live' | 'record';
		provider: string;
		href: string;
		alertsAvailable?: boolean;
		officialAlertsUrl?: string;
		operatorOf?: string | null;
		cities?: readonly string[];
		cityGroups?: ComponentProps<typeof OverviewContent>['cityGroups'];
		manifest: Manifest | null;
		/** The timetable's size, shown beside the agency's name. */
		totals?: Awaitable<Totals>;
		/** Why Record has nothing yet, and when it will. */
		firstDay?: { title: string; text: string } | null;
		routeType?: number;
		routeTypesById?: ReadonlyMap<string, number | null | undefined>;
		modeNotice?: { short: string; long: string };
		/** The city's basemap picture for the door to the map. */
		mapPicture?: MapEntryPicture | null;
	} = $props();
	const t = $derived(overviewCopy[locale]);
	const entry = $derived(
		mapEntry({ kind: 'network' }, mode, {
			locale,
			city: provider,
			source: new URL(href),
			placement: 'overview',
			hasRecord: false,
			picture: mapPicture,
		}),
	);
	let liveCaptureAge = $state<number | null>(null);
	let liveNetwork = $state.raw<NetworkFile | null>(null);

	/** Links keep the page's own view and filters; `live` opens the target in Live now. */
	function link(path: string, live = false) {
		return frameLink(path, {
			locale,
			city: provider,
			source: new URL(href),
			...(live ? { mode: 'live' as const } : {}),
		});
	}
</script>

{#snippet liveCard()}
	{#key `${manifest?.provider}:${routeType ?? ''}`}
		<OverviewLiveCard
			{routeType}
			{routeTypesById}
			{modeNotice}
			{locale}
			{manifest}
			{alertsAvailable}
			{operator}
			{officialAlertsUrl}
			{operatorOf}
			{link}
			onCaptureAge={(age) => (liveCaptureAge = age)}
			onNetwork={(network) => (liveNetwork = network)}
		/>
	{/key}
{/snippet}

<RecordScreen class="min-w-0 wrap-break-word">
	<RecordGroup>
		{#await totals}
			<ScreenTitle title={t.title(city, cityOf)} subtitle={operator} />
		{:then counted}
			<ScreenTitle
				title={t.title(city, cityOf)}
				subtitle={counted
					? `${operator}${locale === 'fr' ? '\u00a0' : ''}: ${countedUnit(counted.lines, 'line', locale)}, ${countedUnit(counted.stops, 'stop', locale)}`
					: operator}
			/>
		{/await}
		<OverviewContent
			{locale}
			{cities}
			{cityGroups}
			{entry}
			network={liveNetwork}
			noLiveData={!!modeNotice}
		>
			{#if mode === 'live' && firstDay}
				<DashboardGrid
					gutter={false}
					minTile="max(22rem, calc((100% - var(--space-card-gap)) / 2))"
					class="overview-cards items-start"
					data-slot="screen-answer"
				>
					{@render liveCard()}
					<RecordCard title={firstDay.title}>
						<p data-slot="overview-first-day">{firstDay.text}</p>
					</RecordCard>
				</DashboardGrid>
			{:else}
				<div class="min-w-0" data-slot="screen-answer">{@render liveCard()}</div>
			{/if}
		</OverviewContent>
	</RecordGroup>
	<RecordGroup>
		<AboutLiveFigures
			{locale}
			{operator}
			healthLink={link('/status', true)}
			captureAge={liveCaptureAge}
		/>
	</RecordGroup>
	<RecordGroup>
		<OverviewContribute
			{locale}
			errorHref={aboutTransitHref(link('/metrics'))}
			downloadHref={link('/download')}
		/>
	</RecordGroup>
</RecordScreen>
