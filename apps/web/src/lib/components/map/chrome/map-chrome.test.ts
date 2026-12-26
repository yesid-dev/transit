import { fireEvent, render, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SheetDetent } from '@yesid/ui/sheet';
import MapMobileDock from './MapMobileDock.svelte';

const detents: readonly SheetDetent[] = [
	{ id: 'peek', size: '140px', label: 'Peek height' },
	{ id: 'half', size: '50%', label: 'Half height' },
	{ id: 'full', size: '90%', label: 'Full height' },
];

const primaryPanel = createRawSnippet(() => ({
	render: () => '<div>Primary list content</div>',
}));

const secondaryPanel = createRawSnippet(() => ({
	render: () => '<div>Secondary controls content</div>',
}));

afterEach(() => {
	vi.restoreAllMocks();
});

describe('MapMobileDock', () => {
	it('renders the two-button peek bar and opens the draggable sheet with tabs', async () => {
		const onPeekHeight = vi.fn();
		const onPanelChange = vi.fn();
		const view = render(MapMobileDock, {
			props: {
				detents,
				detent: 'half',
				sheetTitle: 'Map drawer',
				listTabLabel: 'List',
				secondaryTabLabel: 'Layers',
				controlsButtonLabel: 'Controls',
				controlsAriaLabel: 'Open map controls',
				panelAriaLabel: 'Map panels',
				closeLabel: 'Close drawer',
				handleLabel: 'Adjust drawer height',
				peekLabelFull: '12 items in view',
				peekLabelCompact: '12 items',
				primaryPanel,
				secondaryPanel,
				onPeekHeight,
				onPanelChange,
			},
		});

		const primaryBtn = view.getByRole('button', { name: '12 items in view' });
		const controlsBtn = view.getByRole('button', { name: 'Open map controls' });
		expect(primaryBtn.getAttribute('aria-haspopup')).toBe('dialog');
		expect(primaryBtn.getAttribute('aria-expanded')).toBe('false');
		expect(controlsBtn.getAttribute('aria-haspopup')).toBe('dialog');
		expect(controlsBtn.getAttribute('aria-expanded')).toBe('false');
		expect(view.container.querySelector('.peek-label-compact')?.textContent).toBe('12 items');
		expect(view.container.querySelector('.peek-label-full')?.textContent).toBe('12 items in view');
		expect(view.container.querySelector('.peek-controls-label')?.textContent).toBe('Controls');

		await fireEvent.click(controlsBtn);
		expect(onPanelChange).toHaveBeenCalledWith('secondary');

		await vi.waitFor(() => {
			expect(document.querySelector('[data-slot="map-mobile-sheet"]')).toBeInTheDocument();
		});
		const sheet = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]')!;
		expect(within(sheet).getByRole('slider', { name: 'Adjust drawer height' })).toBeInTheDocument();
		expect(within(sheet).getByRole('button', { name: 'Close drawer' })).toBeInTheDocument();
		expect(within(sheet).getByRole('tablist', { name: 'Map panels' })).toBeInTheDocument();
		expect(within(sheet).getByRole('tab', { name: 'List' })).toBeInTheDocument();
		expect(within(sheet).getByRole('tab', { name: 'Layers' })).toBeInTheDocument();
		expect(within(sheet).getByText('Secondary controls content')).toBeInTheDocument();
	});

	it('invokes controlled open callbacks when supplied', async () => {
		const onOpenPrimary = vi.fn();
		const onOpenControls = vi.fn();
		const view = render(MapMobileDock, {
			props: {
				detents,
				sheetVisible: false,
				sheetTitle: 'Map drawer',
				listTabLabel: 'List',
				secondaryTabLabel: 'Controls',
				controlsButtonLabel: 'Controls',
				controlsAriaLabel: 'Open controls',
				panelAriaLabel: 'Panels',
				closeLabel: 'Close',
				handleLabel: 'Height',
				peekLabelFull: 'All items',
				peekLabelCompact: 'All',
				primaryPanel,
				secondaryPanel,
				onOpenPrimary,
				onOpenControls,
			},
		});

		await fireEvent.click(view.getByRole('button', { name: 'All items' }));
		await fireEvent.click(view.getByRole('button', { name: 'Open controls' }));
		expect(onOpenPrimary).toHaveBeenCalledTimes(1);
		expect(onOpenControls).toHaveBeenCalledTimes(1);
	});

	it('renders the full source credit beneath the peek bar without requiring a click', () => {
		const notice =
			'Some of the data used in this product or service is provided by permission of TransLink. ' +
			'Route and arrival data used in this product or service is provided by permission of TransLink.';
		const view = render(MapMobileDock, {
			props: {
				detents,
				sheetVisible: false,
				sheetTitle: 'Map drawer',
				listTabLabel: 'List',
				secondaryTabLabel: 'Legend',
				controlsButtonLabel: 'Controls',
				controlsAriaLabel: 'Open controls',
				panelAriaLabel: 'Panels',
				closeLabel: 'Close',
				handleLabel: 'Height',
				peekLabelFull: 'All items',
				peekLabelCompact: 'All',
				sourceCredit: notice,
				sourceCreditLabel: 'Data source',
				primaryPanel,
				secondaryPanel,
			},
		});

		const dock = view.container.querySelector('[data-slot="map-mobile-dock"]');
		const credit = view.container.querySelector('[data-slot="map-mobile-credit"]');
		const body = view.container.querySelector('[data-slot="map-mobile-credit-body"]');
		expect(dock?.hasAttribute('data-has-credit')).toBe(true);
		expect(credit).toBeInTheDocument();
		expect(credit?.textContent?.trim()).toBe(notice);
		// Non-overflowing credit does not add an extra tab stop or landmark.
		expect(body?.getAttribute('tabindex')).toBeNull();
		expect(body?.getAttribute('role')).toBeNull();
	});
});
