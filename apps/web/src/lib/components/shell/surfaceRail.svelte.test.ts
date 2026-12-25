import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import SurfaceRailHarness from './__fixtures__/SurfaceRailHarness.svelte';

afterEach(cleanup);

const lent = () => screen.queryAllByTestId('lent-controls').map((node) => node.textContent);
const pill = () => document.querySelector('[data-slot="surface-rail-mobile"]');

// The Record tools name their own choice on the phone's Controls pill, so the shell reads the
// lent summary there; the rankings and the map leave the pill to the dates and the view.
describe.each([
	{ lender: '/rankings', next: '/network', lends: 'rail' },
	{ lender: '/blocks', next: '/fleet-supply', lends: 'rail' },
	{ lender: '/rankings', next: '/network', lends: 'extension' },
] as const)('controls lent to the $lends by $lender', ({ lender, next, lends }) => {
	const choice = (kind: string) => ({
		lender,
		lends,
		routeId: lender,
		record: { selection: { kind } },
	});

	it('leave in the same update that changes the route and its data', async () => {
		const view = render(SurfaceRailHarness, { props: choice('line') });
		await expect.poll(lent).toContain('line');
		if (lender === '/blocks') expect(pill()).toHaveTextContent('line');

		// The next page's record has no selection for the old controls to read.
		await view.rerender({ routeId: next, record: {} as { selection: { kind: string } } });
		expect(screen.getByRole('heading', { name: 'The next page' })).toBeVisible();
		expect(lent()).toEqual([]);
		expect(pill()).not.toHaveTextContent('line');

		await view.rerender(choice('stop'));
		await expect.poll(lent).toContain('stop');
	});

	it('stay and follow a choice on the same route', async () => {
		const view = render(SurfaceRailHarness, { props: choice('line') });
		await expect.poll(lent).toContain('line');
		const before = screen.getAllByTestId('lent-controls');

		await view.rerender(choice('stop'));
		expect(screen.getAllByTestId('lent-controls')).toEqual(before);
		expect(new Set(lent())).toEqual(new Set(['stop']));
	});
});
