<script lang="ts">
	import type { ClassValue } from 'svelte/elements';
	import ProductMark from './ProductMark.svelte';

	// The header's brand is the product name alone. The kit's ProductBrand always renders the house
	// mark and a divider beside a name in plain text, so neither the header nor the footer
	// (BrandCluster) uses it: one drops the house mark, both need the orange dot.
	interface HeaderBrandProps {
		/** The name as drawn, with the dot that takes the brand orange. */
		mark: string;
		/** The name as read aloud and as text, where the drawn dot stands for a space. */
		label: string;
		href: string;
		class?: ClassValue;
	}
	let { mark, label, href, class: className }: HeaderBrandProps = $props();
</script>

<!-- The kit's SiteHeader finds the brand by its slot: it fits the page links beside it and gives it
     the first row at large text. -->
<span class={['inline-flex items-center leading-[1.2]', className]} data-slot="product-brand">
	<a
		{href}
		aria-label={label}
		class="inline-flex min-h-(--size-tap-min) min-w-(--size-tap-min) items-center rounded-sm font-heading font-bold tracking-[-0.01em] text-foreground transition-colors hover:text-primary motion-reduce:transition-none"
		data-slot="product-brand-name"><ProductMark {mark} spaced /></a
	>
</span>
