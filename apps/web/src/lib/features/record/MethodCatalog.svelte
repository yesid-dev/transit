<script lang="ts">
	import { isSettled, whenAll, type Awaitable } from '#lib/site/ready.ts';
	import { onMount, untrack, type Snippet } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import { ChevronToggle, HeadingPermalink, useSectionJump, type TocEntry } from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import * as Collapsible from '@yesid/ui/collapsible';
	import { ArticleHeader, DetailFrame } from '@yesid/ui/layout';
	import { sections } from '@yesid/ui/state';
	import { sectionsToggleCopy } from '#lib/components/shared/sectionsToggle.copy.ts';
	import { localizeHref, type Locale } from '#lib/i18n/index.ts';
	import type { EngineResult, MethodEntry } from '#lib/server/engine.ts';
	import { frameHref } from '#lib/site/frameState.ts';
	import { longDate, pageCitation, registryUnitText, versionNumber } from '#lib/site/presenter.ts';
	import type { DateWindow } from '#lib/v1/history/window.ts';
	import RecordActionGroup from './RecordActionGroup.svelte';
	import CiteBlock from './CiteBlock.svelte';
	import RecordAnswer from './RecordAnswer.svelte';
	import RecordPending from './RecordPending.svelte';
	import StateMark from './StateMark.svelte';
	import { methodCopy, methodReferenceStates } from './methodCatalog.copy.ts';
	import {
		buildMethodViews,
		dataUserFields,
		methodGroups,
		methodName,
		sameAsName,
		type DataUserNote,
		type FieldPart,
		type GroupView,
	} from './methodCatalogText';
	import { recordSectionLinks } from './recordLinks.ts';
	import { choose, lastGoodNote, recordConnection, tally } from './recordText.ts';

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
		return whenAll([catalog], ([result]) => ({
			result,
			...(result.kind === 'answer'
				? methodGroups(result.answer, language)
				: { groups: [], extra: [] }),
		}));
	});
	const rangeFields = ['counts', 'exclusions', 'limits'] as const;
	const title = $derived(choose(locale, 'How we measure', 'Comment on mesure'));
	const canonical = $derived(new URL(url.pathname, url));
	const csvScope = $derived.by(() => {
		const selected = new URL(canonical);
		selected.searchParams.set('provider', city);
		return new URL(
			frameHref(selected, { mode: 'record', period: period && { ...period, preset: null } }),
			url,
		);
	});
	const navigation = useSectionJump(afterNavigate);
	let activeId = $state('method-heading');
	let reading = $state<HTMLElement>();
	let openSections = $state<Record<string, boolean>>({});
	let bulkOpen = $state<boolean>();
	let ready = $state(false);
	let railPaired = $state(true);
	const bulkExpanded = $derived(bulkOpen ?? true);
	const supportingSections = new Set(['ranking-range', 'about-transit']);
	const isOpen = (id: string, level: number) =>
		openSections[id] ?? (level === 2 && (bulkOpen ?? !supportingSections.has(id)));
	onMount(() => {
		const { sectionsSaved, sectionsChoice } = document.documentElement.dataset;
		if (sectionsSaved !== undefined) bulkOpen = sectionsChoice === 'expanded';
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
	type Catalogue = Awaited<typeof catalogue>;
	let delivered = $state<{ request: Promise<Catalogue>; value: Catalogue }>();
	const views = $derived(
		isSettled(catalogue) ? catalogue : delivered?.request === catalogue ? delivered.value : null,
	);
	$effect(() => {
		const request = catalogue;
		if (isSettled(request)) return;
		let current = true;
		void request.then((value) => {
			if (current) delivered = { request, value };
		});
		return () => {
			current = false;
		};
	});
	const toggle = $derived(sectionsToggleCopy[locale]);
	const hasMore = $derived(Boolean(views?.extra.length));
	const tocEntries: TocEntry[] = $derived([
		{ id: 'method-heading', title: copy.heading, level: 2, children: [] },
		{ id: 'more-methods', title: copy.more, level: 2, children: [] },
		{ id: 'ranking-range', title: copy.range.title, level: 2, children: [] },
		{ id: 'reading-states', title: copy.statesTitle, level: 2, children: [] },
		{ id: 'record-limits-heading', title: copy.limitsTitle, level: 2, children: [] },
		{ id: 'about-transit', title: copy.about.title, level: 2, children: [] },
	]);
	const visibleEntries = $derived(tocEntries.filter(({ id }) => id !== 'more-methods' || hasMore));

	function revealSection(id: string) {
		let section = document.getElementById(id)?.closest<HTMLElement>('[data-method-disclosure]');
		while (section && reading?.contains(section)) {
			openSections[section.dataset.methodDisclosure!] = true;
			section = section.parentElement?.closest<HTMLElement>('[data-method-disclosure]');
		}
	}

	function setAll(next: boolean) {
		bulkOpen = next;
		openSections = Object.fromEntries(
			Object.entries(openSections).filter(([id]) => id.endsWith('-notes')),
		);
		if (next) sections.expandAll();
		else sections.collapseAll();
	}

	const jump = (id: string) => void navigation.jump(id, { beforeReveal: revealSection });
	$effect(() => {
		const id = url.hash.slice(1);
		if (reading && id && (views || document.getElementById(id))) {
			void untrack(() => navigation.jump(id, { beforeReveal: revealSection, behavior: 'auto' }));
		}
	});

	const summaryKey = (text: string) =>
		text
			.normalize('NFC')
			.trim()
			.replace(/[.!?]+$/u, '')
			.toLocaleLowerCase(locale);
	const contentsLabel = $derived(choose(locale, 'On this page', 'Sur cette page'));
	const permalinkLabel = $derived(
		choose(locale, 'Link to this section', 'Lien vers cette section'),
	);
</script>

{#snippet heading(id: string, name: string, level: 2 | 3 | 4)}
	<svelte:element
		this={`h${level}`}
		{id}
		aria-labelledby={id + '-title'}
		class={level === 2 ? 'section-title' : undefined}
	>
		<span id={id + '-title'}>{name}</span>
		<HeadingPermalink target={id} label={permalinkLabel} />
	</svelte:element>
{/snippet}

{#snippet foldedSection(
	id: string,
	name: string,
	details: Snippet,
	level: 2 | 3 | 4,
	summary?: string,
)}
	{@const open = isOpen(id, level)}
	<Collapsible.Root
		data-method-disclosure={id}
		data-method-bulk={level === 2 ? '' : undefined}
		{open}
		onOpenChange={(value) => (openSections[id] = value)}
	>
		<svelte:element
			this={`h${level}`}
			{id}
			aria-labelledby={id + '-title'}
			class={level === 2 ? 'section-title' : undefined}
		>
			<Collapsible.Trigger
				class="method-section-trigger inline-flex min-h-11 max-w-full items-baseline gap-2 text-start print:min-h-0"
				aria-describedby={summary ? id + '-summary' : undefined}
			>
				<span id={id + '-title'}>{name}</span>
				<ChevronToggle {open} direction="right" class="shrink-0 print:hidden" />
			</Collapsible.Trigger>
			<HeadingPermalink target={id} label={permalinkLabel} />
		</svelte:element>
		{#if summary}<p id={id + '-summary'}>{summary}</p>{/if}
		<Collapsible.Content class={level === 2 ? 'method-bulk-content' : undefined}>
			<div class="method-fold-body">{@render details()}</div>
		</Collapsible.Content>
	</Collapsible.Root>
{/snippet}

{#snippet archiveLink()}
	<a
		class="method-link inline-flex min-h-11 items-center"
		href={localizeHref('/metrics/archive', locale, city)}>{copy.archive}</a
	>
{/snippet}

{#snippet fieldList(
	parts: readonly FieldPart[],
	byId: Map<string, MethodEntry>,
	minimumSample: number | null,
	rankingMinimumSample: number | null,
	since: string | null,
)}
	{#if parts.length || minimumSample != null || rankingMinimumSample != null || since}
		<dl class="method-parts">
			{#each parts as part (part.field)}
				<div>
					<dt>{copy[part.field]}</dt>
					{#if part.lead}<dd>{part.lead}</dd>{/if}
					{#if part.shared.length}
						<dd>
							{copy.sameAs}
							{#each part.shared as owner, index (owner)}{#if index > 0},
								{/if}<a class="method-link" href={'#' + owner}
									>{sameAsName(byId.get(owner)!, locale)}</a
								>{/each}.
						</dd>
					{/if}
				</div>
			{/each}
			{#if minimumSample != null}
				<div>
					<dt>{copy.minimum}</dt>
					<dd>{tally(minimumSample, locale)}</dd>
				</div>
			{/if}
			{#if rankingMinimumSample != null}
				<div>
					<dt>{copy.rankingMinimum}</dt>
					<dd>{tally(rankingMinimumSample, locale)}</dd>
				</div>
			{/if}
			{#if since}
				<div>
					<dt>{copy.since}</dt>
					<dd><time datetime={since}>{longDate(since, locale)}</time></dd>
				</div>
			{/if}
		</dl>
	{/if}
{/snippet}

{#snippet dataUsersDisclosure(id: string, notes: readonly DataUserNote[])}
	{#if notes.length}
		<div class="method-notes-section">
			{#snippet notesBody()}
				<dl class="method-notes">
					{#each notes as note, index (index)}
						<div>
							{#if note.label || note.field}
								<dt>
									{#if note.label && note.field}{note.label} · {copy[
											note.field
										]}{:else if note.label}{note.label}{:else if note.field}{copy[note.field]}{/if}
								</dt>
							{/if}
							<dd>{note.text}</dd>
						</div>
					{/each}
				</dl>
			{/snippet}
			{@render foldedSection(id + '-notes', copy.dataUsers, notesBody, 4)}
		</div>
	{/if}
{/snippet}

{#snippet methodCard(id: string, content: Snippet, tocId?: string, interactive = true)}
	<Card
		edge="neutral"
		textSize="inherit"
		{interactive}
		data-record-group
		data-toc={tocId}
		class={[
			'method-section section-card px-(--method-card-inset) py-3 pt-3! sm:px-6 print:border-0 print:p-0!',
			id === 'about-transit' && 'pb-0',
		]}
	>
		<section aria-labelledby={id + '-title'}>{@render content()}</section>
	</Card>
{/snippet}

{#snippet familySection(view: GroupView, byId: Map<string, MethodEntry>)}
	{@const id = view.group.id === 'on_time' ? 'family-on_time' : view.group.id}
	{@const name =
		view.group.id === 'on_time'
			? choose(locale, 'On-time performance', 'Ponctualité')
			: view.group.name}
	{#snippet familyDetails()}
		{#each view.measures as item (item.entry.id)}
			{@const measure = methodName(item.entry, locale)}
			<section aria-labelledby={item.entry.id + '-title'} class="method-measure">
				{@render heading(item.entry.id, measure, 3)}
				{#if view.measures.length > 1 || summaryKey(item.summary) !== summaryKey(measure)}
					<p>{item.summary}</p>
				{/if}
				{@render fieldList(
					item.parts,
					byId,
					item.minimumSample,
					item.rankingMinimumSample,
					item.since,
				)}
			</section>
		{/each}
		{#if view.measures.length > 1 && (view.sharedParts.length || view.sharedMinimumSample != null || view.sharedRankingMinimumSample != null || view.sharedSince)}
			<div class="method-shared">
				<p><strong>{copy.sharedAcross}</strong></p>
				{@render fieldList(
					view.sharedParts,
					byId,
					view.sharedMinimumSample,
					view.sharedRankingMinimumSample,
					view.sharedSince,
				)}
			</div>
		{/if}
		{@render dataUsersDisclosure(
			view.measures.length === 1 ? view.measures[0].entry.id : view.group.id,
			view.dataUsers,
		)}
	{/snippet}
	{#snippet family()}
		{@render foldedSection(
			id,
			name,
			familyDetails,
			2,
			view.measures.length > 1 ? view.group.summary : undefined,
		)}
	{/snippet}
	{@render methodCard(id, family)}
{/snippet}

{#snippet rankingRange()}
	<dl class="method-parts">
		{#each rangeFields as field (field)}
			<div>
				<dt>{copy[field]}</dt>
				<dd>{copy.range[field]}</dd>
			</div>
		{/each}
	</dl>
	<div class="method-notes-section">
		{#snippet rankingNotes()}
			<dl class="method-notes">
				{#each dataUserFields as field (field)}
					<div>
						<dt>{copy[field]}</dt>
						<dd>{copy.range.dataUsers[field]}</dd>
					</div>
				{/each}
			</dl>
		{/snippet}
		{@render foldedSection('ranking-range-notes', copy.dataUsers, rankingNotes, 3)}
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
				text={`Transit. ${title}. ${registryUnitText(entry.text[locale].definition, locale)} (${versionNumber(
					entry.method_version,
				)}, ${longDate(entry.since, locale)}). ${share}`}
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
				href: period ? recordSectionLinks(csvScope, entry.id).csv : undefined,
				label: methodName(entry, locale),
				columns: entry.csv_columns[locale].map((column) => registryUnitText(column, locale)),
			}))}
	/>
{/snippet}

{#snippet evidenceGuide(mobile = false)}
	<Card
		edge="neutral"
		textSize="inherit"
		interactive={mobile}
		class="method-evidence section-card reading-support px-4 py-3 sm:px-5 print:border-0 print:p-0"
	>
		<h2 class="method-evidence-title">{copy.project.evidence.title}</h2>
		<p>{copy.project.evidence.text}</p>
		{#if mobile}<p class="method-archive">{@render archiveLink()}</p>{/if}
	</Card>
{/snippet}

{#snippet evidenceRail()}
	<div class="print:hidden">{@render evidenceGuide()}</div>
{/snippet}

<DetailFrame
	class="reading-detail"
	style="--space-page-x: min(calc(6 * var(--spacing)), 7vw)"
	railScroll
	right={railPaired ? evidenceRail : undefined}
	aria-labelledby="method-title"
	measure="var(--measure-listing)"
	rule="none"
	bind:activeId
	toc={{
		entries: visibleEntries,
		navigation,
		onNavigate: jump,
		openAria: contentsLabel,
		closeAria: choose(locale, 'Close', 'Fermer'),
		counter: false,
	}}
>
	{#snippet header()}
		<div class="method-header transit-article-boundary">
			<ArticleHeader
				{title}
				titleId="method-title"
				backHref={localizeHref('/', locale, city)}
				backLabel={choose(locale, 'Overview', 'Aperçu')}
			>
				{#snippet controls()}
					<Button
						variant="outline"
						size="cta-sm"
						wrap
						class="min-h-11 print:hidden"
						title={bulkExpanded ? toggle.collapseTitle : toggle.expandTitle}
						onclick={() => setAll(!bulkExpanded)}
					>
						{bulkExpanded ? toggle.collapse : toggle.expand}
					</Button>
				{/snippet}
			</ArticleHeader>
		</div>
	{/snippet}

	{#snippet left()}
		<Card edge="neutral" interactive class="method-contents px-4 sm:px-5 print:hidden">
			<nav class="method-contents-nav print:hidden" aria-label={contentsLabel}>
				<p class="method-contents-title">{contentsLabel}</p>
				<ul role="list">
					{#each tocEntries as entry (entry.id)}
						<li>
							{#if entry.id === 'more-methods' && !hasMore}
								<span class="method-contents-link invisible" aria-hidden="true">{entry.title}</span>
							{:else}
								<a
									class="method-link method-contents-link"
									href={'#' + entry.id}
									aria-current={activeId === entry.id ? 'location' : undefined}
									onclick={(event) => {
										if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
										event.preventDefault();
										jump(entry.id);
									}}>{entry.title}</a
								>
							{/if}
						</li>
					{/each}
				</ul>
			</nav>
			<p class="method-archive">{@render archiveLink()}</p>
		</Card>
	{/snippet}

	<div
		class="method-content article-body"
		data-record-screen
		data-method-ready={ready ? '' : undefined}
		bind:this={reading}
	>
		<section data-record-group aria-labelledby="method-project-opening">
			<Card
				edge="neutral"
				textSize="inherit"
				class="method-narrative section-card gap-2 px-(--method-card-inset) py-3 sm:px-6 print:border-0 print:p-0"
			>
				<h2 id="method-project-opening" class="section-title">{copy.project.seeing.title}</h2>
				<p>{copy.project.seeing.text}</p>
				<h3 class="method-narrative-label">{copy.project.counting}</h3>
				<p class="method-lede">{copy.intro}</p>
				<h3 class="method-narrative-label">{copy.project.matters.title}</h3>
				<p>{copy.project.matters.text}</p>
			</Card>
		</section>
		<div class={railPaired ? 'lg:hidden print:block' : undefined}>
			{@render evidenceGuide(true)}
		</div>

		{#snippet registry()}
			<div data-toc="method-heading">
				{@render heading('method-heading', copy.heading, 2)}
			</div>
			{#await catalogue}
				{#key catalog}<RecordPending
						shape={{ shape: 'tiles', count: 16 }}
						{locale}
						answer={catalog}
					/>{/key}
			{:then { result }}
				{#if result.kind === 'busy'}<RecordPending {locale} busy />
				{:else if result.kind !== 'answer'}
					<RecordAnswer value={null} sentence={recordConnection[result.kind][locale]} {locale} />
				{:else}
					{#if result.answer.length}{@render actions(result.answer)}{/if}
					{#if result.lastGood}<p>{lastGoodNote[locale]}</p>{/if}
					{#if !result.answer.length}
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
					{/if}
				{/if}
			{/await}
		{/snippet}
		{@render methodCard('method-heading', registry)}

		{#if views}
			{@const { groups, extra } = views}
			{@const allViews = buildMethodViews([...groups, ...extra], locale)}
			{@const byId = new Map(
				[...groups, ...extra].flatMap(({ entries }) =>
					entries.map((entry) => [entry.id, entry] as const),
				),
			)}
			{#each allViews.slice(0, groups.length) as view (view.group.id)}
				{@render familySection(view, byId)}
			{/each}
			{#if extra.length}
				{#snippet moreMethods()}
					{@render heading('more-methods', copy.more, 2)}
				{/snippet}
				{@render methodCard('more-methods', moreMethods, 'more-methods')}
				{#each allViews.slice(groups.length) as view (view.group.id)}
					{@render familySection(view, byId)}
				{/each}
			{/if}
		{/if}

		{#snippet range()}
			{@render foldedSection('ranking-range', copy.range.title, rankingRange, 2)}
		{/snippet}
		{@render methodCard('ranking-range', range, 'ranking-range')}
		{#snippet states()}
			{@render heading('reading-states', copy.statesTitle, 2)}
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
		{@render methodCard('reading-states', states, 'reading-states')}
		{#snippet limits()}
			{@render heading('record-limits-heading', copy.limitsTitle, 2)}
			<ul class="method-limits list-outside list-disc">
				{#each copy.recordLimits as line (line)}<li>{line}</li>{/each}
			</ul>
		{/snippet}
		{@render methodCard('record-limits-heading', limits, 'record-limits-heading')}
		{#snippet about()}
			{@render foldedSection(
				'about-transit',
				copy.about.title,
				aboutTransit,
				2,
				copy.about.summary,
			)}
		{/snippet}
		{@render methodCard('about-transit', about, 'about-transit')}
		<p class="site-print-citation hidden print:block">
			{choose(locale, 'Source: Transit.', 'Source : Transit.')}
			{url.href}
		</p>
	</div>
</DetailFrame>

<style>
	.method-header {
		--article-title-size: clamp(1.75rem, 4vw, 2.5rem);
	}
	@media (--desktop-min) {
		/* The server clearance covers the nav pill. AppFrame also reserves its trailing gap. */
		:global(html:not([data-hydrated])) .method-header {
			--chrome-offset: var(
				--app-frame-chrome-height,
				calc(var(--nav-clearance) + var(--chrome-gap))
			);
		}
	}

	.method-content.article-body {
		--method-card-inset: min(calc(4 * var(--spacing)), 4vw);
		container-type: inline-size;
		display: grid;
		gap: calc(2 * var(--spacing));
		inline-size: 100%;
		max-width: var(--measure-listing);
		margin-inline: auto;
		min-inline-size: 0;
	}
	.method-content .method-narrative-label {
		font-size: var(--reading-prose-size);
		font-weight: 600;
		margin-block: calc(2 * var(--spacing)) 0;
	}
	.method-evidence-title {
		font-size: var(--text-subheading);
		font-weight: 600;
	}
	.method-contents-title {
		font-weight: 600;
	}
	.method-contents-link {
		display: inline-flex;
		min-block-size: var(--size-tap-min);
		align-items: center;
	}
	.method-contents-nav,
	.method-archive {
		--reading-prose-size: var(--text-body);
	}
	.method-contents-nav {
		display: none;
	}
	@media (--desktop-min) {
		.method-contents-nav {
			display: block;
		}
	}
	.method-fold-body,
	.method-shared,
	.method-notes-section {
		margin-block-start: calc(3 * var(--spacing));
	}
	.method-fold-body > .method-measure:first-child > h3 {
		margin-block-start: 0;
	}
	.method-content .method-measure > h3 {
		font-size: var(--reading-prose-size);
	}
	.method-parts,
	.method-notes,
	.method-limits {
		display: grid;
		gap: calc(3 * var(--spacing));
		margin-block: calc(3 * var(--spacing)) 0;
	}
	dt {
		font-weight: 600;
	}
	.method-link {
		color: var(--primary);
		text-decoration: underline;
	}
	.method-link[aria-current='location'] {
		font-weight: 700;
	}
	.site-print-citation {
		--reading-prose-size: var(--text-small);
		margin-block-start: var(--space-card-gap);
	}
	@media print {
		.method-header {
			--manifesto: var(--background);
		}
		.method-contents-nav {
			display: none;
		}
	}
</style>
