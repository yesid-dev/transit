import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it } from 'vitest';
import SurfaceRailHarness from './__fixtures__/SurfaceRailHarness.svelte';

afterEach(cleanup);

const ranking = (kind: string) => ({ routeId: '/rankings', record: { selection: { kind } } });
const lent = () => screen.queryAllByTestId('lent-controls').map((node) => node.textContent);

it('drops the controls a page lent in the same update that changes the route and its data', async () => {
	const view = render(SurfaceRailHarness, { props: ranking('line') });
	await expect.poll(lent).toContain('line');

	// The next page's record has no selection for the old controls to read.
	await view.rerender({ routeId: '/network', record: {} as { selection: { kind: string } } });
	expect(screen.getByRole('heading', { name: 'Network' })).toBeVisible();
	expect(lent()).toEqual([]);

	await view.rerender(ranking('stop'));
	await expect.poll(lent).toContain('stop');
});

it('keeps and updates the controls when only the choice changes on the same route', async () => {
	const view = render(SurfaceRailHarness, { props: ranking('line') });
	await expect.poll(lent).toContain('line');
	const before = screen.getAllByTestId('lent-controls');

	await view.rerender(ranking('stop'));
	expect(screen.getAllByTestId('lent-controls')).toEqual(before);
	expect(new Set(lent())).toEqual(new Set(['stop']));
});
