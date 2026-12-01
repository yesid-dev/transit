<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import type { StateNoticeTone } from '@yesid/ui/feedback';

	export type MapStageOverlayState = 'loading' | 'empty' | 'error';

	export interface MapStageOverlayProps extends Omit<
		HTMLAttributes<HTMLDivElement>,
		'children' | 'title'
	> {
		/** Overlay state communicated to both visual and assistive users. */
		state: MapStageOverlayState;
		/** Primary message heading shown in the notice. */
		title: string;
		/** Optional supporting copy shown below the title. */
		body?: string;
		/** Optional leading glyph passed to `StateNotice`. */
		glyph?: string;
		/** Optional semantic tone override. Defaults to `'error'` for errors and `'neutral'` otherwise. */
		tone?: StateNoticeTone;
		/** Label for the built-in action button (rendered when `onAction` is also provided). */
		actionLabel?: string;
		/** Handler for the built-in action button. */
		onAction?: () => void;
		/** Custom action snippet; takes precedence over `actionLabel`/`onAction`. */
		action?: Snippet;
		/** Optional metadata snippet forwarded to `StateNotice`. */
		meta?: Snippet;
		/** Optional additional content rendered below the notice inside the overlay card. */
		children?: Snippet;
		/** Tints the stage backdrop behind the card. Defaults to `false`. */
		scrim?: boolean;
		class?: string;
	}
</script>

<script lang="ts">
	import { cn } from '@yesid/ui/cn';
	import { StateNotice } from '@yesid/ui/feedback';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';

	let {
		state,
		title,
		body,
		glyph,
		tone,
		actionLabel,
		onAction,
		action,
		meta,
		children,
		scrim = false,
		class: className,
		role,
		...rest
	}: MapStageOverlayProps = $props();

	const resolvedTone = $derived<StateNoticeTone>(tone ?? (state === 'error' ? 'error' : 'neutral'));
	const resolvedGlyph = $derived(
		glyph ?? (state === 'error' ? '!' : state === 'loading' ? '◌' : '○'),
	);
	const noticeRole = $derived(role ?? (state === 'error' ? 'alert' : 'status'));
</script>

{#snippet builtInAction()}
	{#if actionLabel && onAction}
		<Button type="button" size="sm" class="min-h-11 min-w-11" onclick={onAction}>
			{actionLabel}
		</Button>
	{/if}
{/snippet}

<div
	{...rest}
	class={cn('map-stage-overlay', className)}
	data-slot="map-stage-overlay"
	data-state={state}
	data-scrim={scrim ? 'true' : undefined}
>
	<Card edge="neutral" textSize="inherit" class="map-stage-overlay-card gap-3 p-4">
		<StateNotice
			{title}
			{body}
			glyph={resolvedGlyph}
			tone={resolvedTone}
			presentation="frameless"
			role={noticeRole}
			aria-busy={state === 'loading' ? 'true' : undefined}
			{meta}
			action={action ?? (actionLabel && onAction ? builtInAction : undefined)}
		/>
		{#if children}
			<div class="map-stage-overlay-body" data-slot="map-stage-overlay-body">
				{@render children()}
			</div>
		{/if}
	</Card>
</div>

<style>
	.map-stage-overlay {
		position: absolute;
		inset: 0;
		z-index: var(--z-content);
		display: grid;
		place-items: center;
		padding: 1rem;
		pointer-events: none;
	}

	.map-stage-overlay[data-scrim='true'] {
		pointer-events: auto;
		background: color-mix(in srgb, var(--background) 72%, transparent);
	}

	.map-stage-overlay :global(.map-stage-overlay-card) {
		pointer-events: auto;
		inline-size: min(var(--measure-notice), 100%);
		max-inline-size: 100%;
		box-shadow: var(--shadow-card);
	}

	.map-stage-overlay-body {
		min-inline-size: 0;
	}
</style>
