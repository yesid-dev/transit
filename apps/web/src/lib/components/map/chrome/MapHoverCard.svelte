<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import type { FloatingAnchor, FloatingRect, FloatingSide } from '@yesid/ui/tooltip';

	export interface MapHoverFact {
		label: string;
		value: string;
		detail?: string;
		/** Render the value in monospace tabular numerals. */
		mono?: boolean;
		/** Optional leading glyph shown before the value. */
		glyph?: string;
		/** Optional CSS token color applied to `glyph`. */
		glyphColor?: string;
	}

	export interface MapHoverAction {
		label: string;
		href?: string;
		onclick?: () => void;
		ariaLabel?: string;
	}

	export interface MapHoverCardProps extends Omit<
		HTMLAttributes<HTMLElement>,
		'children' | 'title'
	> {
		/** Eyebrow category label rendered above the title. */
		category?: string;
		/** Feature title. */
		title: string;
		/** Heading element level for `title`. Defaults to `2`. */
		headingLevel?: 2 | 3 | 4;
		/** Optional compact tag badge shown beside `subtitle`. */
		badge?: string;
		/** Optional subtitle line beside or below `badge`. */
		subtitle?: string;
		/** Key/value preview facts rendered in a definition list. */
		facts?: readonly MapHoverFact[];
		/** Exposes dismiss and footer actions for touch-pinned previews; passive hover stays inert. Defaults to `false`. */
		pinned?: boolean;
		/** Accessible label for the dismiss button (rendered when `pinned` and `onDismiss` are set). */
		closeLabel?: string;
		/** Called when the dismiss button is clicked. */
		onDismiss?: () => void;
		/** Footer action links or buttons rendered when `pinned` is true. */
		actions?: readonly MapHoverAction[];
		/** Optional explicit top-left coordinates positioned via `translate3d(x, y, 0)`. */
		position?: { readonly x: number; readonly y: number } | null;
		/**
		 * Smart point or bounding-box anchor in container coordinates. When supplied, the card
		 * measures itself and picks a non-overlapping side via `placeFloatingSurface` so it never
		 * covers the hovered marker or feature.
		 */
		anchor?: FloatingAnchor | null;
		/** Container bounds for `anchor` placement. Defaults to the card's offset parent box. */
		bounds?: FloatingRect | null;
		/** Preferred side relative to `anchor`. Defaults to `'top'`. */
		preferredSide?: FloatingSide;
		/** Minimum pixel clearance from `anchor`. Defaults to `14`. */
		gap?: number;
		/** Optional obstacle rectangles (such as map controls or legend) to avoid during `anchor` placement. */
		obstacles?: readonly FloatingRect[];
		/** Optional extra content rendered below the facts. */
		children?: Snippet;
		/** Optional custom footer content rendered when `pinned` is true. */
		footer?: Snippet;
		class?: string;
	}
</script>

<script lang="ts">
	import XIcon from '@lucide/svelte/icons/x';
	import { cn } from '@yesid/ui/cn';
	import { placeFloatingSurface } from '@yesid/ui/tooltip';
	import { observeSize } from '#lib/utils/observedSize.ts';
	import { Badge } from '@yesid/ui/badge';
	import { Button } from '@yesid/ui/button';
	import { Card } from '@yesid/ui/card';
	import { Separator } from '@yesid/ui/separator';

	let {
		category,
		title,
		headingLevel = 2,
		badge,
		subtitle,
		facts = [],
		pinned = false,
		closeLabel,
		onDismiss,
		actions = [],
		position = null,
		anchor = null,
		bounds = null,
		preferredSide = 'top',
		gap = 14,
		obstacles = [],
		children,
		footer,
		class: className,
		style,
		...rest
	}: MapHoverCardProps = $props();

	const titleId = $props.id();
	const headingTag = $derived(`h${headingLevel}` as 'h2' | 'h3' | 'h4');
	const showDismiss = $derived(pinned && Boolean(onDismiss) && Boolean(closeLabel));
	const showFooter = $derived(pinned && (actions.length > 0 || Boolean(footer)));

	let measuredSize = $state({ width: 0, height: 0 });
	let parentBounds = $state<FloatingRect | null>(null);

	function measureCard(node: HTMLElement): { destroy: () => void } {
		const update = () => {
			const rect = node.getBoundingClientRect();
			const width = rect.width || node.offsetWidth;
			const height = rect.height || node.offsetHeight;
			if (width !== measuredSize.width || height !== measuredSize.height) {
				measuredSize = { width, height };
			}
			const host = node.offsetParent as HTMLElement | null;
			if (host) {
				const hostWidth = host.clientWidth || host.getBoundingClientRect().width;
				const hostHeight = host.clientHeight || host.getBoundingClientRect().height;
				if (
					!parentBounds ||
					parentBounds.width !== hostWidth ||
					parentBounds.height !== hostHeight
				) {
					parentBounds = { x: 0, y: 0, width: hostWidth, height: hostHeight };
				}
			}
		};
		update();
		const stop = observeSize(node, update);
		return { destroy: stop };
	}

	const smartPlacement = $derived.by(() => {
		if (!anchor) return null;
		const effectiveBounds =
			bounds ??
			parentBounds ??
			(typeof window !== 'undefined'
				? { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }
				: { x: 0, y: 0, width: 800, height: 600 });
		return placeFloatingSurface({
			anchor,
			surface: measuredSize,
			bounds: effectiveBounds,
			preferredSide,
			gap,
			obstacles,
		});
	});

	const placedMode = $derived(smartPlacement ? 'anchor' : position ? 'cursor' : undefined);
	const resolvedCoords = $derived(
		smartPlacement ? { x: smartPlacement.x, y: smartPlacement.y } : position,
	);
	const positionStyle = $derived(
		resolvedCoords
			? `transform: translate3d(${resolvedCoords.x}px, ${resolvedCoords.y}px, 0);`
			: '',
	);
	const mergedStyle = $derived([positionStyle, style].filter(Boolean).join(' ') || undefined);
</script>

<article
	{...rest}
	use:measureCard
	class={cn('map-hover-card', className)}
	data-slot="map-hover-card"
	data-pinned={pinned ? 'true' : undefined}
	data-placed={placedMode}
	data-side={smartPlacement?.side}
	data-avoids-anchor={smartPlacement ? (smartPlacement.avoidsAnchor ? 'true' : 'false') : undefined}
	aria-labelledby={titleId}
	style={mergedStyle}
>
	<Card edge="neutral" textSize="inherit" class="map-hover-card-surface gap-2 p-3">
		<header class="hover-header" class:hover-header--pinned={showDismiss}>
			<div class="hover-header-copy">
				{#if category}
					<p class="hover-category" data-slot="map-hover-category">{category}</p>
				{/if}
				<svelte:element this={headingTag} id={titleId} class="hover-title">{title}</svelte:element>
			</div>
			{#if showDismiss}
				<Button
					type="button"
					variant="ghost"
					size="icon-tap"
					class="hover-close"
					data-slot="map-hover-close"
					aria-label={closeLabel}
					onclick={onDismiss}
				>
					<XIcon aria-hidden="true" />
				</Button>
			{/if}
		</header>

		{#if badge || subtitle}
			<p class="hover-lede" data-slot="map-hover-lede">
				{#if badge}
					<Badge variant="tag" size="xs" class="hover-badge">{badge}</Badge>
				{/if}
				{#if subtitle}
					<span class="hover-subtitle">{subtitle}</span>
				{/if}
			</p>
		{/if}

		{#if facts.length > 0}
			<Separator decorative />
			<dl class="hover-facts" data-slot="map-hover-facts">
				{#each facts as fact, index (`${fact.label}-${index}`)}
					<div class="hover-fact-row">
						<dt>{fact.label}</dt>
						<dd class="hover-fact-value">
							{#if fact.glyph}
								<span class="hover-fact-glyph" style:color={fact.glyphColor} aria-hidden="true">
									{fact.glyph}
								</span>
							{/if}
							<span class:hover-mono={fact.mono}>{fact.value}</span>
							{#if fact.detail}
								<span class="hover-detail">{fact.detail}</span>
							{/if}
						</dd>
					</div>
				{/each}
			</dl>
		{/if}

		{#if children}
			<div class="hover-extra" data-slot="map-hover-extra">
				{@render children()}
			</div>
		{/if}

		{#if showFooter}
			<Separator decorative />
			<div class="hover-actions" data-slot="map-hover-actions">
				{#each actions as action, index (`${action.label}-${index}`)}
					{#if action.href != null}
						<Button
							variant="ghost"
							size="sm"
							href={action.href}
							class="hover-action min-h-11"
							aria-label={action.ariaLabel}
							onclick={action.onclick}
						>
							{action.label}
						</Button>
					{:else}
						<Button
							type="button"
							variant="ghost"
							size="sm"
							class="hover-action min-h-11"
							aria-label={action.ariaLabel}
							onclick={action.onclick}
						>
							{action.label}
						</Button>
					{/if}
				{/each}
				{@render footer?.()}
			</div>
		{/if}
	</Card>
</article>

<style>
	.map-hover-card {
		display: block;
		min-inline-size: min(14rem, 100%);
		max-inline-size: min(20rem, 100%);
		font-family: var(--font-body);
		color: var(--foreground);
		pointer-events: none;
	}

	.map-hover-card[data-pinned='true'] {
		pointer-events: auto;
	}

	.map-hover-card[data-placed='cursor'],
	.map-hover-card[data-placed='anchor'] {
		position: absolute;
		z-index: var(--z-overlay);
		inset-block-start: 0;
		inset-inline-start: 0;
		will-change: transform;
	}

	.map-hover-card :global(.map-hover-card-surface) {
		box-shadow: var(--shadow-card);
	}

	.hover-header {
		display: grid;
		gap: 0.125rem;
		min-inline-size: 0;
	}

	.hover-header--pinned {
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: start;
		column-gap: 0.5rem;
	}

	.hover-header-copy {
		display: grid;
		gap: 0.125rem;
		min-inline-size: 0;
	}

	.map-hover-card :global(.hover-close) {
		margin: -0.5rem -0.5rem -0.5rem 0;
		color: var(--muted-foreground);
	}

	.map-hover-card :global(.hover-close:hover) {
		color: var(--foreground);
	}

	.hover-category {
		margin: 0;
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-weight: 500;
		line-height: 1.2;
		letter-spacing: var(--tracking-eyebrow);
		text-transform: uppercase;
		color: var(--muted-foreground);
	}

	.hover-title {
		margin: 0;
		min-inline-size: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-heading);
		font-size: var(--text-card-title);
		font-weight: 700;
		line-height: 1.15;
		letter-spacing: -0.01em;
		font-variant-numeric: tabular-nums;
	}

	.hover-lede {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
		min-inline-size: 0;
		margin: 0;
		font-size: var(--text-small);
		line-height: 1.4;
		color: var(--muted-foreground);
	}

	.hover-lede :global(.hover-badge) {
		font-family: var(--font-mono);
		white-space: nowrap;
	}

	.hover-subtitle {
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}

	.hover-facts {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		margin: 0;
	}

	.hover-fact-row {
		display: grid;
		grid-template-columns: minmax(5rem, 7rem) minmax(0, 1fr);
		column-gap: 0.75rem;
		align-items: baseline;
		padding-block: 0.375rem;
	}

	dt {
		min-inline-size: 0;
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		line-height: 1.3;
		color: var(--muted-foreground);
	}

	dd {
		min-inline-size: 0;
		margin: 0;
		overflow-wrap: anywhere;
		font-size: var(--text-small);
		line-height: 1.4;
	}

	.hover-fact-value {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem;
	}

	.hover-fact-glyph {
		margin-inline-end: 0.125rem;
		font-family: var(--font-mono);
		font-weight: 800;
	}

	.hover-mono,
	.hover-detail {
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
	}

	.hover-detail {
		color: var(--muted-foreground);
	}

	.hover-extra {
		min-inline-size: 0;
	}

	.hover-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.25rem 0.5rem;
	}

	.map-hover-card :global(.hover-action) {
		font-family: var(--font-mono);
		font-size: var(--text-caption);
		font-weight: 650;
		color: var(--primary);
		text-decoration: underline;
		text-underline-offset: 0.2em;
	}

	.map-hover-card :global(.hover-action:focus-visible),
	.map-hover-card :global(.hover-close:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	@media (prefers-reduced-motion: reduce) {
		.map-hover-card[data-placed='cursor'],
		.map-hover-card[data-placed='anchor'] {
			will-change: auto;
		}
	}
</style>
