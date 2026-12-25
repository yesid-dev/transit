<script lang="ts">
	import { ProductBrand } from '@yesid/ui/brand';
	import { YESID_HOUSE_LINK } from '#lib/content/nav.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	let { productHref }: { productHref: string } = $props();
</script>

<span class="footer-brand" data-testid="footer-brand">
	<span class="footer-brand-layout">
		<ProductBrand
			product={PRODUCT_NAME}
			href={productHref}
			houseHref={YESID_HOUSE_LINK.href}
			houseExternal
			houseStyle="font-size: 1.125rem; line-height: 1.75rem"
			productStyle="font-size: min(1.5rem, 100cqi / 7.5); line-height: 2rem; white-space: nowrap"
			dividerStyle="block-size: 18px; display: var(--footer-brand-divider, block)"
			style="display: flex; flex-direction: var(--footer-brand-direction, row); align-items: var(--footer-brand-align, center); gap: var(--footer-brand-gap, var(--nav-split-space, 0.5rem))"
		/>
	</span>
</span>

<style>
	/* The footer gives the brand its own column: measure that column, not the viewport. The product
	   name is one word about 7.45 times its font size wide, so its size stops growing where the word
	   would leave the column: at 200% text on a phone. */
	.footer-brand {
		display: block;
		container: footer-brand / inline-size;
		inline-size: 100%;
		max-inline-size: 100%;
		min-inline-size: 0;
	}
	.footer-brand-layout {
		display: block;
	}
	/* The house mark, the divider and the product name need 14.94em side by side. Below that, as in
	   a tablet's footer or at 200% text, they stack in reading order; the decorative divider has
	   nothing left to split and steps out. */
	@container footer-brand (inline-size < 15em) {
		.footer-brand-layout {
			--footer-brand-direction: column;
			--footer-brand-align: flex-start;
			--footer-brand-gap: 0;
			--footer-brand-divider: none;
		}
	}
</style>
