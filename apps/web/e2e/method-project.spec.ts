import { expect, test } from '@playwright/test';
import { methodCopy } from '../src/lib/features/record/methodCatalog.copy';

for (const locale of ['en', 'fr'] as const) {
	test(`How we measure uses the project frame and rider cards in ${locale}`, async ({
		page,
	}, info) => {
		const copy = methodCopy[locale];
		const prefix = locale === 'fr' ? '/fr' : '';
		const measurements = [];
		for (const [width, height] of [
			[390, 844],
			[1280, 800],
			[1440, 900],
		] as const) {
			await page.setViewportSize({ width, height });
			const main = page.getByRole('main');
			const header = main.locator('[data-slot="article-header"]');
			const startup = '**/_app/immutable/entry/start.*.js';
			const { promise, resolve } = Promise.withResolvers<void>();
			await page.route(startup, async (route) => {
				await promise;
				await route.continue();
			});
			let before: number;
			try {
				await page.goto(
					`${prefix}/metrics?provider=stm&frameMode=record&period=12-months&recordFrom=2026-10-13&recordTo=2026-11-27`,
					{ waitUntil: 'commit' },
				);
				await expect(header).toBeVisible();
				await page.evaluate(() => document.fonts.ready);
				await expect(page.locator('html[data-hydrated]')).toHaveCount(0);
				before = (await header.boundingBox())!.y;
				expect(Math.abs(before), `${width}px server masthead`).toBeLessThanOrEqual(1);
			} finally {
				resolve();
			}
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			await page.unroute(startup);
			await page.evaluate(() => document.fonts.ready);
			const opening = main.locator('[data-slot="card"]').filter({
				has: page.getByRole('heading', { name: copy.project.seeing.title, exact: true }),
			});
			await expect(opening.getByRole('heading', { name: copy.project.counting })).toBeVisible();
			await expect(
				opening.getByRole('heading', { name: copy.project.matters.title }),
			).toBeVisible();
			await expect(opening).toContainText(copy.intro);
			await expect(main.getByRole('heading', { name: copy.project.evidence.title })).toBeVisible();
			await expect(
				main.locator('#on_time').locator('xpath=ancestor::*[@data-slot="card"][1]'),
			).toBeVisible();
			const band = (await header.boundingBox())!;
			const card = (await opening.boundingBox())!;
			measurements.push({
				width,
				height,
				before,
				hydrated: band.y,
				cardGap: card.y - band.y - band.height,
			});
			expect(Math.abs(band.y), `${width}px flush masthead`).toBeLessThanOrEqual(1);
			expect(card.y - band.y - band.height, `${width}px opening card gap`).toBeGreaterThan(0);
			expect(card.y - band.y - band.height, `${width}px opening card gap`).toBeLessThanOrEqual(44);
			if (width >= 1280) {
				await expect(
					main.locator('[data-slot="detail-shell-left"] [data-slot="card"]'),
				).toBeVisible();
				await expect(
					main.locator('[data-slot="detail-shell-right"] [data-slot="card"]'),
				).toBeVisible();
			} else await expect(page.getByTestId('toc-pill')).toBeVisible();
		}
		await info.attach('project-masthead', {
			body: JSON.stringify(measurements),
			contentType: 'application/json',
		});
	});
}
