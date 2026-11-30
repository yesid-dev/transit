<script lang="ts">
	import { untrack } from 'svelte';
	import EntityDetail from '../EntityDetail.svelte';
	import type { TocEntry } from '@yesid/ui/brand';
	import { SurfaceRail } from '@yesid/ui/layout';
	import { ArticleSummaryLane } from '#lib/components/layout/index.ts';

	type TabKey = 'detail' | 'schedule' | 'reliability';

	let {
		mode = 'classic',
		sectionKey = 'entity-detail-harness-toc',
		withBanner = true,
		initialActive = 'detail',
	}: {
		mode?: 'classic' | 'article';
		sectionKey?: string;
		withBanner?: boolean;
		initialActive?: TabKey;
	} = $props();
	let active = $state<TabKey>(untrack(() => initialActive));

	const tabs = [
		{ key: 'detail', label: 'Detail' },
		{ key: 'schedule', label: 'Schedule' },
		{ key: 'reliability', label: 'Reliability' },
	] as const;
	const articleTocEntries: Partial<Record<TabKey, TocEntry[]>> = {
		detail: [{ id: 'detail-section', title: 'Detail section', level: 2, children: [] }],
		schedule: [{ id: 'schedule-section', title: 'Schedule section', level: 2, children: [] }],
	};
</script>

{#snippet articleHeader()}
	<header data-testid="article-cover">
		<a href="/lines">Article back</a>
		<h1>24 Sherbrooke</h1>
	</header>
{/snippet}

{#snippet classicHeader()}
	<h1 data-testid="classic-header">Line 24</h1>
{/snippet}

{#snippet banner()}
	<div>Service banner</div>
{/snippet}

{#snippet reliabilityRail()}
	<nav aria-label="Reliability controls">Reliability controls</nav>
{/snippet}

{#snippet reliabilityContent()}
	<section data-toc="reliability-section">
		<p>Reliability pane</p>
	</section>
{/snippet}

{#snippet pane(key: TabKey)}
	{#if key === 'reliability'}
		<div data-slot="reliability-rail-layout">
			<SurfaceRail
				rail={reliabilityRail}
				label="Reliability controls"
				openAria="Open reliability controls"
				closeAria="Close reliability controls"
			/>
			<div data-slot="reliability-rail-content">
				{#if mode === 'article' && withBanner && active === 'reliability'}
					<ArticleSummaryLane data-slot="reliability-rail-summary">
						{@render banner()}
					</ArticleSummaryLane>
				{/if}
				{@render reliabilityContent()}
			</div>
		</div>
	{:else}
		<section data-toc={`${key}-section`}>
			<p>{key === 'detail' ? 'Detail pane' : 'Schedule pane'}</p>
			{#if key === 'schedule'}
				<input aria-label="Schedule note" />
			{/if}
		</section>
	{/if}
{/snippet}

{#if mode === 'article'}
	<EntityDetail
		{articleHeader}
		banner={withBanner ? banner : undefined}
		{tabs}
		bind:active
		{pane}
		paneOwnedRailKeys={['reliability']}
		articleToc={{
			entries: articleTocEntries,
			heading: 'On this page',
			sectionKey,
			openAria: 'Open contents',
			closeAria: 'Close contents',
		}}
	/>
{:else}
	<EntityDetail
		kicker="LINE"
		header={classicHeader}
		banner={withBanner ? banner : undefined}
		{tabs}
		bind:active
		{pane}
		back={{ href: '/lines', label: 'Back to lines' }}
	/>
{/if}

<output data-testid="active-tab">{active}</output>
