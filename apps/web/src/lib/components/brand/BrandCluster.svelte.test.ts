import { render } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import BrandCluster from './BrandCluster.svelte';

it('draws both marks with the same orange dot and reads the product as one word', () => {
	const view = render(BrandCluster, { props: { productHref: '/fr?provider=stm' } });
	const product = view.getByRole('link', { name: 'transitstats.ca' });
	expect(product).toHaveAttribute('href', '/fr?provider=stm');
	expect(product.textContent).toBe('transitstats.ca');
	expect(product.querySelector('[data-slot="product-mark"]')).toHaveAttribute(
		'aria-hidden',
		'true',
	);
	const dot = product.querySelector('[data-slot="product-mark-dot"]')!;
	const house = view.container.querySelector('[data-slot="wordmark"]')!;
	expect(dot.textContent).toBe('.');
	for (const orange of [dot, house.querySelector('[data-slot="wordmark-dot"]')!])
		expect(orange).toHaveClass('text-primary');
});
