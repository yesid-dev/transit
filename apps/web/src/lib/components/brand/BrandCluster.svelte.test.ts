import { render } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';
import BrandCluster from './BrandCluster.svelte';

it.each([
	['en', 'Made by yesid.dev'],
	['fr', 'Fait par yesid.dev'],
] as const)(
	'shows the product name alone, then one credit to yesid.dev, in %s',
	(locale, words) => {
		const productHref = locale === 'fr' ? '/fr?provider=stm' : '/?provider=stm';
		const view = render(BrandCluster, { props: { productHref, locale } });

		const product = view.getByRole('link', { name: PRODUCT_NAME });
		expect(product).toHaveAttribute('href', productHref);
		expect(product.textContent).toBe(PRODUCT_NAME);
		expect(product.querySelector('[data-slot="product-mark"]')).toHaveAttribute(
			'aria-hidden',
			'true',
		);
		expect(product.querySelector('[data-slot="product-mark-dot"]')).toHaveClass('text-primary');

		const credit = view.container.querySelector('[data-slot="made-by"]')!;
		expect(credit.textContent!.trim()).toBe(words);
		expect(product.compareDocumentPosition(credit)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(view.container.querySelector('[data-slot="wordmark"]')).toBeNull();
		expect(view.container.querySelectorAll('a[href*="yesid.dev"]')).toHaveLength(1);
	},
);
