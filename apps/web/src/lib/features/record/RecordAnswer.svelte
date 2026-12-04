<script lang="ts">
	import { AnswerLead, Stamp } from '@yesid/ui/brand';
	import type { StampProps } from '@yesid/ui/brand';
	import { StateNotice } from '@yesid/ui/feedback';
	import type { Snippet } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { countedLabel } from '#lib/site/presenter.ts';
	import { lastGoodNote } from './recordText.ts';
	import StateMark from './StateMark.svelte';
	import type { RecordState } from './recordStates';

	let {
		listing = false,
		value,
		sentence,
		state,
		statement,
		locale,
		time,
		comparison,
		actions,
		meta,
		evidence,
		fullWidthContext = false,
		fullStatement = false,
		size = 'lg',
	}: {
		listing?: boolean;
		value: string | null;
		sentence: string;
		state?: RecordState;
		statement?: Snippet;
		locale: Locale;
		time?: StampProps;
		comparison?: string;
		actions?: Snippet;
		meta?: Snippet;
		evidence?: {
			sample: string;
			coverage?: string;
			hours?: string;
			notice?: string;
			lastGood?: boolean;
		};
		fullWidthContext?: boolean;
		/**
		 * A long statement (a ranking's leader, with its link) takes the whole first row; the stamp
		 * and the actions share the next one, on one centre line.
		 */
		fullStatement?: boolean;
		size?: 'md' | 'lg';
	} = $props();
	const context = $derived(Boolean(time || comparison || evidence || meta));
	const secondRow = $derived(Boolean(comparison || evidence || meta));
	// On a wide answer the stamp moves beside the figure when actions share that row, or when the
	// stamp is all the context there is.
	const aside = $derived(Boolean(time) && (Boolean(actions) || !secondRow));
</script>

{#snippet absent()}{#if state}<StateMark {state} {locale} hiddenLabel />{/if}{/snippet}
<!--
	Two rows where the kit's answer stacks five. On a desktop: the figure and its sentence, with the
	stamp and the actions at the right; then the comparison and what was counted on one line.
	Narrower: the stamp, the comparison and what was counted share one wrapping line. The kit's
	AnswerLead keeps the statement; the reading order stays statement, stamp, context, actions.
	An answer with no figure keeps its state mark beside the sentence, at every width (kit fit layout).
-->
<div class="record-answer" class:listing-answer={listing} data-slot="record-answer">
	<div
		class="answer-grid"
		class:has-actions={Boolean(actions)}
		class:has-statement={Boolean(statement)}
		class:full-statement={fullStatement}
		class:aside
		class:one-row={!secondRow}
		class:bare={!context}
		class:short-context={!comparison && !fullWidthContext && value !== null}
	>
		<div class="answer-statement">
			{#if statement}{@render statement()}{:else}<AnswerLead
					{value}
					{sentence}
					absent={state ? absent : undefined}
					{size}
					layout={value === null ? 'fit' : undefined}
				/>{/if}
		</div>
		{#if context}
			<div class="answer-context" data-slot="answer-context">
				{#if time}<span class="answer-stamp"
						><Stamp {...time} /><span class="answer-stamp-end" hidden></span></span
					>{/if}
				{#if secondRow}
					<div class="answer-details">
						{#if comparison}<p class="answer-comparison" data-slot="answer-comparison">
								{comparison}
							</p>{/if}
						{#if evidence || meta}
							<div class="answer-evidence" data-slot="answer-evidence">
								{#if evidence?.sample}<p>
										{`${countedLabel(locale)} ${evidence.sample}`}
									</p>{/if}
								{#if evidence?.hours}<p>{evidence.hours}</p>{/if}
								{#if evidence?.coverage}<p>{evidence.coverage}</p>{/if}
								{#if evidence?.notice}<p>
										<StateNotice
											presentation="row"
											tone="warning"
											glyph="◐"
											title={evidence.notice}
											role="status"
										/>
									</p>{/if}
								{#if evidence?.lastGood}<p>{lastGoodNote[locale]}</p>{/if}
								{@render meta?.()}
							</div>
						{/if}
					</div>
				{/if}
			</div>
		{/if}
		{#if actions}<div class="answer-actions">{@render actions()}</div>{/if}
	</div>
</div>

<style>
	.record-answer {
		container-type: inline-size;
		min-inline-size: 0;
	}
	/* Narrow: the statement, the context line and the actions, stacked in reading order. */
	.answer-grid {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.75rem 1.5rem;
		min-inline-size: 0;
	}
	.answer-statement {
		min-inline-size: 0;
	}
	.answer-context {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 0.375rem 1rem;
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}
	.answer-context p {
		margin: 0;
	}
	/* The parser can yield inside a stamp before its text finishes parsing. */
	.answer-stamp:not(:has(> .answer-stamp-end)) {
		visibility: hidden;
	}
	/* Part of the context's wrapping line, until a wide answer gives it a row of its own. */
	.answer-details {
		display: contents;
	}
	.answer-evidence {
		display: grid;
		gap: 0.25rem;
		min-inline-size: 0;
		font-size: var(--text-small);
		color: var(--muted-foreground);
	}
	.answer-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: start;
		gap: 0.5rem;
		min-inline-size: 0;
	}
	/* From a tablet's reading width the actions sit at the right of the stamp and what was counted.
	   A comparison line keeps the full width, with the actions under it; so does an answer with no
	   figure, which keeps the height its figure-sized placeholder reserved. */
	@media (width < 64rem) {
		@container (min-width: 36rem) {
			.has-actions:where(.short-context) {
				grid-template-areas: 'statement statement' 'context actions';
				grid-template-columns: minmax(0, 1fr) auto;
			}
			.has-actions:where(.short-context) .answer-statement {
				grid-area: statement;
			}
			.has-actions:where(.short-context) .answer-context {
				grid-area: context;
			}
			.has-actions:where(.short-context) .answer-actions {
				grid-area: actions;
				justify-content: end;
			}
		}
	}
	/* On a desktop they move up beside the figure, and the context line takes the full width. */
	@container (min-width: 50rem) {
		.has-actions {
			grid-template-areas: 'statement actions' 'context context';
			grid-template-columns: minmax(0, 1fr) auto;
		}
		.has-actions .answer-statement {
			grid-area: statement;
		}
		.has-actions .answer-context {
			grid-area: context;
		}
		.has-actions .answer-actions {
			grid-area: actions;
			justify-content: end;
		}
		/* A custom statement can have a link on its last line. Keep the next focus stop beside it. */
		.has-actions.has-statement .answer-actions {
			align-self: end;
		}
		.has-actions.bare {
			grid-template-areas: 'statement actions';
		}
	}
	/* Between 50rem and 64rem (for example alongside the docked right rail at 1440px), keep the
	   statement full width so French answers never squeeze between the stamp and four action buttons,
	   and place the stamp and actions on one centre line above the evidence row. Listing screens own
	   their own subgrid row layout via .listing-answer. */
	@container (min-width: 50rem) and (max-width: 63.99rem) {
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions {
			grid-template-areas: 'statement statement' 'stamp actions' 'details details';
			grid-template-columns: minmax(0, 1fr) auto;
			align-items: center;
		}
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions:is(.one-row, .bare) {
			grid-template-areas: 'statement statement' 'stamp actions';
		}
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions .answer-statement {
			grid-area: statement;
		}
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions .answer-context {
			display: contents;
		}
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions .answer-stamp {
			grid-area: stamp;
			justify-self: start;
			white-space: nowrap;
		}
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions .answer-actions {
			grid-area: actions;
			align-self: center;
		}
		.record-answer:not(.listing-answer) .answer-grid.aside.has-actions .answer-details {
			grid-area: details;
			display: flex;
			flex-wrap: wrap;
			align-items: baseline;
			gap: 0.375rem 1rem;
			min-inline-size: 0;
		}
	}
	/* On a wide desktop answer the stamp joins the actions at the right of the figure, and the
	   comparison and what was counted share the row under it. A Live answer with only a stamp is
	   one row. */
	@container (min-width: 64rem) {
		.aside {
			grid-template-areas: 'statement stamp actions' 'details details details';
			grid-template-columns: minmax(0, 1fr) auto auto;
		}
		.aside.one-row {
			grid-template-areas: 'statement stamp actions';
		}
		.aside.one-row:not(.has-actions) {
			grid-template-areas: 'statement stamp';
			grid-template-columns: minmax(0, 1fr) auto;
		}
		.aside .answer-statement {
			grid-area: statement;
		}
		.aside .answer-context {
			display: contents;
		}
		.aside .answer-stamp {
			grid-area: stamp;
			align-self: center;
			white-space: nowrap;
		}
		.aside .answer-actions {
			grid-area: actions;
			align-self: center;
		}
		.aside .answer-details {
			grid-area: details;
			display: flex;
			flex-wrap: wrap;
			align-items: baseline;
			gap: 0.375rem 1rem;
			min-inline-size: 0;
		}
	}
	/* A long statement keeps the full width, so it reads in two or three lines instead of a narrow
	   column; the stamp (left) and the actions (right) then share one row on one centre line. */
	@container (min-width: 50rem) {
		.answer-grid.full-statement.has-actions {
			grid-template-areas: 'statement statement' 'stamp actions' 'details details';
			grid-template-columns: minmax(0, 1fr) auto;
			align-items: center;
		}
		.answer-grid.full-statement.has-actions:is(.one-row, .bare) {
			grid-template-areas: 'statement statement' 'stamp actions';
		}
		.answer-grid.full-statement .answer-statement {
			grid-area: statement;
		}
		.answer-grid.full-statement .answer-context {
			display: contents;
		}
		.answer-grid.full-statement .answer-stamp {
			grid-area: stamp;
			justify-self: start;
			white-space: nowrap;
		}
		.answer-grid.full-statement .answer-actions {
			grid-area: actions;
			align-self: center;
		}
		.answer-grid.full-statement .answer-details {
			grid-area: details;
			display: flex;
			flex-wrap: wrap;
			align-items: baseline;
			gap: 0.375rem 1rem;
			min-inline-size: 0;
		}
	}

	/* ListingScreen owns the title. Its reading spans the title, statement and evidence rows. */
	@container listing-screen (min-width: 50rem) {
		.listing-answer {
			display: grid;
			grid-column: 1 / -1;
			grid-row: 1 / -1;
			grid-template-columns: subgrid;
			grid-template-rows: subgrid;
			container-type: normal;
		}
		.listing-answer .answer-grid,
		.listing-answer .answer-context {
			display: contents;
		}
		.listing-answer .answer-statement {
			grid-column: 1 / -1;
			grid-row: 2;
		}
		.listing-answer .answer-stamp {
			grid-column: 2;
			grid-row: 1;
			align-self: center;
			white-space: nowrap;
		}
		.listing-answer .answer-actions {
			grid-column: 3;
			grid-row: 1;
			align-self: center;
			justify-content: end;
		}
		.listing-answer .answer-details {
			display: flex;
			grid-column: 1 / -1;
			grid-row: 3;
			flex-wrap: wrap;
			align-items: baseline;
			gap: 0.375rem 1rem;
			min-inline-size: 0;
		}
	}

	/* Mirror the narrow-desktop rule above for listing screens between 50rem and 55rem so
	   the title and statement stay full width and stamp + actions share one row below. */
	@container listing-screen (min-width: 50rem) and (max-width: 55rem) {
		.listing-answer .answer-statement {
			grid-column: 1 / -1;
			grid-row: 1;
		}
		.listing-answer .answer-stamp {
			grid-column: 1;
			grid-row: 2;
			justify-self: start;
			align-self: center;
			white-space: nowrap;
		}
		.listing-answer .answer-actions {
			grid-column: 2;
			grid-row: 2;
			align-self: center;
			justify-content: end;
		}
		.listing-answer .answer-details {
			grid-column: 1 / -1;
			grid-row: 3;
		}
	}
</style>
