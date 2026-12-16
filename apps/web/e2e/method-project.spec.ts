import { expect, test } from '@playwright/test';
import { methodCopy } from '../src/lib/features/record/methodCatalog.copy';
import { doubleText } from './layout-helpers';

for (const locale of ['en', 'fr'] as const) {
	test(`How we measure uses the project frame, numbered cards and At a glance rail in ${locale}`, async ({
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
				has: page.locator('#method-overview'),
			});
			await expect(opening).toBeVisible();
			await expect(opening).toContainText(copy.intro);
			for (const paragraph of copy.overview.paragraphs) {
				await expect(opening).toContainText(paragraph);
			}

			// Every main card in the center column is substantive (no orphan stub cards).
			const measuresCard = main
				.locator('#method-heading')
				.locator('xpath=ancestor::*[@data-slot="card"][1]');
			await expect(measuresCard.locator('#on_time')).toBeVisible();
			const moreCard = main
				.locator('#more-methods')
				.locator('xpath=ancestor::*[@data-slot="card"][1]');
			await expect(moreCard.locator('#fixture_delay')).toBeVisible();

			// Static reading and rail cards never carry interactive hover lift or record-group dividers.
			await expect(main.locator('[data-slot="card"][data-interactive]')).toHaveCount(0);
			await expect(main.locator('[data-record-group]')).toHaveCount(0);

			// Center numbered badges match 01..08.
			const centerBadges = main.locator(
				'[data-slot="detail-shell-center"] .section-block [data-slot="badge"]',
			);
			await expect(centerBadges).toHaveText(['01', '02', '03', '04', '05', '06', '07', '08']);

			// Exactly one visible At a glance heading at every viewport.
			const visibleGlanceHeadings = main
				.getByRole('heading', { name: copy.glance.title, exact: true })
				.filter({ visible: true });
			await expect(visibleGlanceHeadings).toHaveCount(1);

			const inlineGlance = main.locator(
				'[data-slot="detail-shell-center"] .method-glance [data-slot="card"].section-card',
			);
			const firstCard = width >= 1280 ? opening : inlineGlance;
			const band = (await header.boundingBox())!;
			const card = (await firstCard.boundingBox())!;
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
				const leftCards = main.locator(
					'[data-slot="detail-shell-left"] [data-slot="card"].section-card',
				);
				const rightCard = main.locator(
					'[data-slot="detail-shell-right"] .method-glance [data-slot="card"].section-card',
				);
				await expect(leftCards).toHaveCount(2);
				await expect(leftCards.first()).toBeVisible();
				await expect(leftCards.first().locator('.toc-badge')).toHaveText([
					'01',
					'02',
					'03',
					'04',
					'05',
					'06',
					'07',
					'08',
				]);
				await expect(rightCard).toBeVisible();
				await expect(rightCard).toContainText(copy.glance.onTimeValue);
				await expect(rightCard).toContainText(
					locale === 'fr' ? '100 passages, 20 trajets' : '100 stop arrivals, 20 trips',
				);
				await expect(
					rightCard.getByRole('link', { name: copy.downloadPage, exact: true }),
				).toBeVisible();
				await expect(
					rightCard.getByRole('link', { name: copy.glance.dataHealth, exact: true }),
				).toBeVisible();
			} else {
				await expect(page.getByTestId('toc-pill')).toBeVisible();
				await expect(inlineGlance).toBeVisible();
				await expect(inlineGlance).toContainText(copy.glance.onTimeValue);
			}
		}

		// At 200% enlarged text, At a glance stays visible once without duplicating headings.
		await page.setViewportSize({ width: 1280, height: 800 });
		await doubleText(page);
		const main = page.getByRole('main');
		await expect(
			main.getByRole('heading', { name: copy.glance.title, exact: true }).filter({ visible: true }),
		).toHaveCount(1);

		await info.attach('project-masthead', {
			body: JSON.stringify(measurements),
			contentType: 'application/json',
		});
	});
}
