import { render, screen } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import SpokenStatusHarness from './__fixtures__/SpokenStatusHarness.svelte';

it('stops saying that something is on screen when its address ends on the error page', async () => {
	const path = '/trip/T1?provider=city-a&frameMode=live';
	const { rerender } = render(SpokenStatusHarness, { path });
	expect(await screen.findByText(/on screen\.$/)).toHaveAttribute('role', 'status');
	await rerender({ path, errorPage: true });
	expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Not found');
	expect(screen.queryByText(/on screen\.$/)).toBeNull();
});
