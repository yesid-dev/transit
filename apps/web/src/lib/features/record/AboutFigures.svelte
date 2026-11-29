<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import { DashboardGrid } from '@yesid/ui/layout';
	import { Skeleton } from '@yesid/ui/skeleton';
	import { aboutRailContext, type AboutRailContext } from '#lib/components/shell/aboutRail.ts';
	import RecordCard from './RecordCard.svelte';

	type FigureLink = { href: string; label: string };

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
		fields: readonly {
			key: string;
			label: string;
			text: string | null;
			/** Number of lines to show before streaming evidence arrives. */
			waitingLines?: number;
			link?: FigureLink;
			links?: readonly FigureLink[];
		}[];
		compact?: boolean;
		compactPrint?: boolean;
		edge?: 'brand' | 'neutral';
		interactive?: boolean;
	} = $props();

	const aboutRail = getContext<AboutRailContext | undefined>(aboutRailContext);
	const visibleFields = $derived(
		fields.filter(
			({ text, link, links, waitingLines }) => text || link || links?.length || waitingLines,
		),
	);
	const railSignature = $derived(
		visibleFields
			.map(({ key, text, waitingLines }) => `${key}:${waitingLines ?? 0}:${text ?? ''}`)
			.join('|'),
	);
	const hasLinks = $derived(interactive || fields.some(({ link, links }) => link || links?.length));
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

{#snippet reference(link: FigureLink)}
	<a class="inline-flex min-h-11 items-center text-primary underline" href={link.href}
		>{link.label}</a
	>
{/snippet}

{#snippet aboutCard(minTile: string, cardClass: string | undefined, railCompact: boolean)}
	<RecordCard {title} class={cardClass} {compactPrint} {edge} interactive={hasLinks}>
		<!-- At most three columns in flow; one clean stack inside the sticky right rail. -->
		<DashboardGrid
			gutter={false}
			{minTile}
			style={railCompact
				? 'row-gap: calc(var(--space-card-gap) / 2)'
				: compact
					? 'row-gap: calc(var(--space-card-gap) / 3)'
					: undefined}
		>
			{#each visibleFields as field (field.key)}
				{@const placeholders = field.waitingLines ?? 0}
				<dl class="min-w-0">
					<dt class="font-semibold text-muted-foreground">{field.label}</dt>
					<dd aria-busy={placeholders ? true : undefined}>
						{#if placeholders}
							{#each { length: placeholders } as _, index (index)}
								<div class="flex min-h-[1lh] items-center" aria-hidden="true">
									<Skeleton class={['h-4', index === placeholders - 1 ? 'w-2/3' : 'w-full']} />
								</div>
							{/each}
						{:else}
							{field.text}
						{/if}
						{#if field.links?.length}
							<div class="flex flex-wrap gap-x-4">
								{#each field.links as link (link.href)}
									{@render reference(link)}
								{/each}
							</div>
						{:else if field.link}
							{@render reference(field.link)}
						{/if}
					</dd>
				</dl>
			{/each}
		</DashboardGrid>
	</RecordCard>
{/snippet}

{#snippet railCard()}
	{#key railSignature}
		{@render aboutCard('100%', 'sm:px-4', true)}
	{/key}
{/snippet}

<div class="contents" data-about-rail-source={docked ? '' : undefined}>
	{#if !docked || (aboutRail?.renderInline?.() ?? true)}
		{@render aboutCard('max(17rem, 30%)', className, false)}
	{/if}
</div>
