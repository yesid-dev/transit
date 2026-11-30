import { expect } from '@playwright/test';
import { waitForStableHeader } from './layout-header-settle';
import { test } from './layout-test';

// Only the phone header shows the compact network picker; the config runs this file at 390 px.
test('the compact network picker hides on scroll down and reveals on scroll up while the pill stays fixed @layout', async ({
	page,
}) => {
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	await page.goto('/privacy?provider=stm');
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await page.evaluate(() => document.fonts.ready);
	const pill = page.getByTestId('nav-pill');
	const network = pill.locator('[data-slot="site-header-network"]');
	await expect(network).toBeVisible();
	await waitForStableHeader(page);
	const initial = (await network.boundingBox())!;
	const pillTop = (await pill.boundingBox())!.y;
	const scrollTo = (top: number) =>
		page.evaluate((top) => window.scrollTo({ top, behavior: 'instant' }), top);

	// Near the top of the page, the second header row stays visible.
	await scrollTo(24);
	await expect.poll(() => page.evaluate(() => scrollY)).toBe(24);
	await expect(network).not.toHaveAttribute('data-network-hidden', 'true');
	await expect.poll(async () => (await network.boundingBox())!.y).toBeCloseTo(initial.y, 0);
	expect((await pill.boundingBox())!.y).toBeCloseTo(pillTop, 0);

	// Scrolling down past threshold hides the city switcher; chrome stays transparent and clicks hit main.
	await scrollTo(300);
	await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThanOrEqual(240);
	await expect(network).toHaveAttribute('data-network-hidden', 'true');
	await expect(network).toHaveCSS('opacity', '0');
	await expect(network).toHaveCSS('pointer-events', 'none');
	const scrolledState = await page.evaluate(() => {
		const navPill = document.querySelector('[data-testid="nav-pill"]')!;
		const chrome = document.querySelector('[data-slot="app-frame-chrome"]')!;
		const header = document.querySelector('[data-slot="app-frame-header"]')!;
		const siteHeader = document.querySelector('[data-slot="site-header"]')!;
		const pillBox = navPill.getBoundingClientRect();
		const hit = document.elementFromPoint(window.innerWidth / 2, pillBox.bottom + 24);
		return {
			pillTop: pillBox.top,
			headerHeight: Math.round(header.getBoundingClientRect().height),
			siteHeaderHeight: Math.round(siteHeader.getBoundingClientRect().height),
			chromeColor: getComputedStyle(chrome).backgroundColor,
			chromeImage: getComputedStyle(chrome).backgroundImage,
			hitInMain: Boolean(hit?.closest('main')),
			hitTag: hit ? `${hit.tagName}.${hit.className}` : null,
		};
	});
	expect(scrolledState.pillTop).toBeCloseTo(pillTop, 0);
	expect(scrolledState.headerHeight).toBe(scrolledState.siteHeaderHeight);
	expect(scrolledState.chromeColor).toBe('rgba(0, 0, 0, 0)');
	expect(scrolledState.chromeImage).toBe('none');
	expect(scrolledState.hitInMain, `hit target below the pill: ${scrolledState.hitTag}`).toBe(true);

	// Any upward scroll reveals the city switcher immediately.
	await scrollTo(260);
	await expect(network).not.toHaveAttribute('data-network-hidden', 'true');
	await expect(network).toHaveCSS('opacity', '1');
	await expect.poll(async () => (await network.boundingBox())!.y).toBeCloseTo(initial.y, 0);

	// Scroll down again to hide, then focus inside the picker to verify focus locks it visible.
	await scrollTo(420);
	await expect(network).toHaveAttribute('data-network-hidden', 'true');
	await network.getByRole('combobox').focus();
	await expect(network).not.toHaveAttribute('data-network-hidden', 'true');
	await expect(network).toHaveCSS('opacity', '1');

	await scrollTo(0);
	await expect.poll(async () => (await network.boundingBox())!.y).toBeCloseTo(initial.y, 0);
});
