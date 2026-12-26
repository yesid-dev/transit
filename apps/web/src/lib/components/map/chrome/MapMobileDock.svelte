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
		/** Bindable ref to the open sheet dialog container. */
		sheetContent?: HTMLElement | null;
		/** Optional sheet mode marker forwarded to `data-map-sheet-mode`. */
		sheetMode?: string;
		/** Full data source credit shown beneath the bottom buttons on compact screens. */
		sourceCredit?: string | null;
		/** Accessible label for the data source region when enlarged text makes it scroll. */
		sourceCreditLabel?: string;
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
		/** Called when the sheet opens and decides initial focus. */
		onOpenAutoFocus?: (event: Event) => void;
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
	import { Separator } from '@yesid/ui/separator';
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
		sheetContent = $bindable<HTMLElement | null>(null),
		sheetMode,
		sourceCredit = null,
		sourceCreditLabel = 'Data source',
		primaryPanel,
		secondaryPanel,
		onPeekHeight,
		onOpenPrimary,
		onOpenControls,
		onOpenChange,
		onPanelChange,
		onEscapeKeydown,
		onOpenAutoFocus,
		onCloseAutoFocus,
		class: className,
	}: MapMobileDockProps = $props();

	let secondaryScroll = $state<HTMLDivElement | null>(null);
	let creditOverflowing = $state(false);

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

<div
	class={cn('map-mobile-dock', className)}
	data-slot="map-mobile-dock"
	data-has-credit={sourceCredit ? '' : undefined}
	use:measurePeek
>
	<div class="map-mobile-peek" data-slot="map-mobile-peek">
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
	{#if sourceCredit}
		<div class="map-mobile-credit" data-slot="map-mobile-credit">
			<Separator decorative class="absolute inset-x-0 top-0" />
			<!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard access when enlarged text makes the source notice scroll.) -->
			<div
				class="map-mobile-credit-body"
				data-slot="map-mobile-credit-body"
				data-overflowing={creditOverflowing || undefined}
				role={creditOverflowing ? 'region' : undefined}
				aria-label={creditOverflowing ? sourceCreditLabel : undefined}
				tabindex={creditOverflowing ? 0 : undefined}
				{@attach (node) => {
					void sourceCredit;
					const measure = () => {
						creditOverflowing = node.scrollHeight > node.clientHeight + 1;
					};
					measure();
					if (typeof ResizeObserver === 'undefined') return;
					const observer = new ResizeObserver(measure);
					observer.observe(node);
					return () => observer.disconnect();
				}}
			>
				<p>{sourceCredit}</p>
			</div>
		</div>
	{/if}
</div>

{#if sheetVisible}
	<Sheet {open} onOpenChange={handleOpenChange}>
		<SheetContent
			bind:ref={sheetContent}
			side="bottom"
			{modal}
			{closeLabel}
			{detents}
			bind:detent
			{handleLabel}
			class="max-h-dvh overflow-hidden p-[min(1rem,16px)] focus-visible:outline-none data-[detent=peek]:py-[min(0.5rem,8px)] data-[detent=full]:z-[calc(var(--z-nav)+1)]"
			data-slot="map-mobile-sheet"
			data-map-sheet-mode={sheetMode}
			{onEscapeKeydown}
			{onOpenAutoFocus}
			{onCloseAutoFocus}
		>
			<SheetTitle class="sr-only">{sheetTitle}</SheetTitle>
			<Tabs
				value={effectivePanel}
				onValueChange={handlePanelChange}
				class="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-[min(0.5rem,8px)]"
			>
				<TabsList
					class="flex h-auto w-full flex-wrap gap-[min(0.25rem,4px)] p-[min(0.25rem,4px)]"
					aria-label={panelAriaLabel}
				>
					<TabsTrigger
						value="primary"
						class="min-w-fit flex-[1_1_0%] whitespace-normal px-[min(0.75rem,12px)] py-[min(0.5rem,6px)] leading-tight"
					>
						{listTabLabel}
					</TabsTrigger>
					<TabsTrigger
						value="secondary"
						class="min-w-fit flex-[1_1_0%] whitespace-normal px-[min(0.75rem,12px)] py-[min(0.5rem,6px)] leading-tight"
					>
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
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: min(0.5rem, 8px);
		pointer-events: none;
		container: map-peek / inline-size;
	}

	.map-mobile-dock[data-has-credit] {
		inset-block-end: 0;
	}

	.map-mobile-credit {
		position: relative;
		pointer-events: auto;
		box-sizing: border-box;
		min-inline-size: 0;
		inline-size: 100%;
		background: color-mix(in srgb, var(--card) 92%, transparent);
		color: var(--muted-foreground);
		font-size: var(--text-micro);
		line-height: 1.25;
		text-align: start;
		-webkit-backdrop-filter: blur(var(--glass-blur-sm));
		backdrop-filter: blur(var(--glass-blur-sm));
	}

	.map-mobile-credit-body {
		box-sizing: border-box;
		max-block-size: max(min(3rem, 56px), min(28dvh, calc(100dvh - 22rem)));
		overflow-y: auto;
		overscroll-behavior: contain;
		touch-action: pan-y;
		padding: min(0.3125rem, 5px) min(0.75rem, 12px)
			max(min(0.3125rem, 5px), env(safe-area-inset-bottom));
	}

	@media (orientation: landscape) and (max-height: 32rem) {
		.map-mobile-credit-body {
			max-block-size: min(26dvh, 72px);
		}
	}

	.map-mobile-credit-body p {
		margin: 0;
		text-wrap: pretty;
	}

	.map-mobile-credit-body:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}

	@container map-peek (inline-size >= 36rem) {
		.map-mobile-credit {
			text-align: center;
		}
	}

	.map-mobile-peek {
		inline-size: max-content;
		max-inline-size: calc(100% - min(1.5rem, 24px));
		margin-inline: auto;
		display: flex;
		align-items: stretch;
		justify-content: center;
		gap: min(0.5rem, 8px);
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

	.map-mobile-peek :global(.peek-button svg) {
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
</style>
