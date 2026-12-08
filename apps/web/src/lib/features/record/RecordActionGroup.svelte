<script lang="ts">
	import { page } from '$app/state';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import Link2Icon from '@lucide/svelte/icons/link-2';
	import PrinterIcon from '@lucide/svelte/icons/printer';
	import QuoteIcon from '@lucide/svelte/icons/quote';
	import { ActionBar, ActionButton, CopyButton } from '@yesid/ui/brand';
	import * as Collapsible from '@yesid/ui/collapsible';
	import * as Sheet from '@yesid/ui/sheet';
	import { Separator } from '@yesid/ui/separator';
	import type { Snippet } from 'svelte';
	import { actionSheetLayout } from '#lib/components/shared/actionSheetLayout.svelte.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
	import { carryFrameState } from '#lib/site/frameState.ts';
	import { readRecordPageStamp, recordPrints } from '#lib/site/recordPageStampContext.ts';
	import ChartDatumPopover from '#lib/components/dataviz/chart/ChartDatumPopover.svelte';
	import { createChartDatumPopover } from '#lib/components/dataviz/chart/useChartDatumPopover.svelte.ts';
	import { createTouchTapTracker } from '#lib/components/dataviz/chart/tapPointer.ts';

	let {
		locale,
		href,
		files,
		reserveDownload = false,
		groupLabel,
		createDownload,
		citation,
		figures,
		print,
		printDisabled = false,
		printNote,
	}: {
		locale: Locale;
		href: string;
		files: readonly {
			href?: string;
			label: string;
			download?: string;
			columns?: readonly string[];
			/** The file's size, written for people, when it is known before the download. */
			size?: string | null;
		}[];
		reserveDownload?: boolean;
		groupLabel?: string;
		createDownload?: () => { href: string; filename: string } | null;
		/** The page's citation, one CiteBlock, shown first. */
		citation: Snippet;
		/** One CiteBlock per card, under "Cite one figure". */
		figures?: Snippet;
		print?: () => void;
		printDisabled?: boolean;
		/** What printing gives, read with the Print button and shown on hover. */
		printNote?: string;
	} = $props();
	const fr = $derived(locale === 'fr');
	const printPage = () => window.print();
	// A report's Record view prints, also when its address does not name the Record frame.
	const pageStamp = readRecordPageStamp();
	const printAction = $derived(
		print ?? (recordPrints(page.url, pageStamp()) ? printPage : undefined),
	);
	// Four actions on a phone read as two even rows, not three and one alone.
	const fourActions = $derived(
		Boolean(printAction) && Boolean(createDownload || files.length || reserveDownload),
	);
	const windowLayout = actionSheetLayout();
	const closeLabel = $derived(fr ? 'Fermer' : 'Close');
	const citeLabel = $derived(fr ? 'Citer' : 'Cite');
	const citeSheetTitle = $derived(fr ? 'Citer ce bilan' : 'Cite this record');
	let downloadTitle = $state<HTMLElement | null>(null);
	let citeTitle = $state<HTMLElement | null>(null);
	const uid = $props.id();
	const figuresId = `${uid}-figures`;
	// Download sits in a form that leads to the same dates' files on the Download page, so a press
	// before the page has hydrated still leads somewhere. Once hydrated, it opens the window instead.
	const downloadPage = $derived.by(() => {
		const pinned = new URL(href, 'https://transit.invalid');
		const page = localizeHref(
			'/download',
			locale,
			pinned.searchParams.get('provider') ?? undefined,
		);
		const target = new URL(carryFrameState(page, pinned), 'https://transit.invalid');
		return { action: target.pathname + '#daily-files', fields: [...target.searchParams] };
	});
	function openInPlace(event: MouseEvent, open: unknown) {
		// Open first: the window's own handler skips an event whose default is already prevented.
		if (typeof open === 'function') open(event);
		event.preventDefault();
	}
	const printNoteId = `${uid}-print`;
	const printPopover = createChartDatumPopover();
	const printTapTracker = createTouchTapTracker();

	$effect(() => {
		if (!printDisabled || !printNote) printPopover.close(false);
	});

	function handleDisabledPrintTap(event: MouseEvent & { currentTarget: HTMLSpanElement }): void {
		if (!printDisabled || !printNote) return;
		const { isTouchTap, dismissedKey } = printTapTracker.consumeClick(event);
		if (!isTouchTap) return;
		event.preventDefault();
		event.stopPropagation();
		if (
			dismissedKey === printNoteId ||
			(printPopover.open && printPopover.model?.key === printNoteId)
		) {
			printPopover.close(false);
			return;
		}
		printPopover.openFromTrigger(
			event.currentTarget,
			{
				key: printNoteId,
				heading: fr ? 'Imprimer' : 'Print',
				rows: [{ label: '', value: printNote }],
			},
			event.currentTarget,
		);
	}

	function download(): void {
		const file = createDownload?.();
		if (!file) return;
		const link = document.createElement('a');
		link.href = file.href;
		link.download = file.filename;
		link.hidden = true;
		document.body.append(link);
		try {
			link.click();
		} finally {
			link.remove();
		}
	}
</script>

{#snippet columnList(columns: readonly string[])}
	<ul class="list-disc ps-5">
		{#each columns as column, index (index)}<li>{column}</li>{/each}
	</ul>
{/snippet}

{#key href}
	<ActionBar
		label={groupLabel ?? (fr ? 'Actions du bilan' : 'Record actions')}
		layout={fourActions ? 'even-mobile' : 'wrap'}
		class="record-action-bar lg:w-max"
	>
		<CopyButton
			size="compact"
			text={href}
			label={transitTerms[locale].action.copyLink}
			copiedLabel={fr ? 'Copié' : 'Copied'}
			announcement={fr ? 'Lien copié.' : 'Link copied.'}
			failedLabel={fr ? 'Copiez le lien ci-dessous.' : 'Copy the link below.'}
			fallbackLabel={fr ? 'Lien vers cette vue' : 'Link to this view'}
		>
			{#snippet icon()}<Link2Icon aria-hidden="true" />{/snippet}
		</CopyButton>
		{#if createDownload}
			<ActionButton size="compact" onclick={download}>
				{#snippet icon()}<DownloadIcon aria-hidden="true" />{/snippet}
				{fr ? 'Télécharger' : 'Download'}
			</ActionButton>
		{:else if files.length}
			<form class="inline-flex max-w-full" method="get" action={downloadPage.action}>
				{#each downloadPage.fields as [name, value] (name)}<input
						type="hidden"
						{name}
						{value}
					/>{/each}
				<Sheet.Root>
					<Sheet.Trigger {...windowLayout.trigger}>
						{#snippet child({ props })}<ActionButton
								{...props}
								size="compact"
								type="submit"
								onclick={(event: MouseEvent) => openInPlace(event, props.onclick)}
							>
								{#snippet icon()}<DownloadIcon aria-hidden="true" />{/snippet}
								{fr ? 'Télécharger' : 'Download'}
							</ActionButton>{/snippet}
					</Sheet.Trigger>
					<Sheet.Content
						side={windowLayout.side}
						showCloseButton={true}
						{closeLabel}
						class={windowLayout.centered
							? undefined
							: 'max-h-[90dvh] overflow-y-auto overscroll-contain'}
						onOpenAutoFocus={(event) => windowLayout.focusTitle(event, downloadTitle)}
					>
						<Sheet.Header>
							<Sheet.Title
								bind:ref={downloadTitle}
								tabindex={windowLayout.centered ? -1 : undefined}
								class={windowLayout.titleClass}
								>{fr ? 'Télécharger les fichiers CSV' : 'Download the CSV files'}</Sheet.Title
							>
						</Sheet.Header>
						<Sheet.Body class="pb-4">
							<ul class="grid min-w-0 gap-1 wrap-break-word" role="list" data-slot="download-files">
								{#each files as file, index (index)}
									<li class="min-w-0" data-slot="download-file">
										<div
											class={[
												'flex min-w-0 items-center justify-between gap-x-4',
												!windowLayout.centered && 'flex-wrap',
											]}
										>
											{#if file.href}<a
													class="inline-flex min-h-11 min-w-0 items-center text-primary underline"
													href={file.href}
													download={file.download ?? true}>{file.label}</a
												>{:else}<p class="m-0 inline-flex min-h-11 items-center">
													{file.label}
												</p>{/if}
											{#if file.size}<span
													class="shrink-0 font-mono text-caption text-muted-foreground tabular-nums"
													data-slot="download-file-size">{file.size}</span
												>{/if}
										</div>
										{#if file.columns?.length && windowLayout.centered}
											<Collapsible.Root>
												<Collapsible.Trigger class="min-h-11 cursor-pointer text-start underline">
													{fr ? 'Colonnes du CSV' : 'CSV columns'}
													<span class="sr-only">{file.label}</span>
												</Collapsible.Trigger>
												<Collapsible.Content>
													{@render columnList(file.columns)}
												</Collapsible.Content>
											</Collapsible.Root>
										{:else if file.columns?.length}
											<details>
												<summary class="min-h-11 cursor-pointer py-3">
													{fr ? 'Colonnes du CSV' : 'CSV columns'}
													<span class="sr-only">{file.label}</span>
												</summary>
												{@render columnList(file.columns)}
											</details>
										{/if}
									</li>
								{/each}
							</ul>
						</Sheet.Body>
					</Sheet.Content>
				</Sheet.Root>
			</form>
		{:else if reserveDownload}
			<ActionButton size="compact" class="invisible" aria-hidden="true" disabled>
				{#snippet icon()}<DownloadIcon aria-hidden="true" />{/snippet}
				{fr ? 'Télécharger' : 'Download'}
			</ActionButton>
		{/if}
		<Sheet.Root>
			<Sheet.Trigger {...windowLayout.trigger}>
				{#snippet child({ props })}<ActionButton {...props} size="compact">
						{#snippet icon()}<QuoteIcon aria-hidden="true" />{/snippet}
						{citeLabel}
					</ActionButton>{/snippet}
			</Sheet.Trigger>
			<Sheet.Content
				side={windowLayout.side}
				showCloseButton={true}
				{closeLabel}
				style="--sheet-center-width: 48rem"
				class={windowLayout.centered
					? undefined
					: 'max-h-[90dvh] overflow-y-auto overscroll-contain'}
				onOpenAutoFocus={(event) => windowLayout.focusTitle(event, citeTitle)}
			>
				<Sheet.Header>
					<Sheet.Title
						bind:ref={citeTitle}
						tabindex={windowLayout.centered ? -1 : undefined}
						class={windowLayout.titleClass}
					>
						{citeSheetTitle}
					</Sheet.Title>
				</Sheet.Header>
				<Sheet.Body class="pb-4">
					<div
						class="group/cite grid min-w-0 gap-6 wrap-break-word"
						data-slot="cite-sheet-body"
						data-cite-window={windowLayout.centered ? '' : undefined}
					>
						<div class="grid min-w-0 gap-4" data-slot="cite-page">{@render citation()}</div>
						{#if figures}
							<section
								class="grid min-w-0 gap-4"
								aria-labelledby={figuresId}
								data-slot="cite-figures"
							>
								<Separator decorative />
								<h3 id={figuresId} class="m-0 text-body font-semibold">
									{fr ? 'Citer un seul chiffre' : 'Cite one figure'}
								</h3>
								{@render figures()}
							</section>
						{/if}
					</div>
				</Sheet.Body>
			</Sheet.Content>
		</Sheet.Root>
		{#if printAction}{#if printDisabled && printNote}<!-- svelte-ignore a11y_no_static_element_interactions --><!-- svelte-ignore a11y_click_events_have_key_events --><span
					class="inline-flex max-w-full"
					title={printNote}
					onpointerdown={(event) => printTapTracker.notePointerDown(event)}
					onpointerup={(event) => printTapTracker.notePointerUp(event)}
					onpointercancel={(event) => printTapTracker.notePointerCancel(event)}
					onmousedown={() => printTapTracker.noteMouseDown()}
					onmouseup={() => printTapTracker.noteMouseUp()}
					onclick={handleDisabledPrintTap}
					><ActionButton
						size="compact"
						class="pointer-events-none flex-1"
						onclick={printAction}
						disabled={printDisabled}
						title={printNote}
						aria-describedby={printNoteId}
					>
						{#snippet icon()}<PrinterIcon aria-hidden="true" />{/snippet}
						{fr ? 'Imprimer' : 'Print'}
					</ActionButton></span
				>{:else}<ActionButton
					size="compact"
					onclick={printAction}
					disabled={printDisabled}
					title={printNote}
					aria-describedby={printNote ? printNoteId : undefined}
				>
					{#snippet icon()}<PrinterIcon aria-hidden="true" />{/snippet}
					{fr ? 'Imprimer' : 'Print'}
				</ActionButton>{/if}{/if}
	</ActionBar>
	{#if printAction && printNote}<span id={printNoteId} class="sr-only">{printNote}</span>{/if}
	<ChartDatumPopover
		controller={printPopover}
		onOutsideDismiss={(key, event) => printTapTracker.noteOutsideDismiss(key, event)}
	/>
{/key}

<style>
	/* Keep action labels on whole words (wrapping only at spaces under 200% text zoom).
	   base.css sets `word-break: break-word` on `body`, so reset both `overflow-wrap` and
	   `word-break`, and ensure each flex item claims its intrinsic word width up to 100%
	   so narrow viewports never crush labels mid-word. */
	:global(
		[data-slot='action-bar'].record-action-bar [data-slot='action-button'] .action-button-label
	) {
		overflow-wrap: normal;
		word-break: normal;
	}
	:global([data-slot='action-bar'].action-bar.record-action-bar > :not(.sr-only)) {
		min-inline-size: min-content;
		max-inline-size: 100%;
	}
</style>
