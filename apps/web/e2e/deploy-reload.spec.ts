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
