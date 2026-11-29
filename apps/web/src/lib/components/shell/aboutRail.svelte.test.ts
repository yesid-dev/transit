import { render, screen, within } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import AboutRailHarness from './__fixtures__/AboutRailHarness.svelte';

describe('about figures right rail registration', () => {
	it('docks AboutFigures into the right rail, marks the in-flow source, and clears on unmount', async () => {
		const { rerender } = render(AboutRailHarness, { props: { active: true, show: true } });
		const main = screen.getByTestId('main-column');
		const rail = screen.getByTestId('right-rail');
		expect(main.querySelector('[data-about-rail-source]')).not.toBeNull();
		expect(within(rail).getByRole('article', { name: 'About these figures' })).toBeVisible();
		expect(within(rail).getByText('STM GTFS and real-time feeds.')).toBeVisible();

		await rerender({ show: false });
		expect(within(rail).getByTestId('rail-empty')).toBeVisible();
	});

	it('docks AboutFiguresWaiting during streaming and hands off cleanly to AboutFigures', async () => {
		const { rerender } = render(AboutRailHarness, { props: { active: true, waiting: true } });
		const rail = screen.getByTestId('right-rail');
		expect(within(rail).getByText('8 to 14 Nov 2026')).toBeVisible();
		expect(rail.querySelector('[data-record-pending]')).toBeNull();

		await rerender({ waiting: false });
		expect(within(rail).getByText('STM GTFS and real-time feeds.')).toBeVisible();
	});

	it('keeps compactPrint cards in flow without docking into the right rail', () => {
		render(AboutRailHarness, { props: { active: true, compactPrint: true } });
		const main = screen.getByTestId('main-column');
		const rail = screen.getByTestId('right-rail');
		expect(main.querySelector('[data-about-rail-source]')).toBeNull();
		expect(within(rail).getByTestId('rail-empty')).toBeVisible();
	});

	it('omits the duplicate inline card once hydrated into the wide right rail', () => {
		render(AboutRailHarness, { props: { active: true, renderInline: false } });
		const main = screen.getByTestId('main-column');
		const rail = screen.getByTestId('right-rail');
		expect(main.querySelector('[data-about-rail-source]')).not.toBeNull();
		expect(within(main).queryByRole('article')).toBeNull();
		expect(within(rail).getByRole('article', { name: 'About these figures' })).toBeVisible();
	});
});
