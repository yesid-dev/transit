<script lang="ts">
	import { MadeBy } from '@yesid/ui/brand';
	import { DEFAULT_LOCALE, type Locale } from '#lib/i18n/index.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';
	import ProductMark from './ProductMark.svelte';

	let { productHref, locale = DEFAULT_LOCALE }: { productHref: string; locale?: Locale } = $props();
</script>

<!-- The product's name stands alone, and the house credit follows it: the footer's one link to
     yesid.dev. -->
<div class="footer-brand" data-testid="footer-brand">
	<span class="footer-brand-row" data-slot="product-brand">
		<a
			href={productHref}
			aria-label={PRODUCT_NAME}
			class="footer-brand-name inline-flex min-h-(--size-tap-min) min-w-(--size-tap-min) items-center rounded-sm font-heading font-bold tracking-[-0.01em] text-foreground transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
			data-slot="product-brand-name"><ProductMark /></a
		>
	</span>
	<MadeBy {locale} />
</div>

<style>
	/* The footer gives the brand its own column: measure that column, not the viewport. */
	.footer-brand {
		display: block;
		container: footer-brand / inline-size;
		inline-size: 100%;
		max-inline-size: 100%;
		min-inline-size: 0;
	}
	.footer-brand-row {
		display: flex;
		align-items: center;
		line-height: 1.2;
	}
	/* The product name is one word about 7.45 times its font size wide, so its size stops growing
	   where the word would leave the column: at 200% text on a phone. */
	.footer-brand-name {
		font-size: min(1.5rem, 100cqi / 7.5);
		line-height: 2rem;
	}
</style>
