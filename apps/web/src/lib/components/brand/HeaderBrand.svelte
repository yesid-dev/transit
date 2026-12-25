<script lang="ts">
	import type { ClassValue } from 'svelte/elements';

	// The header's brand is the product name alone. The kit's ProductBrand always renders the house
	// mark and a divider beside the name, so only the footer uses it (BrandCluster).
	interface HeaderBrandProps {
		product: string;
		href: string;
		class?: ClassValue;
	}
	let { product, href, class: className }: HeaderBrandProps = $props();
</script>

<!-- The kit's SiteHeader finds the brand by its slot: it fits the page links beside it and gives it
     the first row at large text. -->
<span class={['inline-flex items-center leading-[1.2]', className]} data-slot="product-brand">
	<a
		{href}
		class="inline-flex min-h-(--size-tap-min) min-w-(--size-tap-min) items-center rounded-sm font-heading font-bold tracking-[-0.01em] text-foreground transition-colors hover:text-primary motion-reduce:transition-none"
		data-slot="product-brand-name">{product}</a
	>
</span>
