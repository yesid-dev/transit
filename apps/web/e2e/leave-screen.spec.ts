import { expect, test, type Page } from '@playwright/test';
import { navPillCopy } from '../src/lib/i18n/messages';
import { captureUrl, layoutCapture } from './capture-fixture';
import { epoch, pages } from './layout-pages';
import { waitForMapReady } from './map-frame-controls';

// Leaving a screen by a link keeps the shell and hands it the next page's data. A document load
// has no previous page, so only an in-app move can show what the last screen left behind.

const outside = /^https?:\/\/(?!127\.0\.0\.1[:/])/;
const dates = 'recordFrom=2026-10-27&recordTo=2026-11-02';
let errors: string[];

test.beforeEach(async ({ page }, info) => {
	test.skip(info.project.name === 'tablet', 'the phone draws the same compact frame');
	errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		// The requests aborted below report themselves as failed.
		if (message.type() === 'error' && !outside.test(message.location().url))
			errors.push(message.text());
	});
	await page.route(outside, (route) => route.abort());
	await page.route(captureUrl, (route) =>
		route.fulfill({
			json: layoutCapture(new URL(route.request().url()).searchParams.get('city')!),
		}),
	);
});

async function open(page: Page, path: string) {
	await page.goto(path);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
}

async function chooseFromMenu(page: Page, name: string) {
	await page.getByRole('button', { name: navPillCopy.en.openMenu }).click();
	const menu = page.getByRole('navigation', { name: navPillCopy.en.menu });
	await menu.getByRole('link', { name, exact: true }).click();
}

async function expectOpened(page: Page, pathname: string, heading: string | RegExp) {
	await expect(page).toHaveURL((url) => url.pathname === pathname);
	await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveAccessibleName(
		heading,
	);
	await expect(page.getByText('Out of service')).toHaveCount(0);
	expect(errors).toEqual([]);
}

test.describe('a first visit to the rankings can open what it ranks', () => {
	for (const [ranked, choice, pathname, heading] of [
		['Lines', '', '/lines/24', /24/u],
		['Stops', '&kind=stop&measure=late', '/stop/S1', /Fixture stop/u],
	] as const)
		test(ranked, async ({ page }) => {
			await open(page, `/rankings?provider=stm&${dates}${choice}`);
			const table = page.getByRole('main').getByRole('table', { name: ranked, exact: true });
			await table.getByRole('link').first().click();
			await expectOpened(page, pathname, heading);
		});

	test('Overview', async ({ page }) => {
		await open(page, `/rankings?provider=stm&${dates}`);
		await chooseFromMenu(page, 'Overview');
		await expectOpened(page, '/', /network/u);
	});
});

test.describe('every screen can be left by an in-app link', () => {
	for (const path of [...pages, '/hotspots', '/repeat-offenders'])
		test(path, async ({ page }) => {
			await page.clock.setFixedTime(epoch + 30_000);
			await open(page, path);
			if (path.startsWith('/map')) await waitForMapReady(page);
			const next = path === '/lines' ? 'Overview' : 'Lines';
			await chooseFromMenu(page, next);
			if (next === 'Lines') await expectOpened(page, '/lines', 'Lines');
			else await expectOpened(page, '/', /network/u);
		});
});
