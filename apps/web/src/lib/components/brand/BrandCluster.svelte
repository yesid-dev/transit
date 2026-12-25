<script lang="ts">
	import { Wordmark } from '@yesid/ui/brand';
	import { YESID_HOUSE_LINK } from '#lib/content/nav.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';
	import ProductMark from './ProductMark.svelte';

	let { productHref }: { productHref: string } = $props();
</script>

<!-- The kit's ProductBrand takes the product's name as plain text, so it cannot colour the dot:
     the footer sets the kit's house mark, a divider and the product's own mark side by side. -->
<span class="footer-brand" data-testid="footer-brand">
	<span class="footer-brand-row" data-slot="product-brand">
		<Wordmark
			href={YESID_HOUSE_LINK.href}
			external
			animate={false}
			style="font-size: 1.125rem; line-height: 1.75rem"
		/>
		<span class="footer-brand-divider" aria-hidden="true"></span>
		<a
			href={productHref}
			aria-label={PRODUCT_NAME}
			class="footer-brand-name inline-flex min-h-(--size-tap-min) min-w-(--size-tap-min) items-center rounded-sm font-heading font-bold tracking-[-0.01em] text-foreground transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring motion-reduce:transition-none"
			data-slot="product-brand-name"><ProductMark /></a
		>
	</span>
</span>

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
		gap: var(--nav-split-space, 0.5rem);
		line-height: 1.2;
	}
	.footer-brand-divider {
		flex-shrink: 0;
		inline-size: 2px;
		block-size: 18px;
		background: var(--border-brand);
	}
	/* The product name is one word about 7.45 times its font size wide, so its size stops growing
	   where the word would leave the column: at 200% text on a phone. */
	.footer-brand-name {
		font-size: min(1.5rem, 100cqi / 7.5);
		line-height: 2rem;
	}
	/* The house mark, the divider and the product name need 14.94em side by side. Below that, as in
	   a tablet's footer or at 200% text, they stack in reading order; the decorative divider has
	   nothing left to split and steps out. */
	@container footer-brand (inline-size < 15em) {
		.footer-brand-row {
			flex-direction: column;
			align-items: flex-start;
			gap: 0;
		}
		.footer-brand-divider {
			display: none;
		}
	}
</style>
