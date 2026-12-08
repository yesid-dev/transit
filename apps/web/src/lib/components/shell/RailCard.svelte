<!--
  A controls rail card (the `@yesid/ui/layout` ControlsRail look) whose label opens and closes it.
  It starts open so the server render and first paint match; a saved choice applies after mount.
  The label is a 44 px tap target that bleeds into the card's padding and gap.
-->
<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';

	export interface RailCardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'children'> {
		label: string;
		/** The active choice, shown beside the label while the card is closed. */
		summary?: string;
		/** Bind it to own the state from outside; the card still toggles itself when unbound. */
		open?: boolean;
		/**
		 * localStorage key that remembers whether the reader closed the card. A saved choice wins over
		 * an initial `open={false}`, and a key with nothing saved opens the card.
		 */
		persistKey?: string;
		/** Plain detail, such as a count, shown before the chevron, open or closed. No controls. */
		meta?: Snippet;
		/** A control kept beside the label, outside the toggle, shown open or closed. */
		action?: Snippet;
		children?: Snippet;
		class?: string;
	}
</script>

<script lang="ts">
	import { ChevronToggle } from '@yesid/ui/brand';
	import { cn } from '@yesid/ui/cn';

	let {
		label,
		summary,
		open = $bindable(true),
		persistKey,
		meta,
		action,
		children,
		class: className,
		...restProps
	}: RailCardProps = $props();
	const contentId = $props.id();

	// Runs again whenever the key changes: the card takes that key's saved choice, or opens, so one
	// card's closed state never carries over to another key on the same instance.
	$effect(() => {
		if (!persistKey) return;
		let saved: string | null = null;
		try {
			saved = localStorage.getItem(persistKey);
		} catch {
			// The card stays open when storage is unavailable.
		}
		open = saved !== 'false';
	});

	function toggle(): void {
		open = !open;
		if (!persistKey) return;
		try {
			localStorage.setItem(persistKey, String(open));
		} catch {
			// The in-memory state still applies.
		}
	}
</script>

<div
	class={cn('controls-rail rail-card', className)}
	data-slot="controls-rail"
	data-state={open ? 'open' : 'closed'}
	role="group"
	aria-label={label}
	{...restProps}
>
	<div class="rail-card__header">
		<button
			type="button"
			class="rail-card__toggle"
			aria-expanded={open}
			aria-controls={contentId}
			onclick={toggle}
		>
			<span class="controls-rail__label">{label}</span>
			<!-- The summary, detail and chevron wrap as one, so the chevron never sits alone. -->
			<span class="rail-card__tail">
				{#if !open && summary}
					<span class="rail-card__summary" data-slot="rail-card-summary">{summary}</span>
				{/if}
				{#if meta}<span class="rail-card__meta">{@render meta()}</span>{/if}
				<ChevronToggle {open} size="sm" direction="down" class="rail-card__chevron" />
			</span>
		</button>
		{#if action}{@render action()}{/if}
	</div>
	<div id={contentId} class="controls-rail__body" hidden={!open}>
		{@render children?.()}
	</div>
</div>

<style>
	.controls-rail {
		display: flex;
		flex-direction: column;
		gap: 0.75rem;
		padding: 1rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		background: var(--card);
		min-width: 0;
	}

	.rail-card__header {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-inline-size: 0;
	}

	/*
	 * A full tap target. It bleeds into the card padding above, beside and below (default 4 px
	 * vertical for ultra-compact map cards; roomier rail cards opt into larger bleed via custom
	 * properties, and 6 px horizontal clears the 2 px inset focus ring without shifting the text)
	 * so it overlaps no control while keeping desktop rail stacks compact. Its vertical padding is
	 * the bleed plus 0.25rem, so a one-line header keeps its 44 px while a two-line header stays
	 * 0.25rem further from the card edge than the card padding, and clear of the inset focus ring.
	 */
	.rail-card__toggle {
		flex: 1 1 auto;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		inline-size: 100%;
		min-inline-size: var(--size-tap-min);
		min-block-size: var(--size-tap-min);
		margin-block-start: calc(var(--rail-card-bleed-start, 0.25rem) * -1);
		margin-block-end: calc(var(--rail-card-bleed-end, 0.25rem) * -1);
		margin-inline: calc(min(0.375rem, 6px) * -1);
		padding: calc(var(--rail-card-bleed-start, 0.25rem) + 0.25rem) min(0.375rem, 6px)
			calc(var(--rail-card-bleed-end, 0.25rem) + 0.25rem);
		border: 0;
		border-radius: var(--radius-sm);
		background: transparent;
		color: inherit;
		text-align: start;
		cursor: pointer;
	}
	.rail-card__toggle:not(:last-child) {
		margin-inline-end: 0;
	}
	/* Drawn inside the target, so the ring never spills past the card edge. */
	.rail-card__toggle:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	/*
	 * The label keeps its width. When a closed card's summary cannot fit beside it without
	 * clipping, the tail moves to a second line with the chevron and wraps there if needed. Only
	 * a label wider than the card itself wraps, leaving the chevron its room.
	 */
	.controls-rail__label {
		flex: none;
		max-inline-size: calc(100% - 1.5rem);
		overflow-wrap: break-word;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: var(--tracking-eyebrow);
		color: var(--muted-foreground);
	}
	/* Beside its detail a long label wraps, so the detail and the chevron stay in the card. */
	.rail-card__toggle:has(.rail-card__meta) {
		flex-wrap: nowrap;
	}
	.rail-card__toggle:has(.rail-card__meta) .controls-rail__label {
		flex: 0 1 auto;
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}

	.rail-card__tail {
		flex: 1 0 auto;
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-inline-size: 0;
		max-inline-size: 100%;
	}
	/* Room for at least 5rem of summary, the gap and the chevron before wrapping to its own line. */
	.rail-card__tail:has(.rail-card__summary) {
		min-inline-size: min(100%, 6.5rem);
	}

	.rail-card__summary {
		flex: 1 1 auto;
		min-inline-size: 0;
		overflow-wrap: break-word;
		font-size: var(--text-small);
		/* Keeps a one-line closed header within its 44 px with the roomier card padding. */
		line-height: 1.4;
		color: var(--foreground);
	}

	.rail-card__meta {
		flex: none;
		display: inline-flex;
		align-items: center;
		margin-inline-start: auto;
	}

	.rail-card__tail :global(.rail-card__chevron) {
		flex: none;
		margin-inline-start: auto;
	}
	.rail-card__meta + :global(.rail-card__chevron) {
		margin-inline-start: 0;
	}

	.controls-rail__body {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.625rem;
		min-width: 0;
	}
	.controls-rail__body[hidden] {
		display: none;
	}

	/* Keep a one-choice row inline at 100% and stack label above control when narrow or at 200% text. */
	:global(.rail-choice-row) {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		min-width: 0;
	}
	:global(.rail-choice-row > :last-child) {
		flex: 1 1 min(100%, 8rem);
		min-width: 0;
	}
	:global(.rail-choice-row .combobox-input) {
		padding-inline-start: min(0.75rem, 12px);
	}

	@media (prefers-reduced-motion: reduce) {
		.rail-card__toggle :global(.rail-card__chevron) {
			transition: none;
		}
	}
</style>
