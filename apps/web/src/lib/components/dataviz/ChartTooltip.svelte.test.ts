import { render } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import ChartTooltip from './ChartTooltip.svelte';

const children = createRawSnippet(() => ({
	render: () => '<div data-testid="chart-content">Chart</div>',
}));

const baseProps = {
	id: 'chart-tooltip-test',
	xPct: 50,
	yPct: 50,
	heading: 'Late share',
	rows: [{ label: 'Late share', value: '60%' }],
	children,
};

afterEach(() => {
	document.querySelectorAll('[role="tooltip"]').forEach((el) => el.remove());
});

describe('ChartTooltip portal + viewport anchoring', () => {
	it('portals the tip OUT of the chart wrapper to <body> (escapes ancestor clipping)', () => {
		const { container } = render(ChartTooltip, { props: { ...baseProps, open: false } });

		const wrap = container.querySelector('[data-slot="chart-tooltip-wrap"]');
		expect(wrap).not.toBeNull();

		const tip = document.body.querySelector('[role="tooltip"]');
		expect(tip).not.toBeNull();
		expect(wrap?.contains(tip)).toBe(false);
	});

	it('anchors the portaled tip in viewport pixel coordinates (left/top px)', () => {
		render(ChartTooltip, { props: { ...baseProps, open: true } });

		const tip = document.body.querySelector('[role="tooltip"]') as HTMLElement;
		expect(tip).not.toBeNull();
		expect(tip.style.left).toMatch(/px$/);
		expect(tip.style.top).toMatch(/px$/);
		expect(tip.classList.contains('chart-tooltip')).toBe(true);
	});

	it('reveals heading and rows when open and hides via aria-hidden when closed', async () => {
		const view = render(ChartTooltip, { props: { ...baseProps, open: true } });

		const tip = document.body.querySelector('[role="tooltip"]') as HTMLElement;
		expect(tip).not.toBeNull();
		expect(tip).toHaveTextContent('Late share');
		expect(tip).toHaveTextContent('60%');
		expect(tip.getAttribute('aria-hidden')).toBe('false');

		await view.rerender({ ...baseProps, open: false });
		expect(tip.getAttribute('aria-hidden')).toBe('true');
	});
});
