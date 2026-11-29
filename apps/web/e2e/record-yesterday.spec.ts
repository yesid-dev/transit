import { expect, test } from '@playwright/test';
import { closeCompactFrameControls, customDatesPanel, openFrameControls } from './frame-controls';
import { frameCopy } from '../src/lib/components/shell/frameCopy';

const cases = [
	{ screen: '/', city: 'stm', locale: 'en', width: 1440, theme: 'light' },
	{ screen: '/network', city: 'stm', locale: 'fr', width: 1440, theme: 'dark' },
	{ screen: '/lines', city: 'octranspo', locale: 'en', width: 390, theme: 'light' },
	{ screen: '/lines/51', city: 'stm', locale: 'fr', width: 390, theme: 'dark' },
	// A desktop title row is nowrap: the notice must never squeeze the title beside it.
	{ screen: '/lines/51', city: 'stm', locale: 'en', width: 1440, theme: 'light' },
	{ screen: '/lines/51', city: 'stm', locale: 'fr', width: 1440, theme: 'dark' },
] as const;

test.describe('custom Record dates', () => {
	for (const { city, locale, width, theme } of cases.slice(0, 4)) {
		test(`selects an October day and blocks an unpublished day in ${locale} at ${width}px`, async ({
			page,
			browserName,
		}, info) => {
			test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
			const copy = frameCopy[locale];
			const fr = locale === 'fr';
			await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
			await page.emulateMedia({ colorScheme: theme });
			await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
			await page.setExtraHTTPHeaders({ 'x-transit-fixture-scope': 'record-yesterday' });
			await page.clock.setFixedTime(new Date('2026-11-27T05:05:00Z'));
			await page.goto(`${fr ? '/fr' : '/'}?provider=${city}&frameMode=record`);

			const controls = await openFrameControls(page, locale);
			await controls.getByRole('button', { name: copy.custom }).click();
			const picker = await customDatesPanel(page, locale);
			const from = picker.getByLabel(copy.from, { exact: true });
			const to = picker.getByLabel(copy.to, { exact: true });
			const apply = picker.getByRole('button', { name: copy.apply });
			await expect(from).toHaveAttribute('min', '2026-10-13');
			await expect(to).toHaveAttribute('max', '2026-11-25');
			await from.fill('2026-11-26');
			await to.fill('2026-11-26');
			await apply.click();
			await expect(from).toHaveAccessibleDescription(
				fr
					? 'Choisissez des dates entre le début du bilan et le 25 novembre 2026.'
					: 'Choose dates from the start of the record through 25 November 2026.',
			);
			await expect(page).not.toHaveURL(/recordFrom=2026-11-26/);

			await from.fill('2026-10-20');
			await to.fill('2026-10-20');
			await info.attach(`record-date-picker-${city}-${locale}-${width}-${theme}`, {
				body: await page.screenshot({ animations: 'disabled' }),
				contentType: 'image/png',
			});
			await apply.click();
			await expect(page).toHaveURL(/recordFrom=2026-10-20&recordTo=2026-10-20/);
			await expect(picker).toBeHidden();
			await closeCompactFrameControls(page, locale);
			await expect(
				page
					.getByRole('main')
					.getByText(fr ? 'Bilan · 20 oct. 2026' : 'Record · 20 Oct 2026', {
						exact: true,
					})
					.first(),
			).toBeVisible();
		});
	}
});

test.describe('unpublished Yesterday', () => {
	test.beforeEach(({ browserName }, info) => {
		test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
	});

	for (const { screen, city, locale, width, theme } of cases) {
		test(`${screen} shows the last built day in ${locale} at ${width}px`, async ({ page }) => {
			const fr = locale === 'fr';
			const prefix = fr ? '/fr' : '';
			const href = `${prefix}${screen}?provider=${city}&frameMode=record`;
			await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
			await page.emulateMedia({ colorScheme: theme });
			await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
			await page.setExtraHTTPHeaders({ 'x-transit-fixture-scope': 'record-yesterday' });
			await page.clock.setFixedTime(new Date('2026-11-27T05:05:00Z'));
			await page.goto(href + '&period=yesterday&recordFrom=2026-11-26&recordTo=2026-11-26');

			const main = page.getByRole('main');
			const notice = main.locator('[data-slot="record-start-notice"]');
			await expect(notice).toHaveCount(1);
			await expect(notice).toHaveText(
				fr
					? 'Le 26 novembre ne figure pas encore au bilan. Affichage du 25 novembre.'
					: '26 November is not in the record yet. Showing 25 November.',
			);
			await expect(
				main
					.getByText(fr ? 'Bilan · 25 nov. 2026' : 'Record · 25 Nov 2026', { exact: true })
					.first(),
			).toBeVisible();
			if (width >= 1280) {
				// The h1 keeps its width beside a notice, and the notice sits on its own row under it.
				const title = (await main.locator('h1').first().boundingBox())!;
				const note = (await notice.boundingBox())!;
				// Collapsed, it was 0 px wide and 864 px tall: one letter per line.
				expect(title.width).toBeGreaterThan(80);
				expect(title.height).toBeLessThan(80);
				expect(note.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
			}
			const rail = await openFrameControls(page, locale);
			await expect(
				rail.getByRole('radio', { name: fr ? 'Hier' : 'Yesterday', exact: true }),
			).toBeChecked();
			await expect(
				rail.getByText(fr ? /25 nov\. 2026 · 1 jour/ : /25 Nov 2026 · 1 day/),
			).toBeVisible();
			await closeCompactFrameControls(page, locale);
		});
	}
});
