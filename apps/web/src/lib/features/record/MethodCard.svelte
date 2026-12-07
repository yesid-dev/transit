<script lang="ts">
	import { ChevronToggle, HeadingPermalink } from '@yesid/ui/brand';
	import * as Collapsible from '@yesid/ui/collapsible';
	import { Separator } from '@yesid/ui/separator';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { MethodEntry } from '#lib/server/engine.ts';
	import { longDate } from '#lib/site/presenter.ts';
	import { methodCopy } from './methodCatalog.copy.ts';
	import { methodName, sameAsName, type FieldPart, type GroupView } from './methodCatalogText.ts';
	import { choose, tally } from './recordText.ts';

	let {
		view,
		byId,
		locale,
		permalinkLabel,
		openDisclosures,
		onDisclosureChange,
		onJump,
		showSeparator = false,
	}: {
		view: GroupView;
		byId: Map<string, MethodEntry>;
		locale: Locale;
		permalinkLabel: string;
		openDisclosures: Readonly<Record<string, boolean>>;
		onDisclosureChange: (id: string, open: boolean) => void;
		onJump: (id: string) => void;
		showSeparator?: boolean;
	} = $props();

	const copy = $derived(methodCopy[locale]);
	const id = $derived(view.group.id === 'on_time' ? 'family-on_time' : view.group.id);
	const name = $derived(
		view.group.id === 'on_time'
			? choose(locale, 'On-time performance', 'Ponctualité')
			: view.group.name,
	);
	const summary = $derived(view.measures.length > 1 ? view.group.summary : undefined);
	const open = $derived(openDisclosures[id] ?? true);
	const notesId = $derived(
		`${view.measures.length === 1 ? (view.measures[0]?.entry.id ?? view.group.id) : view.group.id}-notes`,
	);
	const notesOpen = $derived(openDisclosures[notesId] ?? false);

	const summaryKey = (text: string) =>
		text
			.normalize('NFC')
			.trim()
			.replace(/[.!?]+$/u, '')
			.toLocaleLowerCase(locale);
</script>

{#snippet fieldList(
	parts: readonly FieldPart[],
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
								{/if}<a
									class="method-link"
									href={'#' + owner}
									onclick={(event) => {
										if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
										event.preventDefault();
										onJump(owner);
									}}>{sameAsName(byId.get(owner)!, locale)}</a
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

<div class="method-family-item">
	{#if showSeparator}<Separator decorative class="my-2 print:hidden" />{/if}
	<section class="method-family" aria-labelledby={id + '-title'}>
		<Collapsible.Root
			data-method-disclosure={id}
			{open}
			onOpenChange={(value) => onDisclosureChange(id, value)}
		>
			<h3 {id} aria-labelledby={id + '-title'} class="method-family-title">
				<Collapsible.Trigger
					class="method-section-trigger inline-flex min-h-11 max-w-full items-baseline gap-2 text-start print:min-h-0"
					aria-describedby={summary ? id + '-summary' : undefined}
				>
					<span id={id + '-title'}>{name}</span>
					<ChevronToggle {open} direction="right" class="shrink-0 print:hidden" />
				</Collapsible.Trigger>
				<HeadingPermalink target={id} label={permalinkLabel} />
			</h3>
			{#if summary}<p id={id + '-summary'} class="method-section-summary">{summary}</p>{/if}
			<Collapsible.Content>
				<div class="method-fold-body">
					{#each view.measures as item (item.entry.id)}
						{@const measure = methodName(item.entry, locale)}
						<section aria-labelledby={item.entry.id + '-title'} class="method-measure">
							<h3 id={item.entry.id} aria-labelledby={item.entry.id + '-title'}>
								<span id={item.entry.id + '-title'}>{measure}</span>
								<HeadingPermalink target={item.entry.id} label={permalinkLabel} />
							</h3>
							{#if view.measures.length > 1 || summaryKey(item.summary) !== summaryKey(measure)}
								<p>{item.summary}</p>
							{/if}
							{@render fieldList(
								item.parts,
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
								view.sharedMinimumSample,
								view.sharedRankingMinimumSample,
								view.sharedSince,
							)}
						</div>
					{/if}
					{#if view.dataUsers.length}
						<div class="method-notes-section">
							<Collapsible.Root
								data-method-disclosure={notesId}
								open={notesOpen}
								onOpenChange={(value) => onDisclosureChange(notesId, value)}
							>
								<h4 id={notesId} aria-labelledby={notesId + '-title'}>
									<Collapsible.Trigger
										class="method-section-trigger inline-flex min-h-11 max-w-full items-baseline gap-2 text-start print:min-h-0"
									>
										<span id={notesId + '-title'}>{copy.dataUsers}</span>
										<ChevronToggle
											open={notesOpen}
											direction="right"
											class="shrink-0 print:hidden"
										/>
									</Collapsible.Trigger>
									<HeadingPermalink target={notesId} label={permalinkLabel} />
								</h4>
								<Collapsible.Content>
									<div class="method-fold-body">
										<dl class="method-notes">
											{#each view.dataUsers as note, index (index)}
												<div>
													{#if note.label || note.field}
														<dt>
															{#if note.label && note.field}{note.label} · {copy[
																	note.field
																]}{:else if note.label}{note.label}{:else if note.field}{copy[
																	note.field
																]}{/if}
														</dt>
													{/if}
													<dd>{note.text}</dd>
												</div>
											{/each}
										</dl>
									</div>
								</Collapsible.Content>
							</Collapsible.Root>
						</div>
					{/if}
				</div>
			</Collapsible.Content>
		</Collapsible.Root>
	</section>
</div>

<style>
	.method-family-item {
		margin-block-start: calc(1.5 * var(--spacing));
	}

	.method-family :global(.method-family-title) {
		margin-block: 0;
		font-size: var(--text-subheading);
	}

	.method-section-summary {
		margin-block: calc(1.5 * var(--spacing)) 0;
	}

	.method-fold-body,
	.method-shared,
	.method-notes-section {
		margin-block-start: calc(1.5 * var(--spacing));
	}

	.method-family .method-notes-section :global(h4) {
		margin-block: 0;
	}

	.method-family .method-measure > h3 {
		font-size: var(--reading-prose-size);
		margin-block: calc(2 * var(--spacing)) calc(1 * var(--spacing));
	}

	.method-fold-body > .method-measure:first-child > h3 {
		margin-block-start: 0;
	}

	.method-parts,
	.method-notes {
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
</style>
