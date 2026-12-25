import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { streamingLayoutTest as test } from './layout-test';
import { localizeHref } from '../src/lib/i18n/routing';
import { waitForFrameClearance } from './layout-helpers';
import { dailyMessageHold } from './daily-message-hold';

for (const locale of ['en', 'fr'] as const)
	test(
		locale + ' Daily report keeps its header and first reading still while messages stream',
		async ({ page, request, browserName, colorScheme }) => {
			const city = 'stm';
			const variant = (browserName === 'webkit' ? 2 : 0) + (colorScheme === 'dark' ? 1 : 0);
			const end = '2026-11-' + [18, 19, 21, 22][variant];
			const hold = dailyMessageHold(request);
			const first = page.locator('#punctuality');
			const message = page.locator('#messages');
			const frame = () =>
				page.locator('main h1').evaluate((heading) => ({
					header: heading.getBoundingClientRect().top,
					first: document.querySelector('#punctuality')!.getBoundingClientRect().top,
				}));
			try {
				await page.setExtraHTTPHeaders(hold.headers);
				for (const width of [320, 390, 768, 1280]) {
					expect((await hold.start()).status()).toBe(204);
					await page.setViewportSize({ width, height: 900 });
					await page.goto(
						localizeHref('/receipt', locale, city) + '&recordFrom=2026-11-18&recordTo=' + end,
						{ waitUntil: 'commit' },
					);
					await expect(first.getByText(/80[.,]0\s?%/u).first()).toBeVisible();
					await expect
						.poll(() =>
							page.evaluate(() => [...document.fonts].some((font) => font.status === 'loading')),
						)
						.toBe(false);
					await expect(
						message.getByText(
							locale === 'fr'
								? 'Non suivi\u00a0: transitstats.ca n’a aucune archive des avis de la STM pour ces dates.'
								: 'Not tracked: transitstats.ca has no record of STM’s notices for these dates.',
						),
					).toHaveCount(0);
					const before = await frame();
					if (width === 1280) {
						await expect(page.locator('[data-testid="nav-pill"].nav-hydrated')).toBeVisible();
						const menu = page.getByTestId('nav-menu-toggle');
						await menu.click();
						await expect(menu).toHaveAttribute('aria-expanded', 'true');
						await page.keyboard.press('Escape');
						await expect(menu).toHaveAttribute('aria-expanded', 'false');
						await expect(menu).toBeFocused();
					}
					expect((await hold.release()).status()).toBe(204);
					await expect(
						message.getByText(
							locale === 'fr'
								? 'Non suivi\u00a0: transitstats.ca n’a aucune archive des avis de la STM pour ces dates.'
								: 'Not tracked: transitstats.ca has no record of STM’s notices for these dates.',
						),
					).toBeVisible();
					await waitForFrameClearance(page);
					expect(await frame(), width + 'px').toEqual(before);
				}
			} finally {
				await hold.release();
			}
		},
	);

test('waiting skeleton runs directional shimmer and halts under reduced motion and forced colors', async ({
	page,
	request,
	browserName,
}) => {
	const hold = dailyMessageHold(request);
	try {
		await page.setExtraHTTPHeaders(hold.headers);
		expect((await hold.start()).status()).toBe(204);
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await page.goto(
			localizeHref('/receipt', 'en', 'stm') + '&recordFrom=2026-11-18&recordTo=2026-11-23',
			{ waitUntil: 'commit' },
		);
		const skeleton = page.locator('#messages [data-slot="skeleton"]').first();
		await expect(skeleton).toBeVisible();
		await expect
			.poll(() => skeleton.evaluate((el) => getComputedStyle(el).animationName))
			.toBe('transit-skeleton-shimmer');

		await page.emulateMedia({ reducedMotion: 'reduce' });
		await expect
			.poll(() => skeleton.evaluate((el) => getComputedStyle(el).animationName))
			.toBe('none');

		if (browserName === 'chromium') {
			await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' });
			await expect
				.poll(() => skeleton.evaluate((el) => getComputedStyle(el).animationName))
				.toBe('none');
		}
	} finally {
		await hold.release();
	}
});

test('waiting answer skeleton stays within the viewport across phone, tablet and desktop widths', async ({
	page,
	request,
}) => {
	const port = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
	const fixture = `line-answer-waiting:${randomUUID()}:measure`;
	const endpoint = (action: 'hold' | 'release') =>
		`http://127.0.0.1:${port}/__overview/${action}?fixture=${encodeURIComponent(fixture)}`;
	expect((await request.post(endpoint('hold'))).status()).toBe(204);
	try {
		await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
		await page.setViewportSize({ width: 412, height: 915 });
		await page.goto(
			localizeHref(
				'/lines/24?frameMode=record&period=7-days&recordFrom=2026-11-08&recordTo=2026-11-14',
				'en',
				'stm',
			),
			{ waitUntil: 'commit' },
		);
		const answer = page.locator('#punctuality [data-waiting-shape="answer"]');
		await expect(answer).toBeVisible();
		for (const width of [320, 390, 412, 480, 568, 768, 1280]) {
			await page.setViewportSize({ width, height: 915 });
			const geometry = await answer.evaluate((node) => {
				const stamp = node.querySelector('.answer-stamp')!.getBoundingClientRect();
				const evidence = node.querySelector('.answer-evidence')!.getBoundingClientRect();
				const maxRight = Math.max(
					...[
						...node.querySelectorAll('[data-slot="skeleton"], [data-slot="record-pending-words"]'),
					].map((el) => el.getBoundingClientRect().right),
				);
				return {
					innerWidth: window.innerWidth,
					scrollWidth: document.documentElement.scrollWidth,
					maxRight,
					stampBottom: stamp.bottom,
					evidenceTop: evidence.top,
				};
			});
			expect(geometry.scrollWidth, `${width}px page scrollWidth`).toBeLessThanOrEqual(
				geometry.innerWidth,
			);
			expect(geometry.maxRight, `${width}px answer skeleton right edge`).toBeLessThanOrEqual(
				geometry.innerWidth + 0.5,
			);
			if (width <= 480) {
				expect(
					geometry.evidenceTop,
					`${width}px evidence wraps under stamp`,
				).toBeGreaterThanOrEqual(geometry.stampBottom - 1);
			}
		}
	} finally {
		await request.post(endpoint('release'));
	}
});
