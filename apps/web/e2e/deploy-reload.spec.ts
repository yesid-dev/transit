import { expect, test } from '@playwright/test';
import { VERSION_POLL_INTERVAL_MS } from '../src/lib/pwa/appVersion';

test('offers reload when version polling detects a deployment in an open tab', async ({ page }) => {
	await page.clock.install();
	await page.goto('/privacy');
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	const notice = page.locator('#app-reload-notice');
	await expect(notice).toBeHidden();
	await page.route('**/_app/version.json*', (route) =>
		route.fulfill({ json: { version: 'new-deployment' } }),
	);
	await page.clock.fastForward(VERSION_POLL_INTERVAL_MS);
	await expect(notice).toContainText('A newer version is available.');
	await expect(notice.getByRole('button', { name: 'Reload' })).toBeVisible();
});

test('offers a French reload when the initial application chunk is unavailable', async ({
	page,
}) => {
	const starter = /\/_app\/immutable\/entry\/start\.[^/]+\.js$/u;
	const manifest = '**/_app/version.json*';
	await page.route(starter, (route) => route.abort());
	await page.route(manifest, (route) => route.fulfill({ json: { version: 'new-deployment' } }));
	await page.goto('/fr/privacy');
	const notice = page.locator('#app-reload-notice');
	await expect(notice).toContainText('Une nouvelle version est disponible.');
	await page.unroute(starter);
	await page.unroute(manifest);
	await notice.getByRole('button', { name: 'Recharger' }).click();
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page).toHaveURL(/\/fr\/privacy$/u);
	await expect(notice).toBeHidden();
});

test('centres the filled reload action beside the message or on its own row', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.route('**/_app/version.json*', (route) => route.fulfill({ status: 503 }));
	await page.goto('/privacy');
	await page.evaluate(() => window.dispatchEvent(new Event('vite:preloadError')));
	const notice = page.locator('#app-reload-notice');
	const message = notice.getByRole('status');
	const reload = notice.getByRole('button', { name: 'Reload' });
	await expect(message).toHaveText('This page could not load.');
	await expect(reload).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
	await expect(reload).toHaveCSS('text-decoration-line', 'none');
	// Font metrics affect when the two items fit on one line.
	await page.evaluate(() => document.fonts.ready.then(() => undefined));

	const boxes = async () => {
		const [frame, text, button] = await Promise.all([
			notice.boundingBox(),
			message.boundingBox(),
			reload.boundingBox(),
		]);
		if (!frame || !text || !button) throw new Error('The reload notice must be visible');
		return { frame, text, button };
	};
	const viewportCentre = () => page.evaluate(() => document.documentElement.clientWidth / 2);
	const wide = await boxes();
	expect(wide.button.height).toBeGreaterThanOrEqual(44);
	expect(wide.text.y + wide.text.height / 2).toBeCloseTo(wide.button.y + wide.button.height / 2, 0);
	expect((wide.text.x + wide.button.x + wide.button.width) / 2).toBeCloseTo(
		await viewportCentre(),
		0,
	);

	const expectStacked = async () => {
		const stacked = await boxes();
		const centre = await viewportCentre();
		expect(stacked.button.y).toBeGreaterThan(stacked.text.y + stacked.text.height);
		for (const { x, width } of Object.values(stacked)) {
			expect(x + width / 2).toBeCloseTo(centre, 0);
		}
	};
	await page.addStyleTag({ content: 'html { font-size: 200% }' });
	await expectStacked();
	await page.addStyleTag({ content: 'html { font-size: 100% }' });
	await page.setViewportSize({ width: 320, height: 640 });
	await expectStacked();
});

test('reloads the destination in onNavigate when the first page-data response reveals a new deploy', async ({
	page,
}) => {
	let dataRequests = 0;
	let destinationDocumentLoads = 0;

	await page.route('**/__data.json*', async (route) => {
		dataRequests += 1;
		const real = await route.fetch();
		return route.fulfill({
			response: real,
			headers: { ...real.headers(), 'x-sveltekit-version': 'new-deployment' },
		});
	});
	await page.route('**/lines/24*', async (route) => {
		if (route.request().resourceType() === 'document') {
			destinationDocumentLoads += 1;
			// Hold the reloaded document briefly so the old tab would visibly draw the new
			// Worker's /lines/24 page if onNavigate had not blocked rendering.
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		return route.continue();
	});

	await page.goto('/lines?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14');
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.evaluate(() => {
		(window as unknown as { __deployMarker?: string }).__deployMarker = 'old-tab';
		const recordDestinationDraw = () => {
			if ((document.querySelector('h1')?.textContent ?? '').includes('Sherbrooke')) {
				sessionStorage.setItem('__old_tab_drew_destination', '1');
			}
		};
		recordDestinationDraw();
		new MutationObserver(recordDestinationDraw).observe(document.documentElement, {
			childList: true,
			subtree: true,
			characterData: true,
		});
	});

	const lineLink = page.locator('#line-performance a[href*="/lines/24"]').first();
	await expect(lineLink).toBeVisible();
	// Keyboard Enter skips tap preload so updated.current is still false in beforeNavigate
	// and flips only when the __data.json response arrives, exercising onNavigate.
	const reloaded = page.waitForEvent('load');
	await lineLink.focus();
	await page.keyboard.press('Enter');
	await reloaded;

	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	await expect(page.locator('[data-slot="error-page"]')).toHaveCount(0);
	expect(dataRequests).toBe(1);
	expect(destinationDocumentLoads).toBe(1);
	expect(
		await page.evaluate(() => (window as unknown as { __deployMarker?: string }).__deployMarker),
	).toBeUndefined();
	expect(
		await page.evaluate(() => sessionStorage.getItem('__old_tab_drew_destination')),
	).toBeNull();
});

test('reloads a fragment destination in onNavigate when the first page-data response reveals a new deploy', async ({
	page,
}) => {
	let dataRequests = 0;
	let destinationDocumentLoads = 0;

	await page.route('**/__data.json*', async (route) => {
		dataRequests += 1;
		const real = await route.fetch();
		return route.fulfill({
			response: real,
			headers: { ...real.headers(), 'x-sveltekit-version': 'new-deployment' },
		});
	});
	await page.route('**/metrics*', async (route) => {
		if (route.request().resourceType() === 'document') {
			destinationDocumentLoads += 1;
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
		return route.continue();
	});

	await page.goto('/lines?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14');
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.evaluate(() => {
		(window as unknown as { __deployMarker?: string }).__deployMarker = 'old-tab';
		const recordDestinationDraw = () => {
			if (document.getElementById('about-transit')) {
				sessionStorage.setItem('__old_tab_drew_destination', '1');
			}
		};
		recordDestinationDraw();
		new MutationObserver(recordDestinationDraw).observe(document.documentElement, {
			childList: true,
			subtree: true,
		});
	});

	const aboutLink = page.locator('a[href*="/metrics"][href*="#about-transit"]').first();
	await expect(aboutLink).toBeVisible();
	const reloaded = page.waitForEvent('load');
	await aboutLink.focus();
	await page.keyboard.press('Enter');
	await reloaded;

	await expect(page).toHaveURL(/\/metrics(?:\?.*)?#about-transit$/);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page.locator('#about-transit')).toBeVisible();
	await expect(page.locator('[data-slot="error-page"]')).toHaveCount(0);
	expect(dataRequests).toBe(1);
	expect(destinationDocumentLoads).toBe(1);
	expect(
		await page.evaluate(() => (window as unknown as { __deployMarker?: string }).__deployMarker),
	).toBeUndefined();
	expect(
		await page.evaluate(() => sessionStorage.getItem('__old_tab_drew_destination')),
	).toBeNull();
});

test('keeps browser history aligned when Back and Forward reload after a new deploy', async ({
	page,
}) => {
	const linesUrl = '/lines?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14';
	const triggerNewVersion = async () => {
		const versionRoute = '**/_app/version.json*';
		await page.route(versionRoute, (route) =>
			route.fulfill({ json: { version: 'new-deployment' } }),
		);
		await page.evaluate(() => window.dispatchEvent(new Event('focus')));
		await expect(page.locator('#app-reload-notice')).toBeVisible();
		await page.unroute(versionRoute);
	};

	// Back from the middle of a three-entry history keeps both Back and Forward intact.
	await page.goto(linesUrl);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.locator('#line-performance a[href*="/lines/24"]').first().click();
	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	await page.locator('footer a[href*="/stops"]').first().click();
	await expect(page).toHaveURL(/\/stops(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Stops');

	await page.goBack();
	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	// The address changes first. A deploy found before the page is drawn reloads this step instead of the next one.
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	const backHistoryLength = await page.evaluate(() => history.length);
	await page.evaluate(() => {
		(window as unknown as { __deployMarker?: string }).__deployMarker = 'old-tab';
	});
	await triggerNewVersion();

	const backReloaded = page.waitForEvent('load');
	await page.goBack();
	await backReloaded;
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page).toHaveURL(/\/lines(?:\?|$)/);
	expect(
		await page.evaluate(() => (window as unknown as { __deployMarker?: string }).__deployMarker),
	).toBeUndefined();
	expect(await page.evaluate(() => history.length)).toBe(backHistoryLength);

	await page.goForward();
	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await page.goForward();
	await expect(page).toHaveURL(/\/stops(?:\?|$)/);

	// Forward after a new deploy also reloads in place and keeps Back pointing to the previous page.
	await page.goto(linesUrl);
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await page.locator('#line-performance a[href*="/lines/24"]').first().click();
	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Sherbrooke');
	await page.goBack();
	await expect(page).toHaveURL(/\/lines(?:\?|$)/);
	await expect(page.getByRole('heading', { level: 1 })).toContainText('Lines');
	const forwardHistoryLength = await page.evaluate(() => history.length);
	await page.evaluate(() => {
		(window as unknown as { __deployMarker?: string }).__deployMarker = 'old-tab';
	});
	await triggerNewVersion();

	const forwardReloaded = page.waitForEvent('load');
	await page.goForward();
	await forwardReloaded;
	await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
	await expect(page).toHaveURL(/\/lines\/24(?:\?|$)/);
	expect(
		await page.evaluate(() => (window as unknown as { __deployMarker?: string }).__deployMarker),
	).toBeUndefined();
	expect(await page.evaluate(() => history.length)).toBe(forwardHistoryLength);

	await page.goBack();
	await expect(page).toHaveURL(/\/lines(?:\?|$)/);
});
