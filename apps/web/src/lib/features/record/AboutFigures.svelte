<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import {
		AboutFigures as UiAboutFigures,
		type AboutFiguresField,
		type AboutFiguresProps,
	} from '@yesid/ui/reporting';
	import { aboutRailContext, type AboutRailContext } from '#lib/components/shell/shellContext.ts';

	let {
		title,
		class: className,
		fields,
		compact = false,
		compactPrint = false,
		edge,
		interactive = false,
	}: {
		title: string;
		class?: string;
		fields: readonly AboutFiguresField[];
		compact?: boolean;
		compactPrint?: boolean;
		edge?: AboutFiguresProps['edge'];
		interactive?: boolean;
	} = $props();

	const aboutRail = getContext<AboutRailContext | undefined>(aboutRailContext);
	const visibleFields = $derived(
		fields.filter(
			({ text, link, links, waitingLines }) => text || link || links?.length || waitingLines,
		),
	);
	const isInteractive = $derived(
		interactive || visibleFields.some(({ link, links }) => Boolean(link || links?.length)),
	);
	const railSignature = $derived(
		visibleFields
			.map(({ key, text, waitingLines }) => `${key}:${waitingLines ?? 0}:${text ?? ''}`)
			.join('|'),
	);
	const docked = $derived(!compactPrint && (aboutRail?.active() ?? false));

	// Register synchronously so SSR and initial hydration draw the right rail on byte 1 (CLS = 0),
	// then hand off to $effect for reactive branch swaps and cleanup on the client.
	let initialRelease =
		aboutRail && untrack(() => !compactPrint && aboutRail.active())
			? untrack(() => aboutRail.register(railCard))
			: undefined;
	$effect(() => {
		if (!docked || !aboutRail) {
			untrack(() => {
				initialRelease?.();
				initialRelease = undefined;
			});
			return;
		}
		const release = untrack(() => {
			const next = aboutRail.register(railCard);
			initialRelease?.();
			initialRelease = undefined;
			return next;
		});
		return () => untrack(release);
	});
</script>

{#snippet railCard()}
	{#key railSignature}
		<UiAboutFigures
			{title}
			{fields}
			layout="rail"
			{compactPrint}
			{edge}
			interactive={isInteractive}
		/>
	{/key}
{/snippet}

<div class="contents" data-about-rail-source={docked ? '' : undefined}>
	{#if !docked || (aboutRail?.renderInline?.() ?? true)}
		<UiAboutFigures
			{title}
			{fields}
			layout="grid"
			{compact}
			{compactPrint}
			{edge}
			interactive={isInteractive}
			class={className}
		/>
	{/if}
</div>
