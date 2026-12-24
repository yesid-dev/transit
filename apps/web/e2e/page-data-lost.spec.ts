import { expect, test } from '@playwright/test';

const LINES_PATH = '/lines?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14';

test.beforeEach(async ({ page }) => {
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

test('opens the line page when the first page-data request gets a connection reset', async ({
	page,
}) => {
	const pageErrors: Error[] = [];
	page.on('pageerror', (err) => pageErrors.push(err));

	let remainingAborts = 1;
	let dataRequests = 0;
	await page.route('**/__data.json*', (route) => {
		dataRequests += 1;
		if (remainingAborts > 0) {
			remainingAborts -= 1;
			return route.abort('connectionreset');
		}
		return route.continue();
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();

	await lineLink.click();

	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	await expect(page.getByText('OUT OF SERVICE')).toHaveCount(0);
	expect(remainingAborts).toBe(0);
	expect(dataRequests).toBe(2);
	expect(pageErrors).toEqual([]);
});

test('still shows the error page when three page-data requests are reset', async ({ page }) => {
	let remainingAborts = 3;
	let aborted = 0;
	await page.route('**/__data.json*', (route) => {
		if (remainingAborts > 0) {
			remainingAborts -= 1;
			aborted += 1;
			return route.abort('connectionreset');
		}
		return route.continue();
	});

	await page.goto(LINES_PATH);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();

	await lineLink.click();

	await expect(
		page.getByRole('heading', { level: 1, name: 'This page could not load' }),
	).toBeVisible();
	await expect(page.getByTestId('error-label')).toHaveText('OUT OF SERVICE');
	expect(aborted).toBeGreaterThanOrEqual(2);
});
