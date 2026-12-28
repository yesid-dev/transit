import { expect, test as base, type Page } from '@playwright/test';
import { navPillCopy } from '../src/lib/i18n/messages';
import { captureUrl, layoutCapture } from './capture-fixture';
import { epoch, line, pages, stop } from './layout-pages';
import { waitForMapReady } from './map-frame-controls';

// Leaving a screen by a link keeps the shell and hands it the next page's data. A document load
// has no previous page, so only an in-app move can show what the last screen left behind.

const outside = /^https?:\/\/(?!127\.0\.0\.1[:/])/;
const dates = 'recordFrom=2026-10-27&recordTo=2026-11-02';

/** What the browser reported during one visit. */
interface Visit {
	readonly errors: string[];
}

const test = base.extend<{ visit: Visit }>({
	visit: [
		async ({ page }, use) => {
			const visit: Visit = { errors: [] };
			page.on('pageerror', (error) => visit.errors.push(error.message));
			page.on('console', (message) => {
				// The requests aborted below report themselves as failed.
				if (message.type() === 'error' && !outside.test(message.location().url))
					visit.errors.push(message.text());
			});
			await page.route(outside, (route) => route.abort());
			await page.route(captureUrl, (route) =>
				route.fulfill({
					json: layoutCapture(new URL(route.request().url()).searchParams.get('city')!),
				}),
			);
			await use(visit);
		},
		{ auto: true },
	],
});

// Each case opens its own page and keeps its own visit, so any worker can take it.
test.describe.configure({ mode: 'parallel' });

test.beforeEach(({ browserName }, info) => {
	test.skip(browserName !== 'chromium', 'the core browser projects run Chromium only');
	test.skip(info.project.name === 'tablet', 'the phone draws the same compact frame');
});

async function open(page: Page, path: string) {
	await page.goto(path);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await page.evaluate(() => Object.assign(window, { firstDocument: true }));
}

async function chooseFromMenu(page: Page, name: string) {
	await page.getByRole('button', { name: navPillCopy.en.openMenu }).click();
	const menu = page.getByRole('navigation', { name: navPillCopy.en.menu });
	const collapsed = menu.locator('button[aria-expanded="false"]');
	while ((await collapsed.count()) > 0) {
		await collapsed.first().click();
	}
	await menu.getByRole('link', { name, exact: true }).click();
}

/** Follows a link the screen may not print itself, so every start can reach every destination. */
async function followLink(page: Page, href: string) {
	await page.evaluate((href) => {
		const link = Object.assign(document.createElement('a'), { href, textContent: 'Leave' });
		link.style.cssText = 'position: fixed; top: 0; left: 0; z-index: 9999';
		document.body.append(link);
	}, href);
	await page.getByRole('link', { name: 'Leave', exact: true }).click();
}

async function expectOpened(page: Page, visit: Visit, pathname: string, heading: string | RegExp) {
	await expect(page).toHaveURL((url) => url.pathname === pathname);
	await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toHaveAccessibleName(
		heading,
	);
	// Found by its own element: a vehicle's Record may say "out of service" in its sentences.
	await expect(page.locator('[data-slot="error-page"]')).toHaveCount(0);
	expect(visit.errors).toEqual([]);
	// A document load would pass without leaving anything.
	expect(await page.evaluate(() => 'firstDocument' in window)).toBe(true);
}

test.describe('a first visit to the rankings can open what it ranks', () => {
	for (const [ranked, choice, pathname, heading] of [
		['Lines', '', '/lines/24', /24/u],
		['Stops', '&kind=stop&measure=late', '/stop/S1', /Fixture stop/u],
	] as const)
		test(ranked, async ({ page, visit }) => {
			await open(page, `/rankings?provider=stm&${dates}${choice}`);
			const table = page.getByRole('main').getByRole('table', { name: ranked, exact: true });
			await table.getByRole('link').first().click();
			await expectOpened(page, visit, pathname, heading);
		});

	test('Overview', async ({ page, visit }) => {
		await open(page, `/rankings?provider=stm&${dates}`);
		await chooseFromMenu(page, 'Overview');
		await expectOpened(page, visit, '/', /network/u);
	});
});

test.describe('every screen can be left by an in-app link', () => {
	for (const path of [
		...pages,
		'/hotspots',
		'/repeat-offenders',
		'/vehicles',
		'/blocks',
		'/fleet-supply',
		'/schedule-changes',
	])
		test(path, async ({ page, visit }) => {
			await page.clock.setFixedTime(epoch + 30_000);
			await open(page, path);
			if (path.startsWith('/map')) await waitForMapReady(page);
			const next = path === '/lines' ? 'Overview' : 'Lines';
			await chooseFromMenu(page, next);
			if (next === 'Lines') await expectOpened(page, visit, '/lines', 'Lines');
			else await expectOpened(page, visit, '/', /network/u);
		});
});

test.describe('every Live view can be left', () => {
	const live = 'provider=stm&frameMode=live';
	const record = `provider=stm&frameMode=record&${dates}`;
	// These five draw the capture the server sent and ask for the next one 20 s later. Most visitors
	// leave before that, when no refresh has been kept. The other screens ask for theirs at once.
	const drawsCapture = [
		'/network',
		`/lines/${line}`,
		`/stop/${stop}`,
		'/alerts',
		'/status',
	] as const;
	const mapFocus: Record<string, string> = {
		[`/lines/${line}`]: `&line=${line}`,
		[`/stop/${stop}`]: `&focus=stop%3A${stop}`,
	};
	for (const path of [...drawsCapture, '/', '/vehicles', '/vehicle/40061'])
		for (const [name, pathname, search, heading] of [
			['the live map', '/map', live + (mapFocus[path] ?? ''), /map/iu],
			['the Record map', '/map', record, /map/iu],
			['the Overview', '/', live, /network/u],
			['the lines', '/lines', 'provider=stm', 'Lines'],
			['a line', `/lines/${line}`, record, /24/u],
			['a stop', `/stop/${stop}`, record, /Fixture stop/u],
			['its Record view', path, record, /\S/u],
		] as const) {
			if (path === pathname && name !== 'its Record view') continue;
			test(`${path} to ${name}`, async ({ page, visit }) => {
				await page.clock.setFixedTime(epoch + 30_000);
				let answerRefreshes!: () => void;
				const left = new Promise<void>((resolve) => (answerRefreshes = resolve));
				// On a slow machine the first refresh can fall due before the screen is left. It waits
				// until then, so none is kept however long the page takes.
				if (drawsCapture.some((start) => start === path))
					await page.route(captureUrl, async (route) => {
						await left;
						await route.fallback();
					});
				await open(page, `${path}?${live}`);
				await followLink(page, `${pathname}?${search}`);
				// The click returns while the next page's data still loads. The address changes on leaving.
				await expect(page).toHaveURL(
					(url) =>
						url.pathname === pathname &&
						(search !== record || url.searchParams.get('frameMode') === 'record'),
				);
				answerRefreshes();
				// Here the path and the heading stay the same, so the checks below would also pass on
				// the Live view that is being left. Only the Record view prints its dates.
				if (name === 'its Record view')
					await expect(
						page.getByRole('main').getByText('Record · 27 Oct to 2 Nov 2026').first(),
					).toBeVisible();
				await expectOpened(page, visit, pathname, heading);
				if (search === record)
					await expect(page).toHaveURL((url) => url.searchParams.get('frameMode') === 'record');
			});
		}
});
