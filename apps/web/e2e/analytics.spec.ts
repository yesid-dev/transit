import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { footerCopy } from '../src/lib/components/layout/footer.copy';
import { navPillCopy } from '../src/lib/i18n/messages';
import { SURFACE_NAV } from '../src/lib/content/nav';
import { mapEntryCopy } from '../src/lib/features/mapEntry/mapEntry.copy';
import { DEFAULT_SITE_ORIGIN } from '../src/lib/site/address';
import { REPOSITORY_URL } from '../src/lib/site/deployment';

const { PUBLIC_PLAUSIBLE_DOMAIN: plausibleSite, PUBLIC_CF_BEACON_TOKEN: beaconToken } = JSON.parse(
	readFileSync(new URL('./wrangler.json', import.meta.url), 'utf8'),
).vars;
// The fixture Worker names no address of its own, so it stands in for the default one.
const host = new URL(DEFAULT_SITE_ORIGIN).hostname;

const port = process.env.TRANSIT_E2E_PORT ?? '4317';
// Events go to Transit's own relay route, never straight to plausible.io.
const RELAY_PATH = '/relay/e';
type Payload = { n: string; d: string; u: string; p?: Record<string, string>; at?: string };
let directSends: string[] = [];

// The production CSP upgrades this synthetic HTTP hostname's assets to HTTPS.
test.use({ bypassCSP: true });

async function capturePlausible(page: Page): Promise<Payload[]> {
	const payloads: Payload[] = [];
	await page.route(`**${RELAY_PATH}`, async (route) => {
		if (route.request().method() !== 'POST') return route.continue();
		payloads.push({ ...(route.request().postDataJSON() as Payload), at: route.request().url() });
		await route.fulfill({ status: 202, contentType: 'text/plain', body: '' });
	});
	return payloads;
}

async function captureBeacon(page: Page): Promise<URL[]> {
	const requests: URL[] = [];
	await page.route('https://static.cloudflareinsights.com/**', async (route) => {
		requests.push(new URL(route.request().url()));
		await route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
	});
	return requests;
}

async function openMenu(page: Page) {
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	const menu = page.getByRole('navigation', { name: navPillCopy.en.menu });
	await expect(async () => {
		if (!(await menu.isVisible()))
			await page.getByRole('button', { name: navPillCopy.en.openMenu }).click();
		await expect(menu).toBeVisible({ timeout: 1000 });
	}).toPass();
	const collapsed = menu.locator('button[aria-expanded="false"]');
	while ((await collapsed.count()) > 0) {
		await collapsed.first().click();
	}
	return menu;
}

test.beforeEach(async ({ page }) => {
	directSends = [];
	await page.route('https://plausible.io/**', async (route) => {
		directSends.push(route.request().url());
		await route.abort();
	});
	for (const name of [host, plausibleSite])
		await page.route(`http://${name}:${port}/**`, async (route) => {
			const url = new URL(route.request().url());
			url.hostname = '127.0.0.1';
			await route.continue({ url: url.toString() });
		});
	await page.addInitScript(() => {
		Reflect.set(window, '__plausible', true);
	});
});

test.afterEach(() => {
	expect(directSends, 'no request may go straight to plausible.io').toEqual([]);
});

async function drain(page: Page, payloads: Payload[], marker: string): Promise<void> {
	await page.evaluate(
		([path, n]) =>
			fetch(path, { method: 'POST', body: JSON.stringify({ n }) }).catch(() => undefined),
		[RELAY_PATH, marker] as const,
	);
	await expect.poll(() => payloads.some(({ n }) => n === marker)).toBe(true);
}

test('one page load and one client-side navigation each send exactly one pageview to the relay', async ({
	page,
}) => {
	const payloads = await capturePlausible(page);
	const beacon = await captureBeacon(page);
	await page.goto(`http://${host}:${port}/?utm_source=e2e&q=12+Main+St`);
	await expect.poll(() => payloads.filter(({ n }) => n === 'pageview').length).toBe(1);
	await expect
		.poll(() => beacon.map((url) => url.searchParams.get('token')))
		.toEqual([beaconToken]);
	const menu = await openMenu(page);
	await menu
		.getByRole('link', {
			name: SURFACE_NAV.find(({ href }) => href === '/lines')!.label.en,
			exact: true,
		})
		.click();
	await expect(page).toHaveURL((url) => url.pathname === '/lines');
	await expect.poll(() => payloads.filter(({ n }) => n === 'pageview').length).toBe(2);
	await drain(page, payloads, '__e2e-drain-navigation__');
	const pageviews = payloads.filter(({ n }) => n === 'pageview');
	expect(pageviews.map(({ at }) => at)).toEqual([
		`http://${host}:${port}${RELAY_PATH}`,
		`http://${host}:${port}${RELAY_PATH}`,
	]);
	for (const payload of payloads.filter(({ n }) => !n.startsWith('__e2e-drain'))) {
		expect(payload.d).toBe(host);
		expect(payload.p).toEqual(
			payload.n === 'Map Card Record'
				? { locale: 'en', theme: 'dark', provider: 'stm', placement: 'overview' }
				: { locale: 'en', theme: 'dark', provider: 'stm' },
		);
		const url = new URL(payload.u);
		expect(['', '?utm_source=e2e']).toContain(url.search);
		expect(url.hash).toBe('');
	}
	expect(await page.evaluate(() => document.cookie)).toBe('');
	expect(
		await page.evaluate(() =>
			[...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter((key) =>
				/plausible|analytics/i.test(key),
			),
		),
	).toEqual([]);
});

test('uses an edge-injected Cloudflare beacon without adding a second script', async ({ page }) => {
	const beacon = await captureBeacon(page);
	const payloads = await capturePlausible(page);
	await page.addInitScript(() => {
		const observer = new MutationObserver(() => {
			if (!document.head) return;
			observer.disconnect();
			const script = document.createElement('script');
			script.src = 'https://static.cloudflareinsights.com/beacon.min.js';
			script.defer = true;
			document.head.append(script);
		});
		observer.observe(document, { childList: true, subtree: true });
	});
	await page.goto(`http://${host}:${port}/privacy`);
	await expect.poll(() => payloads.some(({ n }) => n === 'pageview')).toBe(true);
	await expect.poll(() => beacon.length).toBe(1);
	await expect(
		page.locator('script[src^="https://static.cloudflareinsights.com/beacon.min.js"]'),
	).toHaveCount(1);
});

test('a portfolio link click is a custom event', async ({ page, context }) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	await context.route('https://yesid.dev/**', (route) =>
		route.fulfill({ status: 200, contentType: 'text/html', body: '' }),
	);
	// On the homepage, scrolling into the footer reveals the construction strip and moves the link.
	await page.goto(`http://${host}:${port}/privacy?provider=stm`);
	await expect.poll(() => payloads.filter(({ n }) => n === 'pageview').length).toBe(1);
	const popup = context.waitForEvent('page');
	const credit = page.getByTestId('footer').getByRole('link', {
		name: 'yesid.dev (opens in a new tab)',
		exact: true,
	});
	await expect(credit).toHaveAttribute('href', 'https://yesid.dev');
	await expect(credit).toHaveAttribute('rel', 'noopener');
	await credit.click();
	await popup;
	await expect
		.poll(() => payloads.find(({ n }) => n === 'Portfolio Click')?.p)
		.toEqual({ locale: 'en', theme: 'dark', provider: 'stm', placement: 'footer' });
});

test('the footer link to the code is counted as it leaves in the same tab', async ({
	page,
	context,
}) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	await context.route('https://github.com/**', (route) =>
		route.fulfill({ status: 200, contentType: 'text/html', body: '' }),
	);
	await page.goto(`http://${host}:${port}/privacy?provider=stm`);
	await expect.poll(() => payloads.filter(({ n }) => n === 'pageview').length).toBe(1);
	await page
		.getByTestId('footer')
		.getByRole('link', { name: footerCopy.en.aiNote.link, exact: true })
		.click();
	await page.waitForURL(REPOSITORY_URL);
	await expect
		.poll(() => payloads.filter(({ n }) => n === 'Repo Click').map(({ p }) => p))
		.toEqual([{ locale: 'en', theme: 'dark', provider: 'stm', placement: 'footer' }]);
});

test('seeing and opening the Overview map card sends one seen event and one tap event', async ({
	page,
}) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	const context = { locale: 'en', theme: 'dark', provider: 'stm', placement: 'overview' };
	const sent = (name: string) => payloads.filter(({ n }) => n === name);

	await page.goto(`http://${host}:${port}/?provider=stm&frameMode=record`);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	const card = page.locator('[data-slot="map-entry"]');
	await card.scrollIntoViewIfNeeded();
	await expect.poll(() => sent('Map Card Record').map(({ p }) => p)).toEqual([context]);

	await card.getByRole('link').click();
	await expect(page).toHaveURL(/\/map\?.*frameMode=record/);
	await expect.poll(() => sent('Map Open Record').map(({ p }) => p)).toEqual([context]);
	await drain(page, payloads, '__e2e-drain-overview-card__');
	expect(sent('Map Card Record')).toHaveLength(1);
	expect(sent('Map Open Record')).toHaveLength(1);
	expect(sent('Map Card Record')[0]!.d).toBe(host);
	expect(new URL(sent('Map Card Record')[0]!.u).pathname).toBe('/');
});

test('seeing and opening a line page map card sends one seen event and one tap event', async ({
	page,
}) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	const context = { locale: 'en', theme: 'dark', provider: 'stm', placement: 'line' };
	const sent = (name: string) => payloads.filter(({ n }) => n === name);

	await page.goto(`http://${host}:${port}/lines/24?provider=stm&frameMode=live`);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	const card = page.locator('[data-slot="map-entry"]');
	await card.scrollIntoViewIfNeeded();
	await expect.poll(() => sent('Map Card Live').map(({ p }) => p)).toEqual([context]);

	await card.getByRole('link').click();
	await expect(page).toHaveURL(/\/map\?.*frameMode=live/);
	await expect.poll(() => sent('Map Open Live').map(({ p }) => p)).toEqual([context]);
	await drain(page, payloads, '__e2e-drain-line-card__');
	expect(sent('Map Card Live')).toHaveLength(1);
	expect(sent('Map Open Live')).toHaveLength(1);
	expect(sent('Map Card Live')[0]!.d).toBe(host);
	expect(new URL(sent('Map Card Live')[0]!.u).pathname).toBe('/lines/24');
});

test('opening a map from the Overview strip names the map and the page', async ({ page }) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	const overview = `http://${host}:${port}/?provider=stm&frameMode=`;
	const context = { locale: 'en', theme: 'dark', provider: 'stm', placement: 'overview' };
	const sent = (name: string) => payloads.filter(({ n }) => n === name);

	await page.goto(overview + 'record');
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	// The door covers the picture, so a tap on it opens the map of the view shown.
	const picture = page.locator('[data-slot="map-entry"] img').filter({ visible: true });
	await picture.scrollIntoViewIfNeeded();
	const box = (await picture.locator('../..').boundingBox())!;
	await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
	await expect.poll(() => sent('Map Open Record').map(({ p }) => p)).toEqual([context]);
	await expect(page).toHaveURL(/\/map\?.*frameMode=record/);

	await page.goto(overview + 'live');
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await page.getByRole('link', { name: mapEntryCopy.en.network.live.title, exact: true }).click();
	await expect.poll(() => sent('Map Open Live').map(({ p }) => p)).toEqual([context]);
	await expect(page).toHaveURL(/\/map\?.*frameMode=live/);
	expect(new URL(sent('Map Open Live')[0]!.u).pathname).toBe('/');
	expect(sent('Map Open Record')).toHaveLength(1);
});

test('opening a map from a stop, a line or a departure names the page it was on', async ({
	page,
}) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	for (const [path, view, placement] of [
		['/stop/S1', 'Record', 'stop'],
		['/lines/24', 'Live', 'line'],
		['/departure/24-0-0700', 'Live', 'departure'],
	] as const) {
		const query = `?provider=stm&frameMode=${view.toLowerCase()}`;
		await page.goto(`http://${host}:${port}${path}${query}`);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		await page.locator('[data-slot="map-entry"]').getByRole('link').click();
		await expect(page).toHaveURL(/\/map\?/);
		await expect
			.poll(() => payloads.filter(({ n }) => n.startsWith('Map Open')).at(-1))
			.toMatchObject({ n: `Map Open ${view}`, p: { placement } });
	}
	expect(payloads.filter(({ n }) => n.startsWith('Map Open'))).toHaveLength(3);
});

test('opening a map from the Network page names the map and placement', async ({ page }) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	const network = `http://${host}:${port}/network?provider=stm&frameMode=`;
	const context = { locale: 'en', theme: 'dark', provider: 'stm', placement: 'network' };
	const sent = (name: string) => payloads.filter(({ n }) => n === name);

	await page.goto(network + 'record&recordFrom=2026-11-20&recordTo=2026-11-22');
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await page.getByRole('link', { name: mapEntryCopy.en.network.record.title, exact: true }).click();
	await expect.poll(() => sent('Map Open Record').map(({ p }) => p)).toEqual([context]);
	await expect(page).toHaveURL(/\/map\?.*frameMode=record/);
	expect(new URL(sent('Map Open Record')[0]!.u).pathname).toBe('/network');

	await page.goto(network + 'live');
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await page.getByRole('link', { name: mapEntryCopy.en.network.live.title, exact: true }).click();
	await expect.poll(() => sent('Map Open Live').map(({ p }) => p)).toEqual([context]);
	await expect(page).toHaveURL(/\/map\?.*frameMode=live/);
	expect(new URL(sent('Map Open Live')[0]!.u).pathname).toBe('/network');
});

test('toggling the theme sends one theme_switch event and updates subsequent pageviews', async ({
	page,
}) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	await page.goto(`http://${host}:${port}/privacy?provider=stm`);
	await expect.poll(() => payloads.filter(({ n }) => n === 'pageview').length).toBe(1);
	await drain(page, payloads, '__e2e-drain-theme-init__');
	expect(payloads.filter(({ n }) => n === 'theme_switch')).toHaveLength(0);

	const toggle = page.getByTestId('theme-toggle').filter({ visible: true }).first();
	if (!(await toggle.isVisible())) await openMenu(page);
	await page.getByTestId('theme-toggle').filter({ visible: true }).first().click();
	await expect.poll(() => payloads.filter(({ n }) => n === 'theme_switch').length).toBe(1);
	expect(payloads.find(({ n }) => n === 'theme_switch')?.p).toEqual({
		locale: 'en',
		theme: 'light',
		provider: 'stm',
	});
});

test('a missing page sends a 404 event with only its path', async ({ page }) => {
	const payloads = await capturePlausible(page);
	await captureBeacon(page);
	await page.goto(`http://${host}:${port}/no-such-page?q=12+Main+St`);
	await expect
		.poll(() => payloads.map(({ n }) => n))
		.toEqual(expect.arrayContaining(['pageview', '404']));
	const event = payloads.find(({ n }) => n === '404')!;
	expect(new URL(event.u).pathname).toBe('/no-such-page');
	expect(new URL(event.u).search).toBe('');
	expect(payloads.filter(({ n }) => n === '404')).toHaveLength(1);
});

for (const [name, other] of [
	['the local host', '127.0.0.1'],
	['the name Plausible knows the site by', plausibleSite],
])
	test(`${name} sends nothing`, async ({ page }) => {
		const payloads = await capturePlausible(page);
		const beacon = await captureBeacon(page);
		await page.goto(`http://${other}:${port}/?utm_source=e2e&q=12+Main+St`);
		const menu = await openMenu(page);
		await menu
			.getByRole('link', {
				name: SURFACE_NAV.find(({ href }) => href === '/lines')!.label.en,
				exact: true,
			})
			.click();
		await expect(page).toHaveURL((url) => url.pathname === '/lines');
		await drain(page, payloads, '__e2e-drain__');
		expect(payloads.filter(({ n }) => n !== '__e2e-drain__')).toEqual([]);
		expect(beacon).toEqual([]);
	});
