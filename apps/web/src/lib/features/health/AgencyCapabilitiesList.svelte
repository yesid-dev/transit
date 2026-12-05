<script lang="ts">
	import type { Locale } from '#lib/i18n/index.ts';
	import {
		CAPABILITY_STATE_LABELS,
		agencyCapabilities,
		type CapabilityProvider,
		type CapabilityState,
	} from '#lib/site/providerCapabilities.ts';

	/*
	 * The same five questions for every city, from its catalog entry: what the agency's open feeds
	 * publish. Closed by default, so the screens keep their height; every state is a word, never
	 * a colour alone.
	 */
	let {
		provider,
		locale,
		title,
	}: {
		provider: CapabilityProvider;
		locale: Locale;
		title: string;
	} = $props();

	const GLYPHS: Record<CapabilityState, string> = {
		published: '●',
		partial: '◐',
		not_published: '□',
		not_stated: '○',
	};
	const items = $derived(agencyCapabilities(provider, locale));
	const published = $derived(items.filter(({ state }) => state === 'published').length);
	const tally = $derived(
		locale === 'fr'
			? `${published} sur ${items.length} publié${published > 1 ? 's' : ''}`
			: `${published} of ${items.length} published`,
	);
</script>

<details class="mt-3 min-w-0" data-slot="agency-capabilities">
	<summary class="min-h-11 cursor-pointer py-2 font-semibold">
		<span>{title}</span>
		<span class="font-normal text-muted-foreground">· {tally}</span>
	</summary>
	<ul class="grid gap-2 pt-1" data-slot="agency-capabilities-list">
		{#each items as item (item.key)}
			<li class="grid min-w-0" data-capability={item.key} data-state={item.state}>
				<span class="flex min-w-0 flex-wrap items-baseline gap-x-2">
					<span class="font-mono text-muted-foreground" aria-hidden="true"
						>{GLYPHS[item.state]}</span
					>
					<span>{item.label}{locale === 'fr' ? '\u00a0:' : ':'}</span>
					<span class="font-semibold">{CAPABILITY_STATE_LABELS[item.state][locale]}</span>
				</span>
				{#if item.detail}<span class="ps-5 text-small text-muted-foreground">{item.detail}</span
					>{/if}
			</li>
		{/each}
	</ul>
</details>
