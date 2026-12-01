import { fireEvent, render, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SheetDetent } from '@yesid/ui/sheet';
import MapCameraControls from './MapCameraControls.svelte';
import MapFilterGroup from './MapFilterGroup.svelte';
import MapHoverCard from './MapHoverCard.svelte';
import MapMobileDock from './MapMobileDock.svelte';
import MapStageOverlay from './MapStageOverlay.svelte';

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

const filterBody = createRawSnippet(() => ({
	render: () => '<label><input type="checkbox" /> Active items</label>',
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
});

describe('MapCameraControls', () => {
	it('renders zoom and reset controls with caller labels and triggers handlers', async () => {
		const onZoomIn = vi.fn();
		const onZoomOut = vi.fn();
		const onResetView = vi.fn();
		const view = render(MapCameraControls, {
			props: {
				groupLabel: 'Map camera',
				zoomInLabel: 'Zoom in',
				zoomOutLabel: 'Zoom out',
				resetViewLabel: 'Reset view',
				showResetLabel: true,
				onZoomIn,
				onZoomOut,
				onResetView,
			},
		});

		const group = view.getByRole('group', { name: 'Map camera' });
		const zoomInBtn = within(group).getByRole('button', { name: 'Zoom in' });
		const zoomOutBtn = within(group).getByRole('button', { name: 'Zoom out' });
		expect(zoomInBtn.className).toContain('map-camera-icon-button');
		expect(zoomInBtn.className).not.toContain('min-h-11');
		expect(zoomOutBtn.className).toContain('map-camera-icon-button');
		await fireEvent.click(zoomInBtn);
		await fireEvent.click(zoomOutBtn);
		const resetBtn = within(group).getByRole('button', { name: 'Reset view' });
		expect(resetBtn.textContent).toContain('Reset view');
		expect(resetBtn.className).not.toContain('map-camera-icon-button');
		await fireEvent.click(resetBtn);

		expect(onZoomIn).toHaveBeenCalledTimes(1);
		expect(onZoomOut).toHaveBeenCalledTimes(1);
		expect(onResetView).toHaveBeenCalledTimes(1);
	});

	it('reveals and rotates the optional compass control when bearing is non-zero', async () => {
		const onResetNorth = vi.fn();
		const view = render(MapCameraControls, {
			props: {
				groupLabel: 'Map navigation',
				zoomInLabel: 'Zoom in',
				zoomOutLabel: 'Zoom out',
				resetViewLabel: 'Reset extent',
				showCompass: true,
				compassLabel: 'Reset bearing to north',
				compassStatus: 'Facing north',
				bearing: 0,
				pitch: 0,
				onResetNorth,
			},
		});

		const compassWrap = view.container.querySelector<HTMLElement>(
			'[data-slot="map-camera-compass"]',
		)!;
		expect(compassWrap.hidden).toBe(true);

		await view.rerender({
			groupLabel: 'Map navigation',
			zoomInLabel: 'Zoom in',
			zoomOutLabel: 'Zoom out',
			resetViewLabel: 'Reset extent',
			showCompass: true,
			compassLabel: 'Reset bearing to north',
			compassStatus: 'Facing north',
			bearing: 45,
			pitch: 0,
			onResetNorth,
		});

		expect(compassWrap.hidden).toBe(false);
		const compassBtn = view.getByRole('button', { name: 'Reset bearing to north' });
		const dial = compassBtn.querySelector<HTMLElement>('.map-camera-compass-dial')!;
		expect(dial.style.transform).toBe('rotate(-45deg)');
		await fireEvent.click(compassBtn);
		expect(onResetNorth).toHaveBeenCalledTimes(1);
		expect(view.getByRole('status').textContent?.trim()).toBe('Facing north');
	});
});

describe('MapStageOverlay', () => {
	it('renders error state as an alert with retry button and loading state as busy status', async () => {
		const onAction = vi.fn();
		const view = render(MapStageOverlay, {
			props: {
				state: 'error',
				title: 'Map unavailable',
				body: 'Tile server did not respond.',
				actionLabel: 'Retry',
				scrim: true,
				onAction,
			},
		});

		const overlay = view.container.querySelector<HTMLElement>('[data-slot="map-stage-overlay"]')!;
		expect(overlay.dataset.state).toBe('error');
		expect(overlay.dataset.scrim).toBe('true');
		const alert = view.getByRole('alert');
		expect(alert.textContent).toContain('Map unavailable');
		expect(alert.textContent).toContain('Tile server did not respond.');

		await fireEvent.click(view.getByRole('button', { name: 'Retry' }));
		expect(onAction).toHaveBeenCalledTimes(1);

		await view.rerender({
			state: 'loading',
			title: 'Loading features',
		});
		const status = view.getByRole('status');
		expect(status.getAttribute('aria-busy')).toBe('true');
		expect(status.textContent).toContain('Loading features');
	});
});

describe('MapFilterGroup', () => {
	it('renders collapsible filter group with unified ChevronToggle, separator, count, and reset', async () => {
		const onReset = vi.fn();
		const onOpenChange = vi.fn();
		const view = render(MapFilterGroup, {
			props: {
				label: 'Layer status',
				open: true,
				count: 2,
				help: 'Choose categories to show on the map.',
				separator: true,
				resetLabel: 'Clear',
				onReset,
				onOpenChange,
				children: filterBody,
			},
		});

		const fieldset = view.getByRole('group', { name: 'Layer status' });
		expect(fieldset.querySelector('[data-slot="separator"]')).toBeInTheDocument();
		const chevron = fieldset.querySelector<SVGElement>('[data-slot="chevron-toggle"]')!;
		expect(chevron).toBeInTheDocument();
		expect(chevron.dataset.state).toBe('open');
		expect(fieldset.querySelector('[data-slot="map-filter-count"]')?.textContent?.trim()).toBe('2');
		expect(within(fieldset).getByText('Choose categories to show on the map.')).toBeInTheDocument();

		await fireEvent.click(within(fieldset).getByRole('button', { name: 'Clear' }));
		expect(onReset).toHaveBeenCalledTimes(1);

		const trigger = fieldset.querySelector<HTMLButtonElement>('[data-slot="map-filter-trigger"]')!;
		await fireEvent.click(trigger);
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(chevron.dataset.state).toBe('closed');
	});
});

describe('MapHoverCard', () => {
	it('renders passive hover card with badge, separator, facts, and cursor transform', () => {
		const view = render(MapHoverCard, {
			props: {
				category: 'Sensor',
				title: 'North Station',
				headingLevel: 3,
				badge: 'A-12',
				subtitle: 'Elevation 42m',
				facts: [
					{
						label: 'Reading',
						value: '98.4%',
						mono: true,
						glyph: '●',
						glyphColor: 'var(--chart-severity-0)',
					},
					{ label: 'Updated', value: '2m ago', detail: 'live' },
				],
				position: { x: 120, y: 80 },
				actions: [{ label: 'Open details', href: '/sensors/a12' }],
			},
		});

		const card = view.container.querySelector<HTMLElement>('[data-slot="map-hover-card"]')!;
		expect(card.dataset.pinned).toBeUndefined();
		expect(card.dataset.placed).toBe('cursor');
		expect(card.style.transform).toContain('translate3d(120px, 80px, 0)');
		expect(view.getByRole('heading', { level: 3, name: 'North Station' })).toBeInTheDocument();
		expect(view.getByText('Sensor')).toBeInTheDocument();
		expect(view.getByText('A-12')).toBeInTheDocument();
		expect(view.getByText('98.4%')).toBeInTheDocument();
		// Passive hover hides interactive footer actions.
		expect(view.queryByRole('link', { name: 'Open details' })).toBeNull();
	});

	it('exposes dismiss and action controls when pinned', async () => {
		const onDismiss = vi.fn();
		const onInspect = vi.fn();
		const view = render(MapHoverCard, {
			props: {
				title: 'North Station',
				pinned: true,
				closeLabel: 'Close preview',
				onDismiss,
				actions: [
					{ label: 'Open report', href: '/report' },
					{ label: 'Inspect', onclick: onInspect },
				],
			},
		});

		const card = view.container.querySelector<HTMLElement>('[data-slot="map-hover-card"]')!;
		expect(card.dataset.pinned).toBe('true');

		await fireEvent.click(view.getByRole('button', { name: 'Close preview' }));
		expect(onDismiss).toHaveBeenCalledTimes(1);

		expect(view.getByRole('link', { name: 'Open report' }).getAttribute('href')).toBe('/report');
		await fireEvent.click(view.getByRole('button', { name: 'Inspect' }));
		expect(onInspect).toHaveBeenCalledTimes(1);
	});

	it('places smartly around an anchor point without covering it or obstacles', () => {
		vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
			left: 0,
			top: 0,
			right: 220,
			bottom: 120,
			width: 220,
			height: 120,
			x: 0,
			y: 0,
			toJSON: () => ({}),
		} as DOMRect);

		const view = render(MapHoverCard, {
			props: {
				title: 'North Station',
				anchor: { x: 400, y: 60, radius: 12 },
				bounds: { x: 0, y: 0, width: 800, height: 600 },
				preferredSide: 'top',
				gap: 14,
			},
		});

		const card = view.container.querySelector<HTMLElement>('[data-slot="map-hover-card"]')!;
		expect(card.dataset.placed).toBe('anchor');
		expect(card.dataset.side).toBe('bottom');
		expect(card.dataset.avoidsAnchor).toBe('true');
		// Anchor bottom is 60 + 12 = 72; gap is 14 -> card top is 86px.
		expect(card.style.transform).toContain('translate3d(290px, 86px, 0)');
	});
});
