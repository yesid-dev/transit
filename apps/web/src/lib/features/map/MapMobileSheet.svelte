<script lang="ts">
	import ListIcon from '@lucide/svelte/icons/list';
	import SlidersHorizontalIcon from '@lucide/svelte/icons/sliders-horizontal';
	import { Button } from '@yesid/ui/button';
	import { Sheet, SheetContent, SheetTitle, type SheetDetent } from '@yesid/ui/sheet';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '@yesid/ui/tabs';
	import type { Snippet } from 'svelte';
	import { frameCopy } from '#lib/components/shell/frameControlsState.ts';
	import { sheetCopy } from '#lib/components/shell/sheet.copy.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { observedSize } from '#lib/utils/observedSize.ts';

	interface Props {
		locale: Locale;
		controlsVisible: boolean;
		open: boolean;
		detailOpen: boolean;
		controlsSheetOpen: boolean;
		mobilePanel: 'list' | 'legend';
		sheetMode: 'detail' | 'nearby' | 'in-view';
		detents: readonly SheetDetent[];
		detent?: string;
		inViewTrigger?: HTMLButtonElement | null;
		controlsTrigger?: HTMLButtonElement | null;
		viewLabel: string;
		listTabLabel: string;
		legendTitle: string;
		peekReadingFull: string;
		peekReadingCompact: string;
		phoneList: Snippet;
		phoneLegend: Snippet;
		onPeekHeight: (height: number) => void;
		onOpenList: () => void;
		onOpenControls: () => void;
		onOpenChange: (open: boolean) => void;
		onPanelChange: (panel: string) => void;
		onEscapeKeydown: (event: KeyboardEvent) => void;
		onCloseAutoFocus: (event: Event) => void;
	}

	let {
		locale,
		controlsVisible,
		open,
		detailOpen,
		controlsSheetOpen,
		mobilePanel,
		sheetMode,
		detents,
		detent = $bindable('half'),
		inViewTrigger = $bindable<HTMLButtonElement | null>(null),
		controlsTrigger = $bindable<HTMLButtonElement | null>(null),
		viewLabel,
		listTabLabel,
		legendTitle,
		peekReadingFull,
		peekReadingCompact,
		phoneList,
		phoneLegend,
		onPeekHeight,
		onOpenList,
		onOpenControls,
		onOpenChange,
		onPanelChange,
		onEscapeKeydown,
		onCloseAutoFocus,
	}: Props = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	let mobileControlsScroll = $state<HTMLDivElement>();
	$effect(() => {
		if (mobilePanel !== 'list' && mobileControlsScroll) mobileControlsScroll.scrollTop = 0;
	});
</script>

<div class="map-mobile-peek-wrap">
	<div
		class="map-mobile-peek"
		data-slot="map-mobile-peek"
		{@attach observedSize('clientHeight', onPeekHeight)}
	>
		<Button
			class="map-in-view-button peek-button min-w-0 flex-1 justify-start gap-1.5 px-3 text-left"
			variant="outline"
			size="sm"
			bind:ref={inViewTrigger}
			data-testid="map-list-button"
			aria-expanded={controlsVisible && open}
			aria-haspopup="dialog"
			aria-label={peekReadingFull}
			wrap
			onclick={onOpenList}
		>
			<ListIcon size={17} aria-hidden="true" class="shrink-0" />
			<span class="min-w-0 tabular-nums" aria-hidden="true">
				<span class="peek-reading-compact">{peekReadingCompact}</span>
				<span class="peek-reading-full">{peekReadingFull}</span>
			</span>
		</Button>
		<Button
			variant="outline"
			size="sm"
			class="peek-button shrink-0 gap-1.5 px-3 py-2"
			bind:ref={controlsTrigger}
			aria-label={tr('Open map controls', 'Ouvrir les options de la carte')}
			aria-expanded={controlsSheetOpen}
			aria-haspopup="dialog"
			data-testid="map-controls-button"
			onclick={onOpenControls}
		>
			<SlidersHorizontalIcon size={17} aria-hidden="true" class="shrink-0" />
			<span class="peek-controls-label">{frameCopy[locale].controls}</span>
		</Button>
	</div>
</div>

{#if controlsVisible}
	<Sheet {open} {onOpenChange}>
		<SheetContent
			side="bottom"
			closeLabel={tr('Close', 'Fermer')}
			{detents}
			bind:detent
			handleLabel={sheetCopy[locale].height}
			class="max-h-dvh overflow-hidden p-4 data-[detent=peek]:py-2"
			data-slot="bottom-sheet"
			data-m6c2-detail-sheet
			data-map-in-view-sheet
			data-map-sheet-mode={sheetMode}
			{onEscapeKeydown}
			data-ripple-exempt
			{onCloseAutoFocus}
		>
			<SheetTitle class="sr-only">{viewLabel}</SheetTitle>
			<Tabs
				value={detailOpen ? 'list' : mobilePanel}
				onValueChange={onPanelChange}
				class="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] gap-2"
			>
				<TabsList
					class="grid h-auto w-full grid-flow-col auto-cols-[minmax(max-content,1fr)] overflow-x-auto overscroll-x-contain"
					aria-label={tr('Map panels', 'Panneaux de la carte')}
				>
					<TabsTrigger value="list" class="min-h-11">{listTabLabel}</TabsTrigger>
					<TabsTrigger value="legend" class="min-h-11">{legendTitle}</TabsTrigger>
				</TabsList>
				<TabsContent value="list" class="grid min-h-0 grid-rows-[minmax(0,1fr)]">
					{@render phoneList()}
				</TabsContent>
				<div
					bind:this={mobileControlsScroll}
					class="min-h-0 min-w-0 overflow-y-auto overscroll-contain touch-pan-y scroll-py-2"
					data-slot="map-left-sheet-scroll"
					hidden={detailOpen || mobilePanel === 'list'}
				>
					<TabsContent value="legend" class="min-w-0">
						{@render phoneLegend()}
					</TabsContent>
				</div>
			</Tabs>
		</SheetContent>
	</Sheet>
{/if}

<style>
	.map-mobile-peek-wrap {
		position: absolute;
		z-index: 2;
		inset-inline: 0;
		inset-block-end: var(--map-peek-bottom);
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
		outline: 2px solid var(--primary);
		outline-offset: 2px;
	}
	.peek-controls-label,
	.peek-reading-full {
		display: none;
	}
	@container map-peek (inline-size >= 21.25rem) {
		.peek-controls-label {
			display: inline;
		}
	}
	@container map-peek (inline-size >= 24.375rem) {
		.peek-reading-full {
			display: inline;
		}
		.peek-reading-compact {
			display: none;
		}
	}
</style>
