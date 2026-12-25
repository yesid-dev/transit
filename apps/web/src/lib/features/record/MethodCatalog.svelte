<script lang="ts">
	import { whenAll, type Awaitable } from '#lib/site/ready.ts';
	import { onMount, untrack, type Snippet } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import {
		ChevronToggle,
		CollapsibleSection,
		HeadingPermalink,
		SectionIcon,
		SectionsToggle,
		TocNav,
		useSectionJump,
		type TocEntry,
	} from '@yesid/ui/brand';
	import * as Collapsible from '@yesid/ui/collapsible';
	import { ArticleHeader, DetailFrame, PageSection, PageSections } from '@yesid/ui/layout';
	import { Separator } from '@yesid/ui/separator';
	import { sectionsToggleCopy } from '#lib/components/shared/sectionsToggle.copy.ts';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import type { EngineResult, MethodEntry } from '#lib/server/engine.ts';
	import { longDate, pageCitation, recordCitation, registryUnitText } from '#lib/site/presenter.ts';
	import type { DateWindow } from '#lib/record/window.ts';
	import CiteBlock from './CiteBlock.svelte';
	import MethodCard from './MethodCard.svelte';
	import RecordActionGroup from './RecordActionGroup.svelte';
	import RecordAnswer from './RecordAnswer.svelte';
	import RecordPending from './RecordPending.svelte';
	import StateMark from './StateMark.svelte';
	import { methodCopy, methodRangeOrdering, methodReferenceStates } from './methodCatalog.copy.ts';
	import { buildMethodViews, dataUserFields, methodGroups, methodName } from './methodCatalogText';
	import { recordSectionLinks } from './recordLinks.ts';
	import { pinnedRecordUrl } from './recordScreen.ts';
	import { createSettledAwait } from './settledRecord.svelte.ts';
	import { choose, lastGoodNote, recordConnection, tally } from './recordText.ts';
	import { answered, recordOutcome } from './recordOutcome.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	let {
		catalog,
		locale,
		url,
		city,
		period,
	}: {
		catalog: Awaitable<EngineResult<MethodEntry[]>>;
		locale: Locale;
		url: URL;
		city: string;
		period: DateWindow | null;
	} = $props();

	const copy = $derived(methodCopy[locale]);
	const catalogue = $derived.by(() => {
		const language = locale;
		return whenAll([catalog], ([result]) => {
			// The catalog lists methods, not a city's Record: Day 1 has the same catalog.
			const outcome = recordOutcome(result);
			const arrived = answered(outcome);
			return {
				outcome,
				...(arrived ? methodGroups(arrived.answer, language) : { groups: [], extra: [] }),
			};
		});
	});
	const rangeFields = ['counts', 'exclusions', 'limits'] as const;
	const title = $derived(choose(locale, 'How we measure', 'Comment on mesure'));
	const canonical = $derived(new URL(url.pathname, url));
	const csvScope = $derived(pinnedRecordUrl(canonical, { city, period }));
	const navigation = useSectionJump(afterNavigate);
	let activeId = $state('method-overview');
	let reading = $state<HTMLElement>();
	let openDisclosures = $state<Record<string, boolean>>({});
	let ready = $state(false);
	let railPaired = $state(true);
	const supportingSections = new Set(['ranking-range', 'live-positions', 'about-transit']);

	onMount(() => {
		ready = true;
		const frame = reading?.closest<HTMLElement>('[data-slot="app-frame"]');
		if (!frame) return;
		// Keep enough room for the article when the frame compacts at larger text sizes.
		const sync = () => (railPaired = frame.dataset.railLayout !== 'compact');
		const observer = new MutationObserver(sync);
		observer.observe(frame, { attributeFilter: ['data-rail-layout'] });
		sync();
		return () => observer.disconnect();
	});

	const settledCatalogue = createSettledAwait(() => catalogue);
	const views = $derived(settledCatalogue());

	const toggle = $derived(sectionsToggleCopy[locale]);
	const hasMore = $derived(Boolean(views?.extra.length));
	const reserveMoreSlot = $derived(views === null || hasMore);
	const sectionDefs = $derived.by(() => {
		const raw = [
			{ id: 'method-overview', title: copy.overview.title },
			{ id: 'method-heading', title: copy.heading },
			...(reserveMoreSlot ? [{ id: 'more-methods', title: copy.more }] : []),
			{ id: 'ranking-range', title: copy.range.title },
			{ id: 'reading-states', title: copy.statesTitle },
			{ id: 'live-positions', title: copy.livePositions.title },
			{ id: 'record-limits-heading', title: copy.limitsTitle },
			{ id: 'about-transit', title: copy.about.title },
		];
		return raw.map((item, index) => ({
			...item,
			index,
			number: index + 1,
		}));
	});
	const sectionIndex = (id: string) => sectionDefs.find((item) => item.id === id)?.index ?? null;
	const visibleEntries: TocEntry[] = $derived(
		sectionDefs.map(({ id, title: entryTitle, number }) => ({
			id,
			title: entryTitle,
			level: 2,
			badge: { kind: 'number' as const, value: number },
			children: [],
		})),
	);

	const answerEntries = $derived(
		(views && answered(views.outcome)?.answer) || ([] as MethodEntry[]),
	);
	const allViews = $derived(
		views ? buildMethodViews([...views.groups, ...views.extra], locale) : [],
	);
	const byId = $derived(
		views
			? new Map(
					[...views.groups, ...views.extra].flatMap(({ entries }) =>
						entries.map((entry) => [entry.id, entry] as const),
					),
				)
			: new Map<string, MethodEntry>(),
	);
	const glanceFloors = $derived.by(() => {
		const onTime = answerEntries.find(
			(entry) => entry.id === 'on_time' && entry.minimum_sample > 0,
		);
		const tripsRun = answerEntries.find(
			(entry) => entry.id === 'trips_run' && entry.minimum_sample > 0,
		);
		const parts: string[] = [];
		if (onTime) parts.push(`${tally(onTime.minimum_sample, locale)} ${copy.glance.arrivalsUnit}`);
		if (tripsRun) parts.push(`${tally(tripsRun.minimum_sample, locale)} ${copy.glance.tripsUnit}`);
		const lineFloor = onTime?.ranking_floors?.line;
		const rankingParts: string[] = [];
		if (lineFloor?.classified && lineFloor.classified > 0) {
			rankingParts.push(`${tally(lineFloor.classified, locale)} ${copy.glance.arrivalsUnit}`);
		}
		if (lineFloor?.observed_trips && lineFloor.observed_trips > 0) {
			rankingParts.push(
				`${tally(lineFloor.observed_trips, locale)} ${copy.glance.observedTripsUnit}`,
			);
		}
		const rankingFloor = rankingParts.length ? rankingParts.join(', ') : null;
		return {
			sampleFloor: parts.length ? parts.join(' · ') : null,
			rankingFloor,
		};
	});

	function setDisclosure(id: string, open: boolean) {
		openDisclosures[id] = open;
	}

	function revealSection(id: string) {
		let section = document.getElementById(id)?.closest<HTMLElement>('[data-method-disclosure]');
		while (section && reading?.contains(section)) {
			openDisclosures[section.dataset.methodDisclosure!] = true;
			section = section.parentElement?.closest<HTMLElement>('[data-method-disclosure]');
		}
	}

	const jump = (id: string) => void navigation.jump(id, { beforeReveal: revealSection });
	$effect(() => {
		const id = url.hash.slice(1);
		if (reading && id && (views || document.getElementById(id))) {
			void untrack(() => navigation.jump(id, { beforeReveal: revealSection, behavior: 'auto' }));
		}
	});

	const contentsLabel = $derived(choose(locale, 'On this page', 'Sur cette page'));
	const permalinkLabel = $derived(
		choose(locale, 'Link to this section', 'Lien vers cette section'),
	);
</script>

{#snippet sectionCard(id: string, sectionTitle: string, body: Snippet, summaryText?: string)}
	{#snippet cardSummary()}
		<p class="m-0">{summaryText}</p>
	{/snippet}
	<section class="section-block" aria-labelledby={id}>
		<CollapsibleSection
			title={sectionTitle}
			index={sectionIndex(id)}
			anchor={id}
			permalink
			{permalinkLabel}
			summary={summaryText ? cardSummary : undefined}
			open={!supportingSections.has(id)}
			firstVisitClosed={supportingSections.has(id)}
			textSize="inherit"
		>
			<div class="article-body section-body">{@render body()}</div>
		</CollapsibleSection>
	</section>
{/snippet}

{#snippet archiveLink()}
	<a
		class="method-link inline-flex min-h-11 items-center"
		href={localizeHref('/metrics/archive', locale, city)}>{copy.archive}</a
	>
{/snippet}

{#snippet rankingRange()}
	{@const open = openDisclosures['ranking-range-notes'] ?? false}
	<dl class="method-parts">
		{#each rangeFields as field (field)}
			<div>
				<dt>{copy[field]}</dt>
				<dd>{copy.range[field]}</dd>
			</div>
		{/each}
	</dl>
	<div class="method-notes-section">
		<Collapsible.Root
			data-method-disclosure="ranking-range-notes"
			{open}
			onOpenChange={(value) => setDisclosure('ranking-range-notes', value)}
		>
			<h3 id="ranking-range-notes" aria-labelledby="ranking-range-notes-title">
				<Collapsible.Trigger
					class="method-section-trigger inline-flex min-h-11 max-w-full items-baseline gap-2 text-start print:min-h-0"
				>
					<span id="ranking-range-notes-title">{copy.dataUsers}</span>
					<ChevronToggle {open} direction="right" class="shrink-0 print:hidden" />
				</Collapsible.Trigger>
				<HeadingPermalink target="ranking-range-notes" label={permalinkLabel} />
			</h3>
			<Collapsible.Content>
				<div class="method-fold-body">
					<dl class="method-notes">
						{#each dataUserFields as field (field)}
							<div>
								<dt>{copy[field]}</dt>
								<dd>
									{field === 'ordering'
										? methodRangeOrdering(locale, city)
										: copy.range.dataUsers[field]}
								</dd>
							</div>
						{/each}
					</dl>
				</div>
			</Collapsible.Content>
		</Collapsible.Root>
	</div>
{/snippet}

{#snippet contactText(text: string, address: string)}
	{@const [before, after] = text.split(address)}
	{@const [name, domain] = address.split('@')}
	{before}{name}@<wbr />{domain}{after}
{/snippet}

{#snippet aboutTransit()}
	<dl class="method-parts method-about">
		{#each copy.about.fields as field (field.label)}
			<div>
				<dt>{field.label}</dt>
				{#if 'link' in field}
					{@const address = field.link.href.slice('mailto:'.length)}
					<dd>{@render contactText(field.text, address)}</dd>
					<dd>
						<a class="method-link inline-flex min-h-11 items-center" href={field.link.href}>
							<span class="min-w-0">{@render contactText(field.link.label, address)}</span>
						</a>
					</dd>
				{:else}
					<dd>{field.text}</dd>
				{/if}
			</div>
		{/each}
	</dl>
{/snippet}

{#snippet actions(entries: MethodEntry[])}
	{#snippet pageCite()}
		<CiteBlock {locale} text={pageCitation(title, null, canonical.href, locale)} />
	{/snippet}
	{#snippet citations()}
		{#each entries as entry (entry.id)}
			{@const share = recordSectionLinks(canonical, entry.id).share}
			<CiteBlock
				{locale}
				text={recordCitation({
					subject: title,
					details: [
						`${registryUnitText(entry.text[locale].definition, locale)} (${copy.since.toLocaleLowerCase(locale)} ${longDate(entry.since, locale)}).`,
					],
					href: share,
					locale,
				})}
			/>
		{/each}
	{/snippet}
	<RecordActionGroup
		{locale}
		href={canonical.href}
		citation={pageCite}
		figures={citations}
		print={() => window.print()}
		files={entries
			.filter((entry) => entry.csv_columns[locale].length)
			.map((entry) => ({
				href:
					period && entry.family !== 'operational_diagnostics'
						? recordSectionLinks(csvScope, entry.id).csv
						: undefined,
				label: methodName(entry, locale),
				columns: entry.csv_columns[locale].map((column) => registryUnitText(column, locale)),
			}))}
	/>
{/snippet}

{#snippet glanceCard(inFlow = false)}
	<div class="method-glance" data-testid={inFlow ? 'method-glance-mobile' : 'method-glance'}>
		<CollapsibleSection title={copy.glance.title} open={true} independent textSize="inherit">
			{#snippet icon()}
				<SectionIcon name="eye" />
			{/snippet}
			<div class="reading-support method-glance-body">
				<dl class="method-glance-facts" class:method-glance-facts--grid={inFlow}>
					<div>
						<dt>{copy.glance.onTimeLabel}</dt>
						<dd>{copy.glance.onTimeValue}</dd>
					</div>
					<div>
						<dt>{copy.glance.countedAtLabel}</dt>
						<dd>{copy.glance.countedAtValue}</dd>
					</div>
					{#if glanceFloors.sampleFloor}
						<div>
							<dt>{copy.glance.sampleFloorLabel}</dt>
							<dd>{glanceFloors.sampleFloor}</dd>
						</div>
					{/if}
					{#if glanceFloors.rankingFloor}
						<div>
							<dt>{copy.glance.rankingFloorLabel}</dt>
							<dd>{glanceFloors.rankingFloor}</dd>
						</div>
					{/if}
					<div>
						<dt>{copy.glance.missingLabel}</dt>
						<dd>{copy.glance.missingValue}</dd>
					</div>
				</dl>
				<Separator decorative />
				<ul class="method-glance-links" class:method-glance-links--inline={inFlow} role="list">
					<li>
						<a
							class="method-link inline-flex min-h-11 items-center"
							href={localizeHref('/download', locale, city)}>{copy.downloadPage}</a
						>
					</li>
					<li>
						<a
							class="method-link inline-flex min-h-11 items-center"
							href={localizeHref('/status', locale, city)}>{copy.glance.dataHealth}</a
						>
					</li>
					<li>
						{#if inFlow}
							{@render archiveLink()}
						{:else}
							<a
								class="method-link inline-flex min-h-11 items-center"
								href={localizeHref('/metrics/archive', locale, city)}
								>{copy.glance.previousMethod}</a
							>
						{/if}
					</li>
				</ul>
				{#if answerEntries.length}
					<Separator decorative />
					<div class="method-glance-actions">
						{@render actions(answerEntries)}
					</div>
				{/if}
			</div>
		</CollapsibleSection>
	</div>
{/snippet}

{#snippet glanceRail()}
	<div class="glance-column print:hidden">{@render glanceCard(false)}</div>
{/snippet}

<PageSections family="marketing" divider="hand-drawn">
	<PageSection>
		<DetailFrame
			class="reading-detail"
			rule="none"
			measure="story"
			railScroll
			right={railPaired ? glanceRail : undefined}
			aria-labelledby="method-title"
			bind:activeId
			toc={{
				entries: visibleEntries,
				navigation,
				onNavigate: jump,
				openAria: contentsLabel,
				closeAria: choose(locale, 'Close', 'Fermer'),
				counter: false,
				landFragments: true,
			}}
		>
			{#snippet header()}
				<div class="method-header">
					<ArticleHeader
						{title}
						titleId="method-title"
						backHref={localizeHref('/', locale, city)}
						backLabel={choose(locale, 'Overview', 'Aperçu')}
						accent="var(--primary)"
					>
						{#snippet controls()}
							<SectionsToggle copy={toggle} activeEffect="none" class="print:hidden" />
						{/snippet}
					</ArticleHeader>
				</div>
			{/snippet}

			{#snippet left()}
				<div class="toc-column print:hidden">
					<TocNav
						entries={visibleEntries}
						{activeId}
						{navigation}
						onNavigate={jump}
						heading={contentsLabel}
						counter={false}
					/>
					<div class="toc-archive-stack">
						<CollapsibleSection
							title={copy.glance.previousMethod}
							open={true}
							independent
							collapsible={false}
							textSize="inherit"
						>
							{#snippet icon()}
								<SectionIcon name="list" class="h-4 w-4 shrink-0 text-primary" />
							{/snippet}
							<div class="reading-support">
								<p class="method-archive">{@render archiveLink()}</p>
							</div>
						</CollapsibleSection>
					</div>
				</div>
			{/snippet}

			<div
				class="sections-column method-content"
				data-method-ready={ready ? '' : undefined}
				bind:this={reading}
			>
				<div
					class={railPaired ? 'section-block lg:hidden print:hidden' : 'section-block print:hidden'}
				>
					{@render glanceCard(true)}
				</div>

				{#snippet overviewBody()}
					<p class="method-lede">{copy.intro}</p>
					{#each copy.overview.paragraphs as paragraph (paragraph)}
						<p>{paragraph}</p>
					{/each}
				{/snippet}
				{@render sectionCard('method-overview', copy.overview.title, overviewBody)}

				{#snippet registryBody()}
					{#await catalogue}
						{#key catalog}<RecordPending
								shape={{ shape: 'tiles', count: 16 }}
								{locale}
								answer={catalog}
							/>{/key}
					{:then { outcome }}
						{@const arrived = answered(outcome)}
						{#if outcome.kind === 'busy'}<RecordPending {locale} busy />
						{:else if outcome.kind === 'unavailable'}
							<RecordAnswer
								value={null}
								sentence={recordConnection[outcome.connection][locale]}
								{locale}
							/>
						{:else if arrived}
							{#if arrived.lastGood}<p>{lastGoodNote[locale]}</p>{/if}
							{#if !arrived.answer.length}
								<p>
									{choose(
										locale,
										'No measures are listed yet.',
										'Aucune mesure n’est encore répertoriée.',
									)}
								</p>
							{:else}
								<p>
									{copy.files}
									<a class="method-link" href={localizeHref('/download', locale, city)}
										>{copy.downloadPage}</a
									>.
								</p>
								{#if views}
									{#each allViews.slice(0, views.groups.length) as view (view.group.id)}
										<MethodCard
											{view}
											{byId}
											{locale}
											{permalinkLabel}
											{openDisclosures}
											onDisclosureChange={setDisclosure}
											onJump={jump}
											showSeparator
										/>
									{/each}
								{/if}
							{/if}
						{/if}
					{/await}
				{/snippet}
				{@render sectionCard('method-heading', copy.heading, registryBody)}

				{#if views && views.extra.length}
					{#snippet moreMethodsBody()}
						{#each allViews.slice(views.groups.length) as view, index (view.group.id)}
							<MethodCard
								{view}
								{byId}
								{locale}
								{permalinkLabel}
								{openDisclosures}
								onDisclosureChange={setDisclosure}
								onJump={jump}
								showSeparator={index > 0}
							/>
						{/each}
					{/snippet}
					{@render sectionCard('more-methods', copy.more, moreMethodsBody)}
				{/if}

				{@render sectionCard('ranking-range', copy.range.title, rankingRange)}

				{#snippet statesBody()}
					<dl class="method-parts">
						{#each methodReferenceStates as state (state)}
							<div>
								<dt><StateMark {state} {locale} /></dt>
								<dd>{copy.states[state]}</dd>
							</div>
						{/each}
					</dl>
					<p>{copy.unknown}</p>
					<p>{copy.statesNote}</p>
				{/snippet}
				{@render sectionCard('reading-states', copy.statesTitle, statesBody)}

				{#snippet livePositionsBody()}
					<p>{copy.livePositions.intro}</p>
					<dl class="method-parts">
						{#each copy.livePositions.points as point (point.label)}
							<div>
								<dt>{point.label}</dt>
								<dd>{point.text}</dd>
							</div>
						{/each}
					</dl>
				{/snippet}
				{@render sectionCard('live-positions', copy.livePositions.title, livePositionsBody)}

				{#snippet limitsBody()}
					<ul class="method-limits list-outside list-disc ps-5">
						{#each copy.recordLimits as line (line)}<li>{line}</li>{/each}
					</ul>
				{/snippet}
				{@render sectionCard('record-limits-heading', copy.limitsTitle, limitsBody)}

				{@render sectionCard('about-transit', copy.about.title, aboutTransit, copy.about.summary)}

				<p class="site-print-citation hidden print:block">
					{choose(locale, `Source: ${PRODUCT_NAME}.`, `Source\u00a0: ${PRODUCT_NAME}.`)}
					{url.href}
				</p>
			</div>
		</DetailFrame>
	</PageSection>
</PageSections>

<style>
	@media (--desktop-min) {
		/* The server clearance covers the nav pill. AppFrame also reserves its trailing gap. */
		:global(html:not([data-hydrated])) .method-header {
			--chrome-offset: var(
				--app-frame-chrome-height,
				calc(var(--nav-clearance) + var(--chrome-gap))
			);
		}
	}

	.sections-column {
		position: relative;
		min-inline-size: 0;
	}

	.section-block {
		container-type: inline-size;
		margin-block-end: var(--space-card-gap);
	}

	.toc-column,
	.glance-column {
		max-inline-size: var(--size-detail-rail-max);
		padding-block-end: var(--space-card-gap);
	}

	.toc-archive-stack {
		margin-block-start: var(--space-card-gap);
	}

	.method-archive {
		margin: 0;
		font-size: var(--text-small);
	}

	/* Keep section permalinks at full tap size without overlapping the badge or chevron. */
	.sections-column :global(.section-permalink-host > .section-header) {
		padding-inline-end: calc(var(--size-tap-min) + calc(2 * var(--spacing)));
	}

	.sections-column :global(.section-permalink-host > a[data-slot='heading-permalink']) {
		inset-inline: auto 0;
		width: var(--size-tap-min);
		min-inline-size: var(--size-tap-min);
		min-block-size: var(--size-tap-min);
	}

	.sections-column :global(.section-permalink-host > a[data-slot='heading-permalink']::after) {
		width: 100%;
	}

	/* Enlarged text on a phone: narrow the card inset and stack the badge above the title. */
	@container (inline-size < 16rem) {
		.section-block :global([data-slot='card'].section-card) {
			--collapsible-pad-x: 0.5rem;
		}

		.section-block :global(.section-permalink-host > .section-header) {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			row-gap: calc(1 * var(--spacing));
			padding-inline-end: var(--collapsible-pad-x);
		}

		.section-block :global(.section-permalink-host > .section-header > [data-slot='badge']) {
			grid-area: 1 / 1;
			justify-self: start;
		}

		.section-block :global(.section-permalink-host > .section-header > .chevron) {
			grid-area: 1 / 2;
			justify-self: end;
			margin-inline-end: var(--size-tap-min);
		}

		.section-block :global(.section-permalink-host > .section-header > .section-title-group) {
			grid-area: 2 / 1 / 3 / -1;
		}

		.section-block :global(.section-permalink-host > a[data-slot='heading-permalink']) {
			inset-block: 0 auto;
			min-block-size: var(--size-tap-min);
		}
	}

	.method-glance-body {
		display: grid;
		gap: calc(2.5 * var(--spacing));
	}

	.method-glance-facts {
		display: grid;
		gap: calc(1.5 * var(--spacing));
		margin: 0;
		font-size: var(--text-small);
	}

	.method-glance-facts--grid {
		grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr));
		gap: calc(1.5 * var(--spacing)) calc(3 * var(--spacing));
	}

	.method-glance-facts > div {
		display: grid;
		gap: calc(0.25 * var(--spacing));
		align-content: start;
	}

	.method-glance-facts dt {
		font-size: var(--text-caption);
		color: var(--muted-foreground);
		font-weight: 600;
		line-height: 1.3;
	}

	.method-glance-facts dd {
		margin: 0;
		color: var(--foreground);
		font-weight: 500;
		line-height: 1.35;
	}

	.method-glance-links {
		display: grid;
		margin: 0;
		padding: 0;
		list-style: none;
		font-size: var(--text-small);
	}

	.method-glance-links--inline {
		display: flex;
		flex-wrap: wrap;
		column-gap: calc(4 * var(--spacing));
	}

	.method-glance-actions {
		min-inline-size: 0;
	}

	.method-glance-actions > :global([role='group']) {
		inline-size: 100%;
	}

	.section-body > p + p {
		margin-block-start: calc(2 * var(--spacing));
	}

	.method-fold-body,
	.method-notes-section {
		margin-block-start: calc(1.5 * var(--spacing));
	}

	.method-content .method-notes-section :global(h3) {
		margin-block: 0;
	}

	.method-parts,
	.method-notes,
	.method-limits {
		display: grid;
		gap: calc(2 * var(--spacing));
		margin-block: calc(1.5 * var(--spacing)) 0;
	}

	dt {
		font-weight: 600;
	}

	.method-link {
		color: var(--primary);
		text-decoration: underline;
	}

	.site-print-citation {
		--reading-prose-size: var(--text-small);
		margin-block-start: var(--space-card-gap);
	}

	@media print {
		.method-header {
			--manifesto: var(--background);
		}
	}
</style>
