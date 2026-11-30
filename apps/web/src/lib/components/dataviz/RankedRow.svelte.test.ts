import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RankedRow from './RankedRow.svelte';

afterEach(() => {
	cleanup();
	document.querySelectorAll('[role="dialog"]').forEach((element) => element.remove());
});

const base = { rank: 1, title: 'Route 165', severity: 'high' as const, value: 0.8 };

const deltaEl = (c: HTMLElement) => c.querySelector<HTMLElement>('.dv-delta');

describe('RankedRow — the dataviz-row template contract', () => {
	it('renders rank, title, display, and the data-slot; default role is listitem', () => {
		const { container } = render(RankedRow, { props: { ...base, display: '84%' } });
		const root = container.querySelector('[data-slot="ranked-row"]');
		expect(root).not.toBeNull();
		expect(root?.getAttribute('role')).toBe('listitem');
		expect(screen.getByText('Route 165')).toBeInTheDocument();
		expect(screen.getByText('84%')).toBeInTheDocument();
		expect(screen.getByText('1')).toBeInTheDocument();
	});

	it('a regression delta (default higherIsBetter=false) is ▲ on the destructive token', () => {
		const { container } = render(RankedRow, { props: { ...base, delta: 2.1 } });
		const el = deltaEl(container)!;
		expect(el).toHaveAttribute('role', 'img');
		expect(el.getAttribute('aria-label')).toBe('change +2.1');
		expect(el.textContent).toContain('▲');
		expect(el.getAttribute('style')).toContain('var(--destructive)');
	});

	it('an improvement delta is ▼ on the success token', () => {
		const { container } = render(RankedRow, { props: { ...base, delta: -1.5 } });
		const el = deltaEl(container)!;
		expect(el.getAttribute('aria-label')).toBe('change -1.5');
		expect(el.textContent).toContain('▼');
		expect(el.getAttribute('style')).toContain('var(--success)');
	});

	it('higherIsBetter flips the colour verdict (a rise is good)', () => {
		const { container } = render(RankedRow, {
			props: { ...base, delta: 3, higherIsBetter: true },
		});
		expect(deltaEl(container)!.getAttribute('style')).toContain('var(--success)');
	});

	it('a missing delta has no stray separator and preserves the no-data announcement', () => {
		const { container } = render(RankedRow, { props: { ...base, delta: null } });
		const el = deltaEl(container)!;
		expect(el.getAttribute('aria-label')).toBe('no change data');
		expect(el.textContent).not.toContain('·');
		expect(el).toHaveClass('sr-only');
		expect(el.getAttribute('style')).toContain('var(--dataviz-status-unknown)');
		expect(el.textContent).not.toMatch(/\d/);
	});

	it('localizes rank, severity, and no-change announcements for French assistive tech', () => {
		const { container } = render(RankedRow, {
			props: { ...base, locale: 'fr', delta: null },
		});

		expect(container.querySelector('[role="progressbar"]')).toHaveAttribute(
			'aria-label',
			'Rang 1\u00a0: Route 165, Élevé',
		);
		expect(deltaEl(container)).toHaveAttribute('aria-label', 'aucune donnée de variation');

		const changed = render(RankedRow, {
			props: { ...base, locale: 'fr', delta: 2.1 },
		});
		expect(deltaEl(changed.container)).toHaveAttribute('aria-label', 'variation +2.1');
	});

	it('becomes a button when activatable, and drops its role when bare', () => {
		const { container: a } = render(RankedRow, { props: { ...base, onSelect: () => {} } });
		const btn = a.querySelector('[data-slot="ranked-row"]')!;
		expect(btn.getAttribute('role')).toBe('button');
		expect(btn.getAttribute('tabindex')).toBe('0');

		const { container: b } = render(RankedRow, { props: { ...base, bare: true } });
		expect(b.querySelector('[data-slot="ranked-row"]')!.getAttribute('role')).toBeNull();
	});

	it('hides the rank ordinal when showRank=false (fixed-category lists, S7)', () => {
		const withRank = render(RankedRow, { props: { ...base, display: '4 min' } });
		expect(withRank.container.querySelector('.dv-rank')).not.toBeNull();
		const noRank = render(RankedRow, { props: { ...base, display: '4 min', showRank: false } });
		expect(noRank.container.querySelector('.dv-rank')).toBeNull();
		expect(noRank.container.querySelector('[role="progressbar"]')).toHaveAttribute(
			'aria-label',
			'Route 165, High',
		);

		const french = render(RankedRow, {
			props: {
				...base,
				rank: 0,
				title: 'Pointe AM',
				locale: 'fr',
				showRank: false,
			},
		});
		expect(french.container.querySelector('[role="progressbar"]')).toHaveAttribute(
			'aria-label',
			'Pointe AM, Élevé',
		);
	});

	it('forwards a fixed absolute domain to the bar (stable, not relative-to-max, S7)', () => {
		const { container } = render(RankedRow, {
			props: { ...base, value: 4, domain: [-2, 8] as const, display: '4.0 min' },
		});
		const fill = container.querySelector('.dv-severity-fill') as HTMLElement;
		expect(parseFloat(fill.style.width)).toBeCloseTo(60, 1);
	});
});

it('keeps the full ranked name available on hover and to screen readers', () => {
	const title = 'Boulevard Saint-Laurent et Avenue du Mont-Royal';
	render(RankedRow, { props: { ...base, title, onSelect: () => {} } });
	expect(screen.getByRole('button')).toHaveAccessibleName(new RegExp(title));
	expect(screen.getByTitle(title)).toHaveTextContent(title);
});

describe('RankedRow mobile touch tap tooltip', () => {
	const tooltipRows = [
		{ colorVar: 'var(--dataviz-severity-high)', label: 'Late share', value: '34%' },
		{ colorVar: 'var(--muted-foreground)', label: 'Observed', value: '120' },
	];

	it('opens the datum popover on touch tap, toggles on repeat tap, and dismisses on outside tap or Escape', async () => {
		const { container } = render(RankedRow, {
			props: { ...base, display: '34%', tooltip: true, tooltipRows },
		});
		const row = container.querySelector('[data-slot="ranked-row"]')!;

		const touchTap = async (pointerId: number) => {
			await fireEvent(
				row,
				new PointerEvent('pointerdown', { bubbles: true, pointerId, pointerType: 'touch' }),
			);
			await fireEvent(
				row,
				new PointerEvent('pointerup', { bubbles: true, pointerId, pointerType: 'touch' }),
			);
			await fireEvent(row, new PointerEvent('click', { bubbles: true, pointerType: '' }));
		};

		await touchTap(1);
		const dialog = await screen.findByRole('dialog', { name: 'Route 165' });
		expect(within(dialog).getByText('Late share')).toBeInTheDocument();
		expect(within(dialog).getByText('34%')).toBeInTheDocument();
		expect(within(dialog).getByText('Observed')).toBeInTheDocument();
		expect(within(dialog).getByText('120')).toBeInTheDocument();

		await touchTap(2);
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

		await touchTap(3);
		expect(await screen.findByRole('dialog', { name: 'Route 165' })).toBeInTheDocument();
		await fireEvent(
			document.body,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 4, pointerType: 'touch' }),
		);
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

		await touchTap(5);
		expect(await screen.findByRole('dialog', { name: 'Route 165' })).toBeInTheDocument();
		await fireEvent.keyDown(document, { key: 'Escape' });
		await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
	});

	it('opens tooltip on first touch tap when onSelect is set and keeps mouse clicks direct', async () => {
		const onSelect = vi.fn();
		const { container } = render(RankedRow, {
			props: { ...base, display: '34%', tooltip: true, tooltipRows, onSelect },
		});
		const row = container.querySelector('[data-slot="ranked-row"]')!;

		await fireEvent(
			row,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(
			row,
			new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(row, new PointerEvent('click', { bubbles: true, pointerType: '' }));

		expect(await screen.findByRole('dialog', { name: 'Route 165' })).toBeInTheDocument();
		expect(onSelect).not.toHaveBeenCalled();

		// Mouse click still activates onSelect directly.
		await fireEvent(
			row,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 2, pointerType: 'mouse' }),
		);
		await fireEvent(row, new PointerEvent('click', { bubbles: true, pointerType: 'mouse' }));
		expect(onSelect).toHaveBeenCalledOnce();
	});

	it('still shows the keyboard focus tooltip after an aborted touch gesture without click', async () => {
		const { container } = render(RankedRow, {
			props: { ...base, display: '34%', tooltip: true, tooltipRows },
		});
		const row = container.querySelector('[data-slot="ranked-row"]')!;

		// Touch starts then aborts via pointerleave + blur without click or pointercancel.
		await fireEvent(
			row,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(
			row,
			new PointerEvent('pointerleave', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent.blur(row);

		// Subsequent keyboard focus must still open the tooltip.
		await fireEvent.focus(row);
		expect(await screen.findByRole('tooltip')).toBeInTheDocument();
	});
});
