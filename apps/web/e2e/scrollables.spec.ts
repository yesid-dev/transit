import { expect, test, type CDPSession, type Locator } from '@playwright/test';
import { localizeHref } from '../src/lib/i18n/routing';
import { navPillCopy } from '../src/lib/i18n/messages';
import { readAfterFrame, wheelOver } from './wheel-scroll';
import { waitForMapReady } from './map-frame-controls';

const SEARCH_INDEX_FIXTURE = {
	schedule: {
		date: '2026-11-21',
		routes: Array.from({ length: 6 }, (_, i) => ({
			id: `10${i}`,
			short: `10${i}`,
			long: `Station Promenade-des-Arts / Boulevard Saint-Laurent Express Northbound Corridor ${i + 1}`,
			type: 3,
		})),
		stops: Array.from({ length: 18 }, (_, i) => ({
			id: `st-${i}`,
			code: String(51000 + i),
			lat: 45.5,
			lon: -73.6,
			name: `Station Université-de-Montréal (Édouard-Montpetit / Louis-Colin, côté nord-est) Quai ${i + 1}`,
			routes: ['100'],
		})),
	},
	vehicles: [],
	vehicle_state: 'ready',
};

async function touchSwipe(
	cdp: CDPSession,
	target: Locator,
	{ deltaX = 0, deltaY = 0, steps = 8 }: { deltaX?: number; deltaY?: number; steps?: number },
): Promise<void> {
	const box = (await target.boundingBox())!;
	expect(box).not.toBeNull();
	const startX =
		box.x + (deltaX < 0 ? box.width * 0.75 : deltaX > 0 ? box.width * 0.25 : box.width * 0.5);
	const startY =
		box.y + (deltaY < 0 ? box.height * 0.75 : deltaY > 0 ? box.height * 0.25 : box.height * 0.5);
	await cdp.send('Input.dispatchTouchEvent', {
		type: 'touchStart',
		touchPoints: [{ x: Math.round(startX), y: Math.round(startY), id: 1 }],
	});
	for (let step = 1; step <= steps; step++) {
		const ratio = step / steps;
		await cdp.send('Input.dispatchTouchEvent', {
			type: 'touchMove',
			touchPoints: [
				{
					x: Math.round(startX + deltaX * ratio),
					y: Math.round(startY + deltaY * ratio),
					id: 1,
				},
			],
		});
	}
	await cdp.send('Input.dispatchTouchEvent', {
		type: 'touchEnd',
		touchPoints: [],
	});
}

async function waitForAnimations(target: Locator): Promise<void> {
	await target.evaluate((el) =>
		Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)),
	);
}

async function expectOverscrollYContained(target: Locator): Promise<void> {
	const result = await target.evaluate((el) => ({
		supported: CSS.supports('overscroll-behavior-y', 'contain'),
		value: getComputedStyle(el).overscrollBehaviorY,
	}));
	if (result.supported) expect(result.value).toBe('contain');
}

test.describe('native scrollables on desktop', () => {
	test.beforeEach(async ({ page }, { project }) => {
		test.skip(project.name !== 'desktop', 'desktop wheel scrolling runs on the desktop project');
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	});

	test('combobox dropdown scrolls natively on wheel without Lenis', async ({ page }) => {
		await page.setExtraHTTPHeaders({ 'x-transit-fixture-scope': 'alerts' });
		await page.goto(
			'/alerts?provider=stm&frameMode=record&recordFrom=2026-11-14&recordTo=2026-11-20',
		);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		await expect(page.locator('html')).not.toHaveClass(/\blenis\b/);

		const trigger = page
			.locator('[data-slot="alert-filters"] [data-slot="combobox-trigger"]')
			.first();
		await expect(trigger).toBeVisible();
		await trigger.click();

		const listbox = page.locator('[data-slot="combobox-content"] .combobox-viewport').first();
		await expect(listbox).toBeVisible();
		await expect
			.poll(() => listbox.evaluate((el) => el.scrollHeight - el.clientHeight))
			.toBeGreaterThan(100);

		const beforePageY = await page.evaluate(() => window.scrollY);
		await wheelOver(page, listbox, 0, 200);
		await expect
			.poll(() => readAfterFrame(page, () => listbox.evaluate((el) => el.scrollTop)))
			.toBeGreaterThan(0);
		expect(await page.evaluate(() => window.scrollY)).toBe(beforePageY);
	});

	test('desktop header search dropdown scrolls on wheel while background page stays fixed', async ({
		page,
	}) => {
		await page.route('**/api/search-index**', (route) =>
			route.fulfill({ json: SEARCH_INDEX_FIXTURE }),
		);
		await page.goto(localizeHref('/', 'en', 'stm'));
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		await expect(page.locator('html')).not.toHaveClass(/\blenis\b/);

		const input = page.getByRole('combobox', { name: navPillCopy.en.searchAria.all });
		const scroller = page.locator('[data-slot="nav-search-panel"] .search-list-scroll');
		await expect(async () => {
			await input.fill('st');
			await expect(scroller).toBeVisible({ timeout: 1_000 });
		}).toPass();

		expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(200);
		await wheelOver(page, scroller, 0, 220);
		await expect
			.poll(() => readAfterFrame(page, () => scroller.evaluate((el) => el.scrollTop)))
			.toBeGreaterThan(0);
		expect(await page.evaluate(() => window.scrollY)).toBe(0);
	});

	test('map side panels scroll on wheel when taller than the viewport', async ({ page }) => {
		await page.setViewportSize({ width: 1280, height: 340 });
		await page.goto('/map?provider=stm&mapLayer=traffic&recordFrom=2026-11-14&recordTo=2026-11-20');
		await waitForMapReady(page);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		await expect(page.locator('html')).not.toHaveClass(/\blenis\b/);

		const details = page.locator('[data-slot="map-details"]');
		await expect(details).toBeVisible();
		await expect
			.poll(() => details.evaluate((el) => el.scrollHeight - el.clientHeight))
			.toBeGreaterThan(20);
		await wheelOver(page, details, 0, 180);
		await expect
			.poll(() => readAfterFrame(page, () => details.evaluate((el) => el.scrollTop)))
			.toBeGreaterThan(0);

		const leftRail = page.locator(
			'.app-frame-controls-rail[data-slot="surface-rail"]:not(.surface-rail--mobile)',
		);
		await expect(leftRail).toBeVisible();
		await expect
			.poll(() => leftRail.evaluate((el) => el.scrollHeight - el.clientHeight))
			.toBeGreaterThan(20);
		await wheelOver(page, leftRail, 0, 180);
		await expect
			.poll(() => readAfterFrame(page, () => leftRail.evaluate((el) => el.scrollTop)))
			.toBeGreaterThan(0);
	});

	test('sticky rail, horizontal hour grid, and centered dialog scroll natively on desktop', async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1024, height: 500 });
		await page.goto(
			'/network?provider=stm&frameMode=record&recordFrom=2026-11-20&recordTo=2026-11-22',
		);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		await expect(page.locator('html')).not.toHaveClass(/\blenis\b/);

		// Sticky desktop controls rail scrolls vertically on wheel.
		const rail = page.locator(
			'.app-frame-controls-rail[data-slot="surface-rail"]:not(.surface-rail--mobile)',
		);
		await expect(rail).toBeVisible();
		await expect
			.poll(() => rail.evaluate((el) => el.scrollHeight - el.clientHeight))
			.toBeGreaterThan(20);
		await wheelOver(page, rail, 0, 180);
		await expect
			.poll(() => readAfterFrame(page, () => rail.evaluate((el) => el.scrollTop)))
			.toBeGreaterThan(0);

		// Horizontal hour grid overflows at 1024px and scrolls sideways on horizontal wheel.
		const hourGridScroll = page.locator('#hours [data-slot="hour-grid"] .scroll');
		await hourGridScroll.scrollIntoViewIfNeeded();
		await expect(hourGridScroll).toBeVisible();
		await expect
			.poll(() => hourGridScroll.evaluate((el) => el.scrollWidth - el.clientWidth))
			.toBeGreaterThan(10);
		const beforeLeft = await hourGridScroll.evaluate((el) => el.scrollLeft);
		await wheelOver(page, hourGridScroll, beforeLeft > 0 ? -180 : 180, 0);
		await expect
			.poll(() => readAfterFrame(page, () => hourGridScroll.evaluate((el) => el.scrollLeft)))
			.not.toBe(beforeLeft);

		// Centered Cite sheet dialog body scrolls vertically while background page stays fixed.
		await page.setViewportSize({ width: 1280, height: 260 });
		const citeButton = page.getByRole('button', { name: 'Cite', exact: true });
		await citeButton.scrollIntoViewIfNeeded();
		await citeButton.click();

		const dialog = page.getByRole('dialog');
		await expect(dialog).toBeVisible();
		const sheetBody = dialog.locator('[data-slot="sheet-body"]');
		await expect(sheetBody).toBeVisible();
		await expect
			.poll(() => sheetBody.evaluate((el) => el.scrollHeight - el.clientHeight))
			.toBeGreaterThan(20);
		const beforeDialogPageY = await page.evaluate(() => window.scrollY);
		await wheelOver(page, sheetBody, 0, 200);
		await expect
			.poll(() => readAfterFrame(page, () => sheetBody.evaluate((el) => el.scrollTop)))
			.toBeGreaterThan(0);
		expect(await page.evaluate(() => window.scrollY)).toBe(beforeDialogPageY);
	});
});

test.describe('native scrollables on mobile', () => {
	test.beforeEach(async ({ page, browserName }, { project }) => {
		test.skip(
			project.name !== 'phone' || browserName !== 'chromium',
			'mobile touch drag checks run on Chromium phone',
		);
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	});

	test('mobile search sheet, horizontal hour grid, and date-range sheet scroll cleanly on touch drag', async ({
		page,
	}) => {
		const cdp = await page.context().newCDPSession(page);
		try {
			await page.route('**/api/search-index**', (route) =>
				route.fulfill({ json: SEARCH_INDEX_FIXTURE }),
			);
			await page.goto(
				'/network?provider=stm&frameMode=record&recordFrom=2026-11-20&recordTo=2026-11-22',
			);
			await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
			await expect(page.locator('html')).not.toHaveClass(/\blenis\b/);

			// Horizontal hour grid overflows and scrolls sideways on touch swipe.
			const hourGridScroll = page.locator('#hours [data-slot="hour-grid"] .scroll');
			await hourGridScroll.scrollIntoViewIfNeeded();
			await expect(hourGridScroll).toBeVisible();
			await expect
				.poll(() => hourGridScroll.evaluate((el) => el.scrollWidth - el.clientWidth))
				.toBeGreaterThan(20);
			const initialLeft = await hourGridScroll.evaluate((el) => el.scrollLeft);
			await touchSwipe(cdp, hourGridScroll, { deltaX: initialLeft > 0 ? 160 : -160 });
			await expect.poll(() => hourGridScroll.evaluate((el) => el.scrollLeft)).not.toBe(initialLeft);

			// Mobile search sheet list scrolls on touch drag and keeps background scroll fixed past boundaries.
			await page.locator('[data-slot="nav-compact-search"]').first().click();
			const searchSheet = page.locator('[data-slot="search-sheet"]');
			await expect(searchSheet).toBeVisible();
			await waitForAnimations(searchSheet);

			const field = searchSheet.getByRole('combobox', { name: navPillCopy.en.searchAria.all });
			const resultsScroll = searchSheet.locator('.search-list-scroll');
			await expect(async () => {
				await field.fill('st');
				await expect(resultsScroll).toBeVisible({ timeout: 1_000 });
			}).toPass();
			await expectOverscrollYContained(resultsScroll);
			await expect
				.poll(() => resultsScroll.evaluate((el) => el.scrollHeight - el.clientHeight))
				.toBeGreaterThan(20);

			// When a mobile keyboard shrinks the viewport, the search sheet stays flush with zero gap
			// below it and keeps the pinned "See all results" link on screen.
			const originalViewport = page.viewportSize()!;
			await page.setViewportSize({ width: originalViewport.width, height: 430 });
			await expect
				.poll(() =>
					searchSheet.evaluate((el) => {
						const box = el.getBoundingClientRect();
						return Math.abs(box.bottom - window.innerHeight);
					}),
				)
				.toBeLessThanOrEqual(1);
			await expect(searchSheet.getByRole('option', { name: 'See all results' })).toBeInViewport({
				ratio: 1,
			});
			await page.setViewportSize(originalViewport);

			const beforeSearchY = await page.evaluate(() => window.scrollY);
			await touchSwipe(cdp, resultsScroll, { deltaY: -160 });
			await expect.poll(() => resultsScroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
			expect(await page.evaluate(() => window.scrollY)).toBe(beforeSearchY);

			// Swiping past the bottom and top boundaries keeps the background page stationary.
			await resultsScroll.evaluate((el) => {
				el.scrollTop = el.scrollHeight;
			});
			await touchSwipe(cdp, resultsScroll, { deltaY: -160 });
			expect(await page.evaluate(() => window.scrollY)).toBe(beforeSearchY);

			await resultsScroll.evaluate((el) => {
				el.scrollTop = 0;
			});
			await touchSwipe(cdp, resultsScroll, { deltaY: 160 });
			expect(await page.evaluate(() => window.scrollY)).toBe(beforeSearchY);

			// Close search sheet, scroll the background page, then open and scroll the custom-dates sheet.
			await page.keyboard.press('Escape');
			await expect(searchSheet).toBeHidden();

			await page.evaluate(() => window.scrollTo(0, 300));
			await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

			const optionsPill = page.locator('[data-slot="surface-rail-mobile"] .surface-rail-pill');
			await expect(optionsPill).toBeVisible();
			await optionsPill.click();
			const customDates = page.getByRole('button', { name: 'Choose other dates' });
			await expect(customDates).toBeVisible();
			await customDates.click();

			await page.setViewportSize({ width: 390, height: 280 });
			const datesSheet = page.locator('[data-slot="sheet-content"]').last();
			await expect(datesSheet).toBeVisible();
			await waitForAnimations(datesSheet);
			await expectOverscrollYContained(datesSheet);
			await expect
				.poll(() => datesSheet.evaluate((el) => el.scrollHeight - el.clientHeight))
				.toBeGreaterThan(20);

			const beforeDatesY = await page.evaluate(() => window.scrollY);
			await touchSwipe(cdp, datesSheet, { deltaY: -120 });
			await expect.poll(() => datesSheet.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
			expect(await page.evaluate(() => window.scrollY)).toBe(beforeDatesY);

			// Swiping past the bottom and top boundaries of the dates sheet keeps the background page stationary.
			await datesSheet.evaluate((el) => {
				el.scrollTop = el.scrollHeight;
			});
			await touchSwipe(cdp, datesSheet, { deltaY: -120 });
			expect(await page.evaluate(() => window.scrollY)).toBe(beforeDatesY);

			await datesSheet.evaluate((el) => {
				el.scrollTop = 0;
			});
			await touchSwipe(cdp, datesSheet, { deltaY: 120 });
			expect(await page.evaluate(() => window.scrollY)).toBe(beforeDatesY);
		} finally {
			await cdp.detach();
		}
	});
});
