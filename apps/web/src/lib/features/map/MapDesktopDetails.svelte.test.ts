import { cleanup, render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import MapDesktopDetails from './MapDesktopDetails.svelte';

const emptyContent = createRawSnippet(() => ({
	render: () => '<div data-testid="details-content">Content</div>',
}));

afterEach(() => cleanup());

describe('MapDesktopDetails brand dot', () => {
	it.each([
		['Live map', 'Montréal'],
		['Record map', 'Montréal'],
		['Carte en direct', 'Montréal'],
		['Carte du bilan', 'Montréal'],
	] as const)('renders the brand dot on %s without duplicating punctuation', (title, city) => {
		const view = render(MapDesktopDetails, {
			props: {
				showHead: true,
				title,
				city,
				recordNotice: null,
				content: emptyContent,
			},
		});
		const mapTitle = view.container.querySelector('[data-slot="map-title"]')!;
		const dot = mapTitle.querySelector('[data-slot="map-title-dot"]')!;
		expect(mapTitle).toHaveAttribute('aria-hidden', 'true');
		expect(mapTitle.textContent?.trim()).toBe(`${title}.`);
		expect(dot).not.toBeNull();
		expect(dot).toHaveAttribute('aria-hidden', 'true');
		expect(dot).toHaveTextContent('.');
		expect(dot.closest('.map-title-tail')).not.toBeNull();
	});

	it('avoids a double dot if a title already ends with a period', () => {
		const view = render(MapDesktopDetails, {
			props: {
				showHead: true,
				title: 'Record map.',
				city: 'Montréal',
				recordNotice: null,
				content: emptyContent,
			},
		});
		const mapTitle = view.container.querySelector('[data-slot="map-title"]')!;
		expect(mapTitle.textContent?.trim()).toBe('Record map.');
		expect(mapTitle.querySelectorAll('[data-slot="map-title-dot"]')).toHaveLength(1);
	});
});
