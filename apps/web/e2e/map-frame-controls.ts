import { expect, type Locator, type Page } from '@playwright/test';
import { waitForFrameRailLayout } from './frame-controls';

/**
 * How long a spec waits for the map to boot. These specs assert geometry, focus and state, not
 * speed. CI draws the map in software, where the cost grows with the canvas size, and Playwright's
 * 5 s default was never chosen for that.
 */
export const MAP_LOAD_TIMEOUT = 15_000;

/**
 * Waits for the page's own booted state: first idle frame drawn and first reading in. It stays
 * "ready", while the probe's `loaded` goes false again on every later map change.
 */
export async function waitForMapReady(page: Page) {
	await expect(page.getByTestId('map-progressive')).toHaveAttribute(
		'data-map-progressive-state',
		'ready',
		{ timeout: MAP_LOAD_TIMEOUT },
	);
}

export function mapControlsPill(page: Page) {
	return page.locator('[data-slot="map-mobile-controls-trigger"]');
}

export async function expectAboveMapSource(page: Page, panel: Locator) {
	const source = page.locator('[data-slot="map-source-footer"]');
	await expect(source).toBeVisible();
	await expect(panel).toBeVisible();
	await expect
		.poll(async () => {
			const [box, footer] = await Promise.all([panel.boundingBox(), source.boundingBox()]);
			return box && footer ? box.y + box.height - footer.y : Number.POSITIVE_INFINITY;
		})
		.toBeLessThanOrEqual(0);
}

export async function openMapControls(page: Page) {
	await waitForMapReady(page);
	const layout = await waitForFrameRailLayout(page);
	if (layout === 'compact') {
		await closeMapInView(page);
		const carrier = page.locator('[data-slot="surface-rail-mobile"]');
		if ((await carrier.getAttribute('data-open')) !== 'true') {
			await mapControlsPill(page).click();
		}
		await expect(carrier).toHaveAttribute('data-open', 'true');
		await expect(carrier.locator('[data-frame-controls="mobile"]')).toBeVisible();
	}
}

export async function openMapLegend(page: Page) {
	await closeMapControls(page);
	const sheet = page.locator('[data-slot="map-mobile-sheet"]');
	if (!(await sheet.isVisible())) await openMapInView(page);
	await sheet.getByRole('tab', { name: /^(Legend|Légende)$/u }).click();
	await expect(page.locator('[data-map-legend="phone"]')).toBeVisible();
}

export async function closeMapControls(page: Page) {
	const carrier = page.locator('[data-slot="surface-rail-mobile"]');
	if ((await carrier.count()) && (await carrier.getAttribute('data-present')) === 'true') {
		await page.keyboard.press('Escape');
		await expect(carrier).toHaveAttribute('data-present', 'false');
	}
	const pill = mapControlsPill(page);
	if (await pill.isVisible()) {
		await expect(pill).toHaveAttribute('aria-expanded', 'false');
	}
}

export async function openMapInView(page: Page) {
	await waitForMapReady(page);
	await closeMapControls(page);
	const trigger = page.locator('[data-slot="map-mobile-primary-trigger"]');
	if (!(await trigger.isVisible())) return;
	const sheet = page.locator('[data-slot="map-mobile-sheet"]');
	const openSheet = sheet.and(page.locator('[data-state="open"]'));
	if (await openSheet.isVisible()) {
		const list = openSheet.getByRole('tab').first();
		if ((await list.getAttribute('aria-selected')) !== 'true') await list.click();
	} else {
		await expect(sheet).toBeHidden();
		await trigger.click();
	}
}

export async function closeMapInView(page: Page) {
	const sheet = page.locator('[data-slot="map-mobile-sheet"]');
	if (await sheet.isVisible()) {
		await page.keyboard.press('Escape');
		await expect(sheet).toBeHidden();
	}
}
