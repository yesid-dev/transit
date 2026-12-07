import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import MapControlsSheetHarness from './__fixtures__/MapControlsSheetHarness.svelte';
import { defined } from '../../../tests/defined.ts';

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

it.each([
	['en', 'Controls', 'Close controls', 'Resize controls sheet'],
	['fr', 'Options', 'Fermer les options', 'Redimensionner le panneau des options'],
] as const)(
	'opens the unified %s SurfaceRail mobile controls sheet on map without a floating pill and returns focus on close',
	async (locale, dialogName, closeName, handleLabel) => {
		const view = render(MapControlsSheetHarness, { props: { locale, visible: true } });
		const carrier = view.container.querySelector<HTMLElement>('[data-slot="surface-rail-mobile"]');
		expect(carrier).not.toBeNull();
		expect(carrier).toHaveAttribute('data-pill', 'false');
		expect(carrier!.querySelector('.surface-rail-pill')).toBeNull();

		const trigger = screen.getByTestId('map-controls-trigger');
		expect(trigger).toHaveAttribute('aria-expanded', 'false');

		await fireEvent.click(trigger);

		const dialog = await waitFor(() => {
			const el = screen.getByRole('dialog', { name: dialogName });
			expect(el).toHaveAttribute('aria-modal', 'true');
			return el;
		});
		expect(trigger).toHaveAttribute('aria-expanded', 'true');
		expect(dialog.querySelector('.map-rail')).not.toHaveAttribute('inert');
		expect(dialog.querySelector('.map-rail')).not.toHaveAttribute('aria-hidden');

		const handle = dialog.querySelector<HTMLElement>('[data-slot="surface-rail-handle"]');
		expect(handle).not.toBeNull();
		expect(handle).toHaveAttribute('aria-label', handleLabel);

		const closeButtons = within(dialog).getAllByRole('button', { name: closeName });
		expect(closeButtons).toHaveLength(1);

		await fireEvent.click(defined(closeButtons[0], 'the close button'));
		await waitFor(() => {
			expect(carrier).toHaveAttribute('data-open', 'false');
			expect(trigger).toHaveAttribute('aria-expanded', 'false');
		});
		await waitFor(() => {
			expect(document.activeElement).toBe(trigger);
		});
	},
);
