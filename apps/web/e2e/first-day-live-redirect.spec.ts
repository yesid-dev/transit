import { readFileSync } from 'node:fs';
import { expect, test, type Locator, type Page } from '@playwright/test';

import type { Locale } from '../src/lib/i18n/config';
import { localizeHref } from '../src/lib/i18n/routing';

const fixture = (name: string) =>
	JSON.parse(readFileSync(new URL(`./${name}`, import.meta.url), 'utf8'));

const recordedCity: string = fixture('providers.json').default_provider;
const firstDayCity = 'first_day';
const lineId: string = fixture('routes-index.json').routes[0].id;
const stopId: string = fixture('stops-index.json').stops[0].id;

interface ScreenCase {
	readonly name: string;
	readonly path: string;
	readonly locale: Locale;
	readonly redirectsFirstDayToLive: boolean;
	readonly firstDayLandmark: (page: Page) => Locator;
	readonly recordedLandmark: (page: Page) => Locator;
}

const visibleArticle = (page: Page, name: string) =>
	page.getByRole('article', { name, exact: true }).filter({ visible: true }).first();

const screens: readonly ScreenCase[] = [
	{
		name: 'overview (en)',
		path: '/',
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'Live now'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		name: 'overview (fr)',
		path: '/',
		locale: 'fr',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'En direct'),
		recordedLandmark: (page) => visibleArticle(page, 'À propos de ces chiffres'),
	},
	{
		name: 'network',
		path: '/network',
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'Vehicles by status'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		name: 'status',
		path: '/status',
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'When each feed was last received'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		name: 'alerts',
		path: '/alerts',
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'About live figures'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		name: 'vehicles',
		path: '/vehicles',
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'About live figures'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		// Record-only listing (`dayOneLive: 'never'`): renders the timetable finder without redirecting.
		name: 'lines list',
		path: '/lines',
		locale: 'en',
		redirectsFirstDayToLive: false,
		firstDayLandmark: (page) => visibleArticle(page, 'Lines in the current timetable'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		name: 'line page',
		path: `/lines/${lineId}`,
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'Vehicles running now'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		name: 'stop page',
		path: `/stop/${stopId}`,
		locale: 'en',
		redirectsFirstDayToLive: true,
		firstDayLandmark: (page) => visibleArticle(page, 'Next vehicles at this stop'),
		recordedLandmark: (page) => visibleArticle(page, 'About these figures'),
	},
	{
		// Map already opens on Live without a `frameMode` parameter (`dayOneLive: 'never'`).
		name: 'map',
		path: '/map',
		locale: 'en',
		redirectsFirstDayToLive: false,
		firstDayLandmark: (page) => page.getByTestId('map-progressive'),
		recordedLandmark: (page) => page.getByTestId('map-progressive'),
	},
];

test.use({ bypassCSP: true });

test.beforeEach(async ({ page }) => {
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	await page.setExtraHTTPHeaders({ 'x-transit-fixture-scope': 'first-day' });
});

for (const screen of screens) {
	test(`first-day city opens ${screen.name} with no server error`, async ({ page }) => {
		const requested = localizeHref(screen.path, screen.locale, firstDayCity);
		const expectedPath = new URL(requested, 'http://127.0.0.1').pathname;
		const response = await page.goto(requested);
		expect(response?.status()).toBe(200);
		await expect(page).toHaveURL((url) => {
			if (url.pathname !== expectedPath) return false;
			if (url.searchParams.get('provider') !== firstDayCity) return false;
			return screen.redirectsFirstDayToLive
				? url.searchParams.get('frameMode') === 'live'
				: !url.searchParams.has('frameMode');
		});
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await expect(screen.firstDayLandmark(page)).toBeVisible();
	});

	test(`recorded-day city keeps ${screen.name} off a forced Live redirect`, async ({ page }) => {
		const requested = localizeHref(screen.path, screen.locale, recordedCity);
		const expectedPath = new URL(requested, 'http://127.0.0.1').pathname;
		const response = await page.goto(requested);
		expect(response?.status()).toBe(200);
		await expect(page).toHaveURL(
			(url) =>
				url.pathname === expectedPath &&
				url.searchParams.get('provider') === recordedCity &&
				!url.searchParams.has('frameMode'),
		);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await expect(screen.recordedLandmark(page)).toBeVisible();
	});
}
