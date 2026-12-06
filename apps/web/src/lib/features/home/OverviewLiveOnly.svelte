<script lang="ts">
	import type { ComponentProps } from 'svelte';
	import { DashboardGrid } from '@yesid/ui/layout';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import type { Manifest } from '#lib/schemas/index.ts';
	import { carryFrameState } from '#lib/site/frameState.ts';
	import { countedUnit } from '#lib/site/presenter.ts';
	import type { Awaitable } from '#lib/site/ready.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordGroup from '../record/RecordGroup.svelte';
	import RecordScreen from '../record/RecordScreen.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import OverviewContribute from './OverviewContribute.svelte';
	import OverviewIntro from './OverviewIntro.svelte';
	import OverviewLiveCard from './OverviewLiveCard.svelte';
	import { overviewCopy } from './overviewRecord.copy.ts';

	type Totals = { lines: number; stops: number } | null;

	/*
	 * The Overview of a city that has no record period yet, as on its first capture day: the title,
	 * the introduction, Live now, and the ways to help. It asks for no Record reading and prints no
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
		cityGroups?: ComponentProps<typeof OverviewIntro>['cityGroups'];
		manifest: Manifest | null;
		/** The timetable's size, shown beside the agency's name. */
		totals?: Awaitable<Totals>;
		/** Why Record has nothing yet, and when it will. */
		firstDay?: { title: string; text: string } | null;
		routeType?: number;
		routeTypesById?: ReadonlyMap<string, number | null | undefined>;
		modeNotice?: { short: string; long: string };
	} = $props();
	const t = $derived(overviewCopy[locale]);
	let liveCaptureAge = $state<number | null>(null);

	/** Links keep the page's own view and filters; `live` opens the target in Live now. */
	function link(path: string, live = false) {
		const source = new URL(href);
		if (live) source.searchParams.set('frameMode', 'live');
		return carryFrameState(localizeHref(path, locale, provider), source);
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
		<div class="screen-content" data-slot="screen-content">
			<OverviewIntro {locale} {cities} {cityGroups} />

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
		</div>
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
			errorHref={`${link('/metrics')}#about-transit`}
			downloadHref={link('/download')}
		/>
	</RecordGroup>
</RecordScreen>

<style>
	.screen-content {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-card-gap);
		min-inline-size: 0;
	}
	/* Keep the empty second track while the browser parses the first card. */
	.screen-content :global(.overview-cards) {
		grid-template-columns: repeat(auto-fill, minmax(min(var(--min-tile), 100%), 1fr));
	}
</style>
