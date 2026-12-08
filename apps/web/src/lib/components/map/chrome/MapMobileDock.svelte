<script lang="ts" module>
	import type { Snippet } from 'svelte';
	import type { SheetDetent } from '@yesid/ui/sheet';

	export type MapMobileDockPanel = 'primary' | 'secondary';

	export interface MapMobileDockProps {
		/** Whether the bottom sheet itself is mounted and interactive. Defaults to `true`. */
		sheetVisible?: boolean;
		/** Whether the bottom sheet is open (bindable). Defaults to `false`. */
		open?: boolean;
		/** Active tab panel inside the sheet (bindable). Defaults to `'primary'`. */
		activePanel?: MapMobileDockPanel;
		/** Forces the primary tab active while viewing an item detail inside the primary panel. */
		lockPrimary?: boolean;
		/** Overrides `aria-expanded` on the secondary controls button when externally controlled. */
		controlsExpanded?: boolean;
		/** Ordered bottom-sheet detents (at least two, smallest to largest). */
		detents: readonly SheetDetent[];
		/** Active detent id (bindable). */
		detent?: string;
		/** Whether the sheet runs in modal mode. Defaults to `true`. */
		modal?: boolean;
		/** Visually hidden accessible title for the sheet dialog (`SheetTitle`). */
		sheetTitle: string;
		/** Label for the primary tab trigger inside the sheet. */
		listTabLabel: string;
		/** Label for the secondary tab trigger inside the sheet. */
		secondaryTabLabel: string;
		/** Visible label for the secondary controls button in the bottom peek bar. */
		controlsButtonLabel: string;
		/** Accessible name for the secondary controls button in the bottom peek bar. */
		controlsAriaLabel: string;
		/** Accessible label for the tablist inside the sheet. */
		panelAriaLabel: string;
		/** Accessible label for the sheet close button. */
		closeLabel: string;
		/** Accessible label for the sheet drag handle. */
		handleLabel: string;
		/** Full summary text shown on wider containers and used as the primary button's `aria-label`. */
		peekLabelFull: string;
		/** Compact summary text shown on narrower containers. */
		peekLabelCompact: string;
		/** Bindable ref to the primary peek button. */
		primaryTrigger?: HTMLButtonElement | null;
		/** Bindable ref to the controls peek button. */
		controlsTrigger?: HTMLButtonElement | null;
		/** Optional sheet mode marker forwarded to `data-map-sheet-mode`. */
		sheetMode?: string;
		/** Content rendered inside the primary tab panel. */
		primaryPanel: Snippet;
		/** Content rendered inside the secondary tab panel. */
		secondaryPanel: Snippet;
		/** Called when the bottom peek bar's height changes. */
		onPeekHeight?: (height: number) => void;
		/** Called when the primary peek button is activated. */
		onOpenPrimary?: () => void;
		/** Called when the controls peek button is activated. */
		onOpenControls?: () => void;
		/** Called when the sheet's open state changes. */
		onOpenChange?: (open: boolean) => void;
		/** Called when the active tab panel changes. */
		onPanelChange?: (panel: MapMobileDockPanel) => void;
		/** Called when Escape is pressed inside the sheet. */
		onEscapeKeydown?: (event: KeyboardEvent) => void;
		/** Called when the sheet closes and restores focus. */
		onCloseAutoFocus?: (event: Event) => void;
		class?: string;
	}
</script>

<script lang="ts">
	import ListIcon from '@lucide/svelte/icons/list';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import { cn } from '@yesid/ui/cn';
	import { observeSize } from '#lib/utils/observedSize.ts';
	import { Button } from '@yesid/ui/button';
	import { Sheet, SheetContent, SheetTitle } from '@yesid/ui/sheet';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '@yesid/ui/tabs';

	let {
		sheetVisible = true,
		open = $bindable(false),
		activePanel = $bindable<MapMobileDockPanel>('primary'),
		lockPrimary = false,
		controlsExpanded,
		detents,
		detent = $bindable(),
		modal = true,
		sheetTitle,
		listTabLabel,
		secondaryTabLabel,
		controlsButtonLabel,
		controlsAriaLabel,
		panelAriaLabel,
		closeLabel,
		handleLabel,
		peekLabelFull,
		peekLabelCompact,
		primaryTrigger = $bindable<HTMLButtonElement | null>(null),
		controlsTrigger = $bindable<HTMLButtonElement | null>(null),
		sheetMode,
		primaryPanel,
		secondaryPanel,
		onPeekHeight,
		onOpenPrimary,
		onOpenControls,
		onOpenChange,
		onPanelChange,
		onEscapeKeydown,
		onCloseAutoFocus,
		class: className,
	}: MapMobileDockProps = $props();

	let secondaryScroll = $state<HTMLDivElement | null>(null);

	const effectivePanel = $derived<MapMobileDockPanel>(lockPrimary ? 'primary' : activePanel);
	const isControlsExpanded = $derived(
		controlsExpanded ?? (sheetVisible && open && effectivePanel === 'secondary'),
	);

	$effect(() => {
		if (effectivePanel !== 'primary' && secondaryScroll) {
			secondaryScroll.scrollTop = 0;
		}
	});

	function measurePeek(node: HTMLElement): { destroy: () => void } {
		return {
			destroy: observeSize(node, () => onPeekHeight?.(node.clientHeight)),
		};
	}

	function handleOpenPrimary(): void {
		if (onOpenPrimary) {
			onOpenPrimary();
			return;
		}
		activePanel = 'primary';
		open = true;
		onPanelChange?.('primary');
		onOpenChange?.(true);
	}

	function handleOpenControls(): void {
		if (onOpenControls) {
			onOpenControls();
			return;
		}
		activePanel = 'secondary';
		open = true;
		onPanelChange?.('secondary');
		onOpenChange?.(true);
	}

	function handleOpenChange(next: boolean): void {
		open = next;
		onOpenChange?.(next);
	}

	function handlePanelChange(next: string): void {
		const panel: MapMobileDockPanel = next === 'secondary' ? 'secondary' : 'primary';
		activePanel = panel;
		onPanelChange?.(panel);
	}
</script>

<div class={cn('map-mobile-dock', className)} data-slot="map-mobile-dock">
	<div class="map-mobile-peek" data-slot="map-mobile-peek" use:measurePeek>
		<Button
			class="map-mobile-primary-button peek-button min-w-0 flex-1 justify-start gap-1.5 px-3 text-left"
			variant="outline"
			size="sm"
			bind:ref={primaryTrigger}
			data-slot="map-mobile-primary-trigger"
			aria-expanded={sheetVisible && open}
			aria-haspopup="dialog"
			aria-label={peekLabelFull}
			wrap
			onclick={handleOpenPrimary}
		>
			<ListIcon size={17} aria-hidden="true" class="shrink-0" />
			<span class="min-w-0 tabular-nums" aria-hidden="true">
				<span class="peek-label-compact">{peekLabelCompact}</span>
				<span class="peek-label-full">{peekLabelFull}</span>
			</span>
		</Button>
		<Button
			variant="outline"
			size="sm"
			class="peek-button shrink-0 gap-1.5 px-3 py-2"
			bind:ref={controlsTrigger}
			data-slot="map-mobile-controls-trigger"
			aria-label={controlsAriaLabel}
			aria-expanded={isControlsExpanded}
			aria-haspopup="dialog"
			onclick={handleOpenControls}
		>
			<SlidersHorizontalIcon size={17} aria-hidden="true" class="shrink-0" />
			<span class="peek-controls-label">{controlsButtonLabel}</span>
		</Button>
	</div>
</div>

{#if sheetVisible}
	<Sheet {open} onOpenChange={handleOpenChange}>
		<SheetContent
			side="bottom"
			{modal}
			{closeLabel}
			{detents}
			bind:detent
			{handleLabel}
			class="max-h-dvh overflow-hidden p-4 data-[detent=peek]:py-2 data-[detent=full]:z-[calc(var(--z-nav)+1)]"
			data-slot="map-mobile-sheet"
			data-map-sheet-mode={sheetMode}
			data-ripple-exempt
			{onEscapeKeydown}
			{onCloseAutoFocus}
		>
			<SheetTitle class="sr-only">{sheetTitle}</SheetTitle>
			<Tabs
				value={effectivePanel}
				onValueChange={handlePanelChange}
				class="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-2"
			>
				<TabsList class="map-mobile-tabs-list h-auto w-full" aria-label={panelAriaLabel}>
					<TabsTrigger value="primary" class="min-h-11 min-w-0 whitespace-normal">
						{listTabLabel}
					</TabsTrigger>
					<TabsTrigger value="secondary" class="min-h-11 min-w-0 whitespace-normal">
						{secondaryTabLabel}
					</TabsTrigger>
				</TabsList>
				<TabsContent value="primary" class="grid min-h-0 grid-rows-[minmax(0,1fr)]">
					{@render primaryPanel()}
				</TabsContent>
				<div
					bind:this={secondaryScroll}
					class="min-h-0 min-w-0 overflow-y-auto overscroll-contain touch-pan-y scroll-py-2"
					data-slot="map-mobile-secondary-scroll"
					hidden={effectivePanel === 'primary'}
				>
					<TabsContent value="secondary" class="min-w-0">
						{@render secondaryPanel()}
					</TabsContent>
				</div>
			</Tabs>
		</SheetContent>
	</Sheet>
{/if}

<style>
	.map-mobile-dock {
		position: absolute;
		z-index: 2;
		inset-inline: 0;
		inset-block-end: var(--map-peek-bottom, 0.75rem);
		pointer-events: none;
		container: map-peek / inline-size;
	}

	.map-mobile-peek {
		inline-size: max-content;
		max-inline-size: calc(100% - min(1.5rem, 24px));
		margin-inline: auto;
		display: flex;
		align-items: stretch;
		justify-content: center;
		gap: 0.5rem;
		pointer-events: none;
	}

	.map-mobile-peek :global(.peek-button) {
		pointer-events: auto;
		block-size: auto;
		min-block-size: var(--size-tap-min);
		min-inline-size: var(--size-tap-min);
		padding-inline: min(0.75rem, 12px);
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		background: var(--card);
		color: var(--foreground);
		box-shadow: var(--shadow-card);
	}

	.map-mobile-peek :global(.peek-button > svg) {
		inline-size: 17px;
		block-size: 17px;
	}

	.map-mobile-peek :global(.peek-button:hover),
	.map-mobile-peek :global(.peek-button:active) {
		border-color: var(--border);
		background: var(--muted);
		color: var(--foreground);
	}

	.map-mobile-peek :global(.peek-button[aria-expanded='true']) {
		border-color: var(--border);
		background: var(--muted);
		color: var(--primary);
	}

	@media (prefers-reduced-motion: no-preference) {
		.map-mobile-peek :global(.peek-button:active) {
			translate: 0 1px;
		}
	}

	.map-mobile-peek :global(.peek-button:focus-visible) {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	.peek-controls-label,
	.peek-label-full {
		display: none;
	}

	@container map-peek (inline-size >= 21.25rem) {
		.peek-controls-label {
			display: inline;
		}
	}

	@container map-peek (inline-size >= 24.375rem) {
		.peek-label-full {
			display: inline;
		}
		.peek-label-compact {
			display: none;
		}
	}

	:global([data-slot='map-mobile-sheet'] [data-slot='tabs']) {
		container-type: inline-size;
	}

	:global([data-slot='map-mobile-sheet'] .map-mobile-tabs-list) {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}

	@container (inline-size < 14rem) {
		:global([data-slot='map-mobile-sheet'] .map-mobile-tabs-list) {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
