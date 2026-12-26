import { cleanup, fireEvent, render, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapCredit } from '#lib/features/map/mapCredit.ts';
import MapCredit from './MapCredit.svelte';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe('MapCredit', () => {
	it.each([
		{
			locale: 'en' as const,
			toggleName: 'Toggle attribution',
			mapLabel: 'Map',
			transitLabel: 'Transit data',
			notice:
				'Some of the data used in this product or service is provided by permission of TransLink.',
		},
		{
			locale: 'fr' as const,
			toggleName: 'Afficher ou masquer les attributions',
			mapLabel: 'Carte',
			transitLabel: 'Données de transport',
			notice: 'Source\u00a0: Société de transport de Montréal (STM), CC BY 4.0.',
		},
	])(
		'starts closed in $locale, exposes ARIA wiring, and shows both credit groups when opened',
		async ({ locale, toggleName, mapLabel, transitLabel, notice }) => {
			const view = render(MapCredit, {
				props: { locale, networkCredit: notice },
			});

			const root = view.container.querySelector('[data-slot="map-credit"]')!;
			const button = view.getByRole('button', { name: toggleName });
			const panelId = button.getAttribute('aria-controls');

			expect(root).toHaveAttribute('data-state', 'closed');
			expect(button).toHaveAttribute('aria-expanded', 'false');
			expect(panelId).toBeTruthy();

			const panel = view.container.querySelector<HTMLElement>(`#${CSS.escape(panelId!)}`)!;
			expect(panel).toHaveAttribute('aria-hidden', 'true');
			expect(panel).toHaveAttribute('inert');

			await fireEvent.click(button);

			expect(root).toHaveAttribute('data-state', 'open');
			expect(button).toHaveAttribute('aria-expanded', 'true');
			expect(panel).toHaveAttribute('aria-hidden', 'false');
			expect(panel).not.toHaveAttribute('inert');

			expect(within(panel).getByText(transitLabel)).toBeInTheDocument();
			expect(within(panel).getByText(mapLabel)).toBeInTheDocument();
			expect(panel.querySelector('.map-credit-text')?.textContent).toBe(notice);
			const labels = [...panel.querySelectorAll('.map-credit-label')].map((el) => el.textContent);
			expect(labels).toEqual([transitLabel, mapLabel]);

			const osmLink = within(panel).getByRole('link', { name: mapCredit.data.label });
			const protomapsLink = within(panel).getByRole('link', { name: mapCredit.tiles.label });
			expect(osmLink).toHaveAttribute('href', mapCredit.data.href);
			expect(protomapsLink).toHaveAttribute('href', mapCredit.tiles.href);

			// Second click on the same button closes the panel.
			await fireEvent.click(button);
			expect(root).toHaveAttribute('data-state', 'closed');
			expect(button).toHaveAttribute('aria-expanded', 'false');
			expect(panel).toHaveAttribute('aria-hidden', 'true');
			expect(panel).toHaveAttribute('inert');
		},
	);

	it('opens and closes with keyboard activation (Enter and Space) on the native toggle button', async () => {
		const view = render(MapCredit, {
			props: { locale: 'en', networkCredit: 'Source: STM, CC BY 4.0.' },
		});
		const button = view.getByRole('button', { name: 'Toggle attribution' });
		expect(button.tagName).toBe('BUTTON');
		expect(button).toHaveAttribute('type', 'button');

		button.focus();
		// Native <button type="button"> activates via click when Enter or Space is pressed.
		await fireEvent.keyDown(button, { key: 'Enter' });
		await fireEvent.click(button);
		expect(button).toHaveAttribute('aria-expanded', 'true');

		await fireEvent.keyDown(button, { key: ' ' });
		await fireEvent.click(button);
		expect(button).toHaveAttribute('aria-expanded', 'false');
		expect(document.activeElement).toBe(button);
	});

	it('closes on Escape, restores focus to the toggle button, and stops propagation', async () => {
		const outerEscape = vi.fn();
		window.addEventListener('keydown', outerEscape);
		try {
			const view = render(MapCredit, {
				props: { locale: 'en', networkCredit: 'Source: STM, CC BY 4.0.' },
			});
			const button = view.getByRole('button', { name: 'Toggle attribution' });
			await fireEvent.click(button);

			const panel = view.container.querySelector<HTMLElement>('[data-slot="map-credit-panel"]')!;
			const link = within(panel).getByRole('link', { name: mapCredit.data.label });
			link.focus();
			expect(document.activeElement).toBe(link);

			await fireEvent.keyDown(link, { key: 'Escape' });
			expect(button).toHaveAttribute('aria-expanded', 'false');
			expect(document.activeElement).toBe(button);
			expect(outerEscape).not.toHaveBeenCalled();
		} finally {
			window.removeEventListener('keydown', outerEscape);
		}
	});

	it('closes on an outside pointerdown without stealing focus, while inside clicks stay open', async () => {
		const outside = document.createElement('button');
		outside.textContent = 'Outside';
		document.body.append(outside);
		try {
			const view = render(MapCredit, {
				props: { locale: 'en', networkCredit: 'Source: STM, CC BY 4.0.' },
			});
			const button = view.getByRole('button', { name: 'Toggle attribution' });
			const panel = view.container.querySelector<HTMLElement>('[data-slot="map-credit-panel"]')!;

			await fireEvent.click(button);
			expect(button).toHaveAttribute('aria-expanded', 'true');

			// Clicking inside the panel text does not dismiss it.
			await fireEvent.pointerDown(within(panel).getByText('Source: STM, CC BY 4.0.'));
			expect(button).toHaveAttribute('aria-expanded', 'true');

			// Tapping outside dismisses it and lets the outside target keep focus.
			outside.focus();
			await fireEvent.pointerDown(outside);
			expect(button).toHaveAttribute('aria-expanded', 'false');
			expect(document.activeElement).toBe(outside);
		} finally {
			outside.remove();
		}
	});

	it('supports controlled closing (such as on map drag start) and omits Transit data when absent', async () => {
		const view = render(MapCredit, {
			props: { locale: 'en', networkCredit: null, open: true },
		});
		const button = view.getByRole('button', { name: 'Toggle attribution' });
		const panel = view.container.querySelector<HTMLElement>('[data-slot="map-credit-panel"]')!;

		expect(button).toHaveAttribute('aria-expanded', 'true');
		expect(within(panel).getByText('Map')).toBeInTheDocument();
		expect(within(panel).queryByText('Transit data')).toBeNull();

		await view.rerender({ locale: 'en', networkCredit: null, open: false });
		await tick();
		expect(button).toHaveAttribute('aria-expanded', 'false');
		expect(panel).toHaveAttribute('inert');
	});

	it('adds keyboard scroll access only when the open panel overflows vertically', async () => {
		const view = render(MapCredit, {
			props: { locale: 'en', networkCredit: 'Long credit notice.' },
		});
		const button = view.getByRole('button', { name: 'Toggle attribution' });
		const panel = view.container.querySelector<HTMLElement>('[data-slot="map-credit-panel"]')!;

		// Non-overflowing panel has no extra tab stop.
		await fireEvent.click(button);
		expect(panel.getAttribute('tabindex')).toBeNull();
		expect(panel.hasAttribute('data-overflowing')).toBe(false);

		// Simulate vertical overflow (such as on a sideways phone or at 200% text).
		Object.defineProperty(panel, 'scrollHeight', { configurable: true, value: 320 });
		Object.defineProperty(panel, 'clientHeight', { configurable: true, value: 140 });
		window.dispatchEvent(new Event('resize'));
		await tick();

		expect(panel.getAttribute('tabindex')).toBe('0');
		expect(panel).toHaveAttribute('data-overflowing', 'true');
	});
});
