import { expect, test, type Locator } from '@playwright/test';
import { MAP_LOAD_TIMEOUT, openMapLegend, waitForMapReady } from './map-frame-controls';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

test.use({
	viewport: { width: 390, height: 844 },
	hasTouch: true,
	bypassCSP: true,
});

async function expectWithinViewport(locator: Locator, width = 390, height = 844) {
	await expect(locator).toBeVisible();
	const box = (await locator.boundingBox())!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.y).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
	expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
	return box;
}

test('mobile touch tap opens and dismisses Record Map hover peek and legend tooltips', async ({
	page,
	browserName,
}, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'phone');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await recordMapFixture(page, true, 'stm', 'complete');
	const params = new URLSearchParams(recordMapPeriod);
	params.set('provider', 'stm');
	params.set('mapLayer', 'stops');
	params.set('mapview', '-73.621,45.547,13.5,0,0');
	await page.goto(`/map?${params}`);
	await waitForMapReady(page);

	await expect(page.locator('[data-slot="map-mobile-peek"]')).toContainText('55.0%', {
		timeout: MAP_LOAD_TIMEOUT,
	});
	await expect
		.poll(
			() =>
				page.locator('[data-map-runtime]').evaluate((element) => {
					const inspect = Reflect.get(element, Symbol.for('transit.map.renderReceipt'));
					const receipt = typeof inspect === 'function' ? inspect(true) : null;
					return Boolean(receipt?.camera?.ready && !receipt.camera.moving);
				}),
			{ timeout: MAP_LOAD_TIMEOUT },
		)
		.toBe(true);
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
	);

	const surface = page.locator('.map-surface');
	const box = (await surface.boundingBox())!;
	const cx = Math.round(box.x + box.width / 2);
	const cy = Math.round(box.y + box.height / 2);

	await page.touchscreen.tap(cx, cy);
	const peek = page.locator('[data-slot="map-hover-card"]');
	const peekBox = await expectWithinViewport(peek);
	await expect(peek).toHaveAttribute('data-pinned', 'true');
	await expect(peek).toContainText('Jean-Talon');
	await expect(peek).toContainText('55.0%');
	await expect(peek.locator('[data-slot="map-hover-actions"] a')).toBeVisible();

	const chrome = (await page.locator('[data-slot="app-frame-chrome"]').boundingBox())!;
	const bottomBar = (await page.locator('[data-slot="map-mobile-peek"]').boundingBox())!;
	expect(peekBox.y).toBeGreaterThanOrEqual(chrome.y + chrome.height - 1);
	expect(peekBox.y + peekBox.height).toBeLessThanOrEqual(bottomBar.y + 1);

	await peek.locator('[data-slot="map-hover-close"]').tap();
	await expect(peek).toHaveCount(0);

	// Wait past MapLibre's 500ms double-tap-zoom window on the same canvas point before re-tapping.
	await page.waitForTimeout(550);

	// Re-open on tap, then verify Details opens the mobile selection sheet.
	await page.touchscreen.tap(cx, cy);
	await expect(peek).toBeVisible();
	const detailsButton = peek.getByRole('button', { name: 'Details', exact: true });
	await expect(detailsButton).toBeVisible();
	await detailsButton.tap();
	await expect(peek).toHaveCount(0);
	const selectionCard = page.locator(
		'[data-slot="map-mobile-sheet"] [data-slot="record-map-selection"]',
	);
	await expect(selectionCard).toBeVisible();
	await expect(selectionCard).toContainText('Jean-Talon');
	await expect(selectionCard).toContainText('55.0%');
	await page.keyboard.press('Escape');
	await expect(selectionCard).toHaveCount(0);

	// Wait past MapLibre's 500ms double-tap-zoom window before re-tapping.
	await page.waitForTimeout(550);

	// Re-open on tap, then dismiss cleanly by tapping empty map space beside the card.
	await page.touchscreen.tap(cx, cy);
	await expect(peek).toBeVisible();
	const dismissBox = (await peek.boundingBox())!;
	const emptyY =
		dismissBox.y < cy ? Math.round(bottomBar.y - 28) : Math.round(chrome.y + chrome.height + 28);
	await page.touchscreen.tap(Math.round(box.x + 28), emptyY);
	await expect(peek).toHaveCount(0);

	// Legend swatches inside the mobile Legend sheet also open touch tooltips cleanly.
	await openMapLegend(page);
	const legendStep = page.locator('[data-map-legend="phone"] li:has([data-record-step])').first();
	await expect(legendStep).toBeVisible();
	await legendStep.tap();
	const legendDialog = page.locator('[data-slot="chart-details-popover"][role="region"]');
	await expectWithinViewport(legendDialog);
	await expect(legendDialog).toContainText('Range');
	await page.keyboard.press('Escape');
	await expect(legendDialog).toHaveCount(0);
	await expect(legendStep).toBeVisible();
	await page.keyboard.press('Escape');

	// Re-open on tap and verify Stop Record actually navigates to the stop Record page.
	await page.waitForTimeout(550);
	await page.touchscreen.tap(cx, cy);
	await expect(peek).toBeVisible();
	const stopRecordLink = peek.getByRole('link', { name: 'Stop Record', exact: true });
	await expect(stopRecordLink).toBeVisible();
	const expectedHref = await stopRecordLink.getAttribute('href');
	expect(expectedHref).toMatch(/\/stop\/.+frameMode=record/);
	await Promise.all([page.waitForURL(/\/stop\//), stopRecordLink.tap()]);
	expect(new URL(page.url()).pathname).toMatch(/^\/stop\//);
});

test('mobile touch tap on a corridor pinned card navigates via Line Record and opens Details', async ({
	page,
	browserName,
}, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'phone');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await recordMapFixture(page, true, 'stm', 'complete');
	const params = new URLSearchParams(recordMapPeriod);
	params.set('provider', 'stm');
	params.set('mapLayer', 'corridors');
	params.set('mapview', '-73.585,45.5175,13.5,0,0');
	await page.goto(`/map?${params}`);
	await waitForMapReady(page);

	await expect(page.locator('[data-slot="map-mobile-peek"]')).toContainText('0.7 min lost', {
		timeout: MAP_LOAD_TIMEOUT,
	});
	await expect
		.poll(
			() =>
				page.locator('[data-map-runtime]').evaluate((element) => {
					const inspect = Reflect.get(element, Symbol.for('transit.map.renderReceipt'));
					const receipt = typeof inspect === 'function' ? inspect(true) : null;
					return Boolean(receipt?.camera?.ready && !receipt.camera.moving);
				}),
			{ timeout: MAP_LOAD_TIMEOUT },
		)
		.toBe(true);
	await page.evaluate(
		() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
	);

	const surface = page.locator('.map-surface');
	const box = (await surface.boundingBox())!;
	const cx = Math.round(box.x + box.width / 2);
	const cy = Math.round(box.y + box.height / 2);

	await page.touchscreen.tap(cx, cy);
	const peek = page.locator('[data-slot="map-hover-card"]');
	await expectWithinViewport(peek);
	await expect(peek).toHaveAttribute('data-pinned', 'true');

	// Verify Details opens the mobile selection sheet for the corridor stretch.
	const detailsButton = peek.getByRole('button', { name: 'Details', exact: true });
	await expect(detailsButton).toBeVisible();
	await detailsButton.tap();
	await expect(peek).toHaveCount(0);
	const selectionCard = page.locator(
		'[data-slot="map-mobile-sheet"] [data-slot="record-map-selection"]',
	);
	await expect(selectionCard).toBeVisible();
	await expect(selectionCard).toContainText('Mont-Royal');
	await page.keyboard.press('Escape');
	await expect(selectionCard).toHaveCount(0);

	// Re-open on tap and verify Line Record actually navigates to /lines/24.
	await page.waitForTimeout(550);
	await page.touchscreen.tap(cx, cy);
	await expectWithinViewport(peek);
	const lineRecordLink = peek.getByRole('link', { name: 'Line Record', exact: true });
	await expect(lineRecordLink).toBeVisible();
	expect(await lineRecordLink.getAttribute('href')).toMatch(/\/lines\/24\?.*frameMode=record/);
	await Promise.all([page.waitForURL(/\/lines\/24/), lineRecordLink.tap()]);
	expect(new URL(page.url()).pathname).toBe('/lines/24');
});

test('mobile touch tap opens and dismisses Charts and Metrics tooltips on Network Record', async ({
	page,
	browserName,
}, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'phone');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.goto(
		'/network?provider=stm&frameMode=record&recordFrom=2026-11-20&recordTo=2026-11-22',
	);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');

	// 1. Metrics BandBar tap tooltip.
	const band = page.locator('[data-slot="band-bar"] [role="img"] > span').first();
	await band.scrollIntoViewIfNeeded();
	await band.tap();
	const dialog = page.locator('[data-slot="chart-details-popover"][role="region"]');
	await expectWithinViewport(dialog);
	await expect(dialog).toContainText('Share');

	// Outside tap dismisses the band tooltip cleanly.
	await page.locator('[data-slot="screen-title"]').tap();
	await expect(dialog).toHaveCount(0);

	// 2. Chart datum tap on the delay histogram: open, switch, toggle closed, and outside dismiss.
	const bars = page.locator('#delay [data-chart-details] [data-chart-datum]');
	await bars.first().scrollIntoViewIfNeeded();
	await bars.first().tap();
	await expectWithinViewport(dialog);
	await expect(dialog).toContainText('Stop arrivals');
	await expect(dialog).toContainText('Share');
	const firstHeading = await dialog.locator('.chart-details__heading').textContent();

	await bars.nth(2).tap();
	await expectWithinViewport(dialog);
	await expect(dialog.locator('.chart-details__heading')).not.toHaveText(firstHeading!);

	// Re-tapping the same bar toggles the popover closed.
	await bars.nth(2).tap();
	await expect(dialog).toHaveCount(0);

	// 3. Hour grid cell tap tooltip and Escape dismissal.
	const measuredCell = page
		.locator('#hours [data-chart-details] tbody td')
		.filter({ has: page.locator('[data-level]') })
		.first();
	await measuredCell.scrollIntoViewIfNeeded();
	await measuredCell.tap();
	await expectWithinViewport(dialog);
	await expect(dialog).toContainText('Late share');
	await expect(dialog).toContainText('Stop arrivals');
	await page.keyboard.press('Escape');
	await expect(dialog).toHaveCount(0);
});
