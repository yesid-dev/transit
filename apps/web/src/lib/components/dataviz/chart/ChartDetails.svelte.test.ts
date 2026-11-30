import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import ChartDetailsPairHarness from './ChartDetailsPairHarness.svelte';

const frames = () =>
	new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const openTips = () =>
	[...document.querySelectorAll('[role="tooltip"]')].filter(
		(tip) => tip.getAttribute('aria-hidden') === 'false',
	);

afterEach(() => {
	cleanup();
	document.querySelectorAll('[role="dialog"]').forEach((element) => element.remove());
});

it('keeps one chart tooltip open at a time and closes it when the reader scrolls', async () => {
	const view = render(ChartDetailsPairHarness);
	const [upper, lower] = view.getAllByRole('group');

	await fireEvent.keyDown(upper, { key: 'ArrowRight' });
	expect(openTips().map((tip) => tip.textContent)).toEqual([expect.stringContaining('Upper 0')]);

	await fireEvent.keyDown(lower, { key: 'ArrowRight' });
	expect(openTips().map((tip) => tip.textContent)).toEqual([expect.stringContaining('Lower 0')]);

	// The keyboard step's own scroll into view keeps the tooltip.
	await fireEvent.scroll(document);
	expect(openTips()).toHaveLength(1);

	await frames();
	await fireEvent.scroll(document);
	expect(openTips()).toHaveLength(0);
});

describe('ChartDetails mobile touch tap popover', () => {
	it('opens on touch tap even when the click PointerEvent reports an empty pointerType', async () => {
		const view = render(ChartDetailsPairHarness);
		const [upper] = view.getAllByRole('group');
		const first = upper.querySelector('[data-chart-datum="0"]')!;

		await fireEvent(
			first,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(
			first,
			new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(first, new PointerEvent('click', { bubbles: true, pointerType: '' }));

		const dialog = await screen.findByRole('dialog', { name: 'Upper 0' });
		expect(within(dialog).getByText('Share')).toBeInTheDocument();
		expect(within(dialog).getByText('0%')).toBeInTheDocument();
	});

	it('opens on touch-then-compat-mouse click (iOS WebKit sequence)', async () => {
		const view = render(ChartDetailsPairHarness);
		const [upper] = view.getAllByRole('group');
		const second = upper.querySelector('[data-chart-datum="1"]')!;

		await fireEvent(
			second,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, pointerType: 'touch' }),
		);
		await fireEvent(
			second,
			new PointerEvent('pointerup', { bubbles: true, pointerId: 2, pointerType: 'touch' }),
		);
		await fireEvent.mouseDown(second);
		await fireEvent.mouseUp(second);
		await fireEvent(second, new PointerEvent('click', { bubbles: true, pointerType: 'mouse' }));

		const dialog = await screen.findByRole('dialog', { name: 'Upper 1' });
		expect(within(dialog).getByText('1%')).toBeInTheDocument();
	});

	it('toggles closed on same-datum re-tap, switches on another datum, and dismisses on outside tap or Escape', async () => {
		const view = render(ChartDetailsPairHarness);
		const [upper, lower] = view.getAllByRole('group');
		const first = upper.querySelector('[data-chart-datum="0"]')!;
		const second = upper.querySelector('[data-chart-datum="1"]')!;

		const touchTap = async (target: Element, pointerId: number) => {
			await fireEvent(
				target,
				new PointerEvent('pointerdown', { bubbles: true, pointerId, pointerType: 'touch' }),
			);
			await fireEvent(
				target,
				new PointerEvent('pointerup', { bubbles: true, pointerId, pointerType: 'touch' }),
			);
			await fireEvent(target, new PointerEvent('click', { bubbles: true, pointerType: '' }));
		};

		await touchTap(first, 1);
		expect(await screen.findByRole('dialog', { name: 'Upper 0' })).toBeInTheDocument();

		// Tapping another datum switches directly to the new reading.
		await touchTap(second, 2);
		expect(await screen.findByRole('dialog', { name: 'Upper 1' })).toBeInTheDocument();
		expect(screen.queryByRole('dialog', { name: 'Upper 0' })).not.toBeInTheDocument();

		// Tapping the same datum again toggles it closed.
		await touchTap(second, 3);
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

		// Re-opening after toggle and dismissing with an outside tap.
		await touchTap(first, 4);
		expect(await screen.findByRole('dialog', { name: 'Upper 0' })).toBeInTheDocument();
		await fireEvent(
			lower,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 5, pointerType: 'touch' }),
		);
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

		// Opening and dismissing with Escape.
		await touchTap(first, 6);
		expect(await screen.findByRole('dialog', { name: 'Upper 0' })).toBeInTheDocument();
		await fireEvent.keyDown(document, { key: 'Escape' });
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
	});

	it('does not open the touch dialog for desktop mouse clicks', async () => {
		const view = render(ChartDetailsPairHarness);
		const [upper] = view.getAllByRole('group');
		const first = upper.querySelector('[data-chart-datum="0"]')!;

		await fireEvent(
			first,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'mouse' }),
		);
		await fireEvent(first, new PointerEvent('click', { bubbles: true, pointerType: 'mouse' }));

		expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
	});
});
