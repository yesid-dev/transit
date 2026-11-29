<script lang="ts">
	import { isSettled, whenAll, type Awaitable } from '#lib/site/ready.ts';
	import { onMount, untrack, type Snippet } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import { Badge } from '@yesid/ui/badge';
	import {
		ChevronToggle,
		HeadingPermalink,
		SectionIcon,
		useSectionJump,
		type TocEntry,
	} from '@yesid/ui/brand';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import * as Collapsible from '@yesid/ui/collapsible';
	import { ArticleHeader, DetailFrame } from '@yesid/ui/layout';
	import { Separator } from '@yesid/ui/separator';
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
	let activeId = $state('method-overview');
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
	const reserveMoreSlot = $derived(views === null || hasMore);
	const sectionDefs = $derived.by(() => {
		const raw = [
			{ id: 'method-overview', title: copy.overview.title },
			{ id: 'method-heading', title: copy.heading },
			...(reserveMoreSlot ? [{ id: 'more-methods', title: copy.more }] : []),
			{ id: 'ranking-range', title: copy.range.title },
			{ id: 'reading-states', title: copy.statesTitle },
			{ id: 'record-limits-heading', title: copy.limitsTitle },
			{ id: 'about-transit', title: copy.about.title },
		];
		return raw.map((item, idx) => ({
			...item,
			number: idx + 1,
		}));
	});
	const sectionNumber = (id: string) => sectionDefs.find((item) => item.id === id)?.number;
	const visibleEntries: TocEntry[] = $derived(
		sectionDefs
			.filter(({ id }) => id !== 'more-methods' || hasMore)
			.map(({ id, title: entryTitle, number }) => ({
				id,
				title: entryTitle,
				level: 2,
				badge: { kind: 'number' as const, value: number },
				children: [],
			})),
	);

	const answerEntries = $derived(
		views?.result.kind === 'answer' ? views.result.answer : ([] as MethodEntry[]),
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
		const rankingSamples = [
			...new Set(
				answerEntries
					.map((entry) => entry.ranking_minimum_sample)
					.filter((value): value is number => typeof value === 'number' && value > 0),
			),
		].sort((a, b) => a - b);
		const rankingFloor =
			rankingSamples.length === 0
				? null
				: rankingSamples.length === 1
					? tally(rankingSamples[0], locale)
					: choose(
							locale,
							`${tally(rankingSamples[0], locale)} to ${tally(rankingSamples.at(-1)!, locale)}`,
							`${tally(rankingSamples[0], locale)} à ${tally(rankingSamples.at(-1)!, locale)}`,
						);
		return {
			sampleFloor: parts.length ? parts.join(' · ') : null,
			rankingFloor,
		};
	});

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

{#snippet sectionBadge(number: number)}
	<Badge variant="number" class="method-section-badge" aria-hidden="true"
		>{String(number).padStart(2, '0')}</Badge
	>
{/snippet}

{#snippet heading(id: string, name: string, level: 2 | 3 | 4, number?: number)}
	<svelte:element
		this={`h${level}`}
		{id}
		aria-labelledby={id + '-title'}
		class={[level === 2 && 'section-title', number != null && 'method-heading-numbered']}
	>
		{#if number != null}{@render sectionBadge(number)}{/if}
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
	number?: number,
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
			{#if number != null}
				<Collapsible.Trigger
					class="method-section-trigger method-section-trigger--numbered flex min-h-11 w-full items-center gap-2.5 text-start print:min-h-0"
					aria-describedby={summary ? id + '-summary' : undefined}
				>
					{@render sectionBadge(number)}
					<span id={id + '-title'} class="min-w-0 flex-1">{name}</span>
					<ChevronToggle {open} direction="right" class="shrink-0 print:hidden" />
				</Collapsible.Trigger>
			{:else}
				<Collapsible.Trigger
					class="method-section-trigger inline-flex min-h-11 max-w-full items-baseline gap-2 text-start print:min-h-0"
					aria-describedby={summary ? id + '-summary' : undefined}
				>
					<span id={id + '-title'}>{name}</span>
					<ChevronToggle {open} direction="right" class="shrink-0 print:hidden" />
				</Collapsible.Trigger>
			{/if}
			<HeadingPermalink target={id} label={permalinkLabel} />
		</svelte:element>
		{#if summary}<p id={id + '-summary'} class="method-section-summary">{summary}</p>{/if}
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

{#snippet methodCard(id: string, content: Snippet, tocId?: string)}
	<Card
		edge="neutral"
		textSize="inherit"
		interactive={false}
		data-toc={tocId}
		class="method-section section-card px-(--method-card-inset) py-3 sm:px-6 print:border-0 print:p-0!"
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
	<section class="method-family" aria-labelledby={id + '-title'}>
		{@render foldedSection(
			id,
			name,
			familyDetails,
			2,
			view.measures.length > 1 ? view.group.summary : undefined,
		)}
	</section>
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

{#snippet glanceCard(inFlow = false)}
	<Card
		edge="neutral"
		textSize="inherit"
		interactive={false}
		class={[
			'method-glance section-card reading-support gap-2.5 px-4 py-3 sm:px-5 print:border-0 print:p-0',
			inFlow && 'method-glance--inflow px-(--method-card-inset) sm:px-6',
		]}
	>
		<div class="method-rail-head">
			<SectionIcon name="eye" class="h-4 w-4 shrink-0 text-primary" />
			<h2 class="method-glance-title">{copy.glance.title}</h2>
		</div>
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
						href={localizeHref('/metrics/archive', locale, city)}>{copy.glance.previousMethod}</a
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
	</Card>
{/snippet}

{#snippet glanceRail()}
	<div class="print:hidden">{@render glanceCard(false)}</div>
{/snippet}

<DetailFrame
	class="reading-detail"
	style="--detail-center-max: 100%; --space-page-x: min(calc(6 * var(--spacing)), 7vw)"
	railScroll
	right={railPaired ? glanceRail : undefined}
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
		<Card
			edge="neutral"
			textSize="inherit"
			interactive={false}
			class="method-contents px-4 py-4 sm:px-5 print:hidden"
		>
			<nav class="method-contents-nav print:hidden" aria-label={contentsLabel}>
				<div class="method-rail-head">
					<SectionIcon name="toc" class="h-4 w-4 shrink-0 text-primary" />
					<p class="method-contents-title">{contentsLabel}</p>
				</div>
				<ul role="list" class="method-contents-list">
					{#each sectionDefs as entry (entry.id)}
						<li>
							{#if entry.id === 'more-methods' && !hasMore}
								<span class="method-contents-link invisible" aria-hidden="true">
									{@render sectionBadge(entry.number)}
									<span class="method-contents-label">{entry.title}</span>
								</span>
							{:else}
								<a
									class="method-link method-contents-link"
									href={'#' + entry.id}
									aria-current={activeId === entry.id ? 'location' : undefined}
									onclick={(event) => {
										if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
										event.preventDefault();
										jump(entry.id);
									}}
								>
									{@render sectionBadge(entry.number)}
									<span class="method-contents-label">{entry.title}</span>
								</a>
							{/if}
						</li>
					{/each}
				</ul>
			</nav>
			<Separator decorative />
			<p class="method-archive">{@render archiveLink()}</p>
		</Card>
	{/snippet}

	<div
		class="method-content article-body"
		data-method-ready={ready ? '' : undefined}
		bind:this={reading}
	>
		{#snippet overviewBody()}
			<p class="method-lede">{copy.intro}</p>
			{#each copy.overview.paragraphs as paragraph (paragraph)}
				<p>{paragraph}</p>
			{/each}
		{/snippet}
		{#snippet overviewCard()}
			{@render foldedSection(
				'method-overview',
				copy.overview.title,
				overviewBody,
				2,
				undefined,
				sectionNumber('method-overview'),
			)}
		{/snippet}
		{@render methodCard('method-overview', overviewCard, 'method-overview')}

		<div class={railPaired ? 'lg:hidden print:hidden' : 'print:hidden'}>
			{@render glanceCard(true)}
		</div>

		{#snippet registry()}
			{@render heading('method-heading', copy.heading, 2, sectionNumber('method-heading'))}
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
						{#if views}
							{#each allViews.slice(0, views.groups.length) as view (view.group.id)}
								<div class="method-family-item">
									<Separator decorative class="my-2 print:hidden" />
									{@render familySection(view, byId)}
								</div>
							{/each}
						{/if}
					{/if}
				{/if}
			{/await}
		{/snippet}
		{@render methodCard('method-heading', registry, 'method-heading')}

		{#if views && views.extra.length}
			{#snippet moreMethodsCard()}
				{@render heading('more-methods', copy.more, 2, sectionNumber('more-methods'))}
				{#each allViews.slice(views.groups.length) as view, index (view.group.id)}
					<div class="method-family-item">
						{#if index > 0}<Separator decorative class="my-2 print:hidden" />{/if}
						{@render familySection(view, byId)}
					</div>
				{/each}
			{/snippet}
			{@render methodCard('more-methods', moreMethodsCard, 'more-methods')}
		{/if}

		{#snippet range()}
			{@render foldedSection(
				'ranking-range',
				copy.range.title,
				rankingRange,
				2,
				undefined,
				sectionNumber('ranking-range'),
			)}
		{/snippet}
		{@render methodCard('ranking-range', range, 'ranking-range')}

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
		{#snippet states()}
			{@render foldedSection(
				'reading-states',
				copy.statesTitle,
				statesBody,
				2,
				undefined,
				sectionNumber('reading-states'),
			)}
		{/snippet}
		{@render methodCard('reading-states', states, 'reading-states')}

		{#snippet limitsBody()}
			<ul class="method-limits list-outside list-disc ps-5">
				{#each copy.recordLimits as line (line)}<li>{line}</li>{/each}
			</ul>
		{/snippet}
		{#snippet limits()}
			{@render foldedSection(
				'record-limits-heading',
				copy.limitsTitle,
				limitsBody,
				2,
				undefined,
				sectionNumber('record-limits-heading'),
			)}
		{/snippet}
		{@render methodCard('record-limits-heading', limits, 'record-limits-heading')}

		{#snippet about()}
			{@render foldedSection(
				'about-transit',
				copy.about.title,
				aboutTransit,
				2,
				copy.about.summary,
				sectionNumber('about-transit'),
			)}
		{/snippet}
		{@render methodCard('about-transit', about, 'about-transit')}

		<p class="site-print-citation hidden print:block">
			{choose(locale, 'Source: Transit.', 'Source\u00a0: Transit.')}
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
	.method-rail-head {
		display: flex;
		align-items: center;
		gap: calc(2 * var(--spacing));
	}
	.method-glance-title,
	.method-contents-title {
		margin: 0;
		font-size: var(--text-subheading);
		font-weight: 600;
	}
	.method-heading-numbered {
		display: flex;
		align-items: center;
		gap: calc(2.5 * var(--spacing));
	}
	.method-content :global(.method-section-badge),
	.method-contents :global(.method-section-badge) {
		font-size: var(--text-micro);
		flex-shrink: 0;
	}
	/* Enlarged text on a phone: move the number badge above the heading so titles take full width. */
	@container (inline-size < 16rem) {
		.method-content :global(h2:has(> [data-slot='heading-permalink']) > .method-section-trigger) {
			flex: 1 0 100%;
		}
		.method-heading-numbered {
			flex-wrap: wrap;
			row-gap: calc(1 * var(--spacing));
		}
		.method-heading-numbered > span[id$='-title'] {
			flex-basis: 100%;
		}
		.method-content :global(.method-section-trigger--numbered) {
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			row-gap: calc(1 * var(--spacing));
		}
		.method-content :global(.method-section-trigger--numbered > .method-section-badge) {
			grid-area: 1 / 1;
		}
		.method-content :global(.method-section-trigger--numbered > svg) {
			grid-area: 1 / 2;
			justify-self: end;
		}
		.method-content :global(.method-section-trigger--numbered > span[id$='-title']) {
			grid-area: 2 / 1 / 3 / -1;
		}
	}
	.method-section-summary {
		margin-block: calc(1.5 * var(--spacing)) 0;
	}
	.method-contents-list {
		display: grid;
		gap: calc(0.5 * var(--spacing));
		margin-block: calc(2 * var(--spacing)) 0;
		padding: 0;
		list-style: none;
	}
	.method-contents-link {
		display: flex;
		align-items: center;
		gap: calc(2 * var(--spacing));
		min-block-size: var(--size-tap-min);
		text-decoration: none;
	}
	.method-contents-label {
		min-inline-size: 0;
		text-decoration: underline;
	}
	.method-contents-nav,
	.method-archive {
		--reading-prose-size: var(--text-body);
		font-size: var(--text-small);
	}
	.method-archive {
		margin: 0;
	}
	.method-contents-nav {
		display: none;
	}
	@media (--desktop-min) {
		.method-contents-nav {
			display: block;
		}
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
	.method-family-item {
		margin-block-start: calc(1.5 * var(--spacing));
	}
	.method-family :global(.section-title) {
		font-size: var(--text-subheading);
	}
	.method-fold-body,
	.method-shared,
	.method-notes-section {
		margin-block-start: calc(1.5 * var(--spacing));
	}
	.method-fold-body > p + p {
		margin-block-start: calc(2 * var(--spacing));
	}
	.method-content .method-notes-section :global(h3),
	.method-content .method-notes-section :global(h4) {
		margin-block: 0;
	}
	.method-fold-body > .method-measure:first-child > h3 {
		margin-block-start: 0;
	}
	.method-content .method-measure > h3 {
		font-size: var(--reading-prose-size);
		margin-block: calc(2 * var(--spacing)) calc(1 * var(--spacing));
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
