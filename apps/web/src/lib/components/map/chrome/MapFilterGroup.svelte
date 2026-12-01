<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { HTMLFieldsetAttributes } from 'svelte/elements';

	export interface MapFilterGroupProps extends Omit<HTMLFieldsetAttributes, 'children'> {
		/** Visible label for the collapsible header and accessible name for the fieldset. */
		label: string;
		/** Whether the filter group is expanded (bindable). Defaults to `true`. */
		open?: boolean;
		/** Called when the expanded state changes. */
		onOpenChange?: (open: boolean) => void;
		/** Active filter count badge displayed when greater than zero. Defaults to `0`. */
		count?: number;
		/** Optional accessible label for the active count badge. */
		countAriaLabel?: string;
		/** Optional guidance shown above the filter controls when expanded. */
		help?: string;
		/** Render a decorative separator above the filter group. Defaults to `false`. */
		separator?: boolean;
		/** Optional leading icon snippet rendered before the label. */
		icon?: Snippet;
		/** Optional reset button label rendered when `count > 0` and `onReset` is provided. */
		resetLabel?: string;
		/** Optional handler invoked when the reset button is clicked. */
		onReset?: () => void;
		/** Filter controls rendered inside the collapsible body. */
		children?: Snippet;
		class?: string;
	}
</script>

<script lang="ts">
	import type { HTMLButtonAttributes } from 'svelte/elements';
	import { ChevronToggle } from '@yesid/ui/brand';
	import { cn } from '@yesid/ui/cn';
	import { Button } from '@yesid/ui/button';
	import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@yesid/ui/collapsible';
	import { Separator } from '@yesid/ui/separator';

	let {
		label,
		open = $bindable(true),
		onOpenChange,
		count = 0,
		countAriaLabel,
		help,
		separator = false,
		icon,
		resetLabel,
		onReset,
		children,
		class: className,
		...rest
	}: MapFilterGroupProps = $props();

	function triggerButtonProps(raw: Record<string, unknown>): HTMLButtonAttributes {
		return raw as HTMLButtonAttributes;
	}
</script>

<fieldset
	{...rest}
	class={cn('map-filter-group', className)}
	data-slot="map-filter-group"
	aria-label={label}
>
	{#if separator}
		<Separator decorative />
	{/if}
	<Collapsible bind:open {onOpenChange}>
		<div class="map-filter-header">
			<CollapsibleTrigger>
				{#snippet child({ props })}
					<Button
						{...triggerButtonProps(props)}
						variant="ghost"
						size="sm"
						type="button"
						class="map-filter-trigger min-h-11 min-w-0 flex-1 justify-start gap-2 px-1 text-start"
						data-slot="map-filter-trigger"
					>
						{#if icon}
							<span class="map-filter-icon" aria-hidden="true">{@render icon()}</span>
						{/if}
						<span class="map-filter-label">{label}</span>
						{#if count > 0}
							<span
								class="map-filter-count"
								data-slot="map-filter-count"
								aria-label={countAriaLabel}
							>
								{count}
							</span>
						{/if}
						<ChevronToggle {open} size="sm" direction="right" class="ms-auto shrink-0" />
					</Button>
				{/snippet}
			</CollapsibleTrigger>
			{#if count > 0 && resetLabel && onReset}
				<Button
					variant="ghost"
					size="sm"
					type="button"
					class="map-filter-reset min-h-11 shrink-0"
					data-slot="map-filter-reset"
					onclick={onReset}
				>
					{resetLabel}
				</Button>
			{/if}
		</div>
		<CollapsibleContent>
			<div class="map-filter-content" data-slot="map-filter-content">
				{#if help}
					<p class="map-filter-help">{help}</p>
				{/if}
				{@render children?.()}
			</div>
		</CollapsibleContent>
	</Collapsible>
</fieldset>

<style>
	.map-filter-group {
		min-inline-size: 0;
		margin: 0;
		padding: 0;
		border: 0;
	}

	.map-filter-header {
		display: flex;
		align-items: center;
		gap: 0.25rem;
		min-inline-size: 0;
	}

	.map-filter-group :global(.map-filter-trigger) {
		min-block-size: var(--size-tap-min);
		color: var(--foreground);
		border-radius: var(--radius-sm);
	}

	.map-filter-group :global(.map-filter-trigger:focus-visible),
	.map-filter-group :global(.map-filter-reset:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	.map-filter-icon {
		display: inline-grid;
		place-items: center;
		inline-size: 1rem;
		block-size: 1.5rem;
		flex: none;
		color: var(--primary);
	}

	.map-filter-label {
		min-inline-size: 0;
		overflow-wrap: anywhere;
		font-family: var(--font-body);
		font-size: var(--text-caption);
		font-weight: 600;
	}

	.map-filter-count {
		display: inline-grid;
		place-items: center;
		min-inline-size: 1.25rem;
		block-size: 1.25rem;
		padding-inline: 0.25rem;
		font-family: var(--font-mono);
		font-size: var(--text-micro);
		font-variant-numeric: tabular-nums;
		color: var(--primary-foreground);
		background: var(--primary);
		border-radius: var(--radius-sm);
	}

	.map-filter-content {
		min-inline-size: 0;
		padding-block-end: 0.375rem;
	}

	.map-filter-help {
		margin: 0 0 0.375rem;
		font-size: var(--text-caption);
		line-height: 1.4;
		color: var(--muted-foreground);
	}
</style>
