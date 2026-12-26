import { readFileSync } from 'node:fs';
import { expect, test, type Locator } from '@playwright/test';
import { copy as mapCopy } from '../src/lib/features/map/map.copy';
import { DEFAULT_LOCALE, PUBLISHED_LOCALES } from '../src/lib/i18n/config';
import { waitForMapReady } from './map-frame-controls';

for (const locale of PUBLISHED_LOCALES)
	test(`${locale}: map credits clear the visible controls and stay inside the viewport`, async ({
		page,
	}) => {
		await page.goto((locale === DEFAULT_LOCALE ? '' : `/${locale}`) + '/map');
		await waitForMapReady(page);
		const attribution = page.getByRole('button', {
			name: mapCopy[locale].attributionToggle,
			exact: true,
		});
		const shell = page.locator('[data-slot="map-credit-shell"]');
		const camera = page.locator('.map-camera-actions');
		const chrome = page.locator('[data-slot="app-frame-chrome"]');
		const compact = page.viewportSize()!.width < 1024;
		const lowerChrome = compact ? page.locator('[data-slot="map-mobile-peek"]') : camera;
		await expect(page.locator('[data-slot="map-source-footer"]')).toHaveCount(0);
		await expect(page.locator('[data-slot="map-mobile-credit"]')).toHaveCount(0);
		await expect(attribution).toBeVisible();
		await expect(lowerChrome).toBeVisible();
		await expect(camera).toBeVisible();
		for (const expanded of [false, true]) {
			if (expanded) {
				await attribution.click();
				await expect(attribution).toHaveAttribute('aria-expanded', 'true');
				await expect(page.locator('[data-slot="map-credit-panel"]')).toBeVisible();
			}
			await expect
				.poll(async () => {
					const credit = (await shell.boundingBox())!;
					const navigation = (await camera.boundingBox())!;
					const lower = (await lowerChrome.boundingBox())!;
					const header = (await chrome.boundingBox())!;
					const clearsNav =
						credit.x >= navigation.x + navigation.width - 1 ||
						credit.x + credit.width <= navigation.x + 1 ||
						credit.y >= navigation.y + navigation.height - 1 ||
						credit.y + credit.height <= navigation.y + 1;
					return (
						credit.y + credit.height <= lower.y + 1 &&
						credit.y >= header.y + header.height - 1 &&
						credit.x >= 0 &&
						clearsNav
					);
				})
				.toBe(true);
		}
		await attribution.focus();
		await attribution.press('Enter');
		await expect(attribution).toHaveAttribute('aria-expanded', 'false');
		await expect(attribution).toBeFocused();
	});

const departures = JSON.parse(readFileSync(new URL('./departures.json', import.meta.url), 'utf8'));
const stop = Object.keys(departures.stops)[0]!;

test.use({ bypassCSP: true });

test.beforeEach(async ({ page }) => {
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

test("a metric's defining SQL is a named, keyboard-reachable region", async ({ page }) => {
	await page.goto('/metrics/archive');
	const sqlCards = '[data-slot="typed-info-card"][data-kind="code"]';
	const region = page.locator(sqlCards).first().getByRole('region');
	await expect(region).toBeVisible();
	await expect(region).toHaveAccessibleName(/\S/);
	await region.focus();
	await expect(region).toBeFocused();
	await expect(region).toContainText(/SELECT/i);
	const colors = await region.evaluate(
		(pre) =>
			new Set(Array.from(pre.querySelectorAll('span'), (span) => getComputedStyle(span).color))
				.size,
	);
	expect(colors, 'the SQL is syntax-colored').toBeGreaterThan(1);
});

test('the Stop Record header clears the frame and gives its back link a full target', async ({
	page,
}) => {
	await page.goto('/stop/' + stop);
	const main = page.getByRole('main');
	const link = main.getByRole('link', { name: 'All stops', exact: true });
	const title = main.getByRole('heading', { level: 1 });
	await expect(link).toBeVisible();
	await expect(title).toBeVisible();
	await expect(main.locator('[data-slot="screen-title"] .stop-code')).toBeVisible();
	await expect(main.locator('[data-slot="article-header"] canvas')).toHaveCount(0);
	await page.evaluate(() => document.fonts.ready);
	const chrome = (await page.locator('[data-slot="app-frame-header"]').boundingBox())!;
	const back = (await link.boundingBox())!;
	const heading = (await title.boundingBox())!;
	expect(back.y).toBeGreaterThanOrEqual(chrome.y + chrome.height);
	expect(heading.y).toBeGreaterThanOrEqual(chrome.y + chrome.height);
	const overlaps =
		back.x < heading.x + heading.width &&
		heading.x < back.x + back.width &&
		back.y < heading.y + heading.height &&
		heading.y < back.y + back.height;
	expect(overlaps).toBe(false);
	expect(back.height).toBeGreaterThanOrEqual(44);
});

test('Record listings keep the title, answer and results before the page edge', async ({
	page,
}) => {
	for (const [path, title] of [
		['/lines', 'Lines'],
		['/stops', 'Stops'],
		['/vehicles', 'Vehicles'],
	] as const) {
		await page.goto(`${path}?provider=stm`);
		const screen = page.getByRole('main').locator('[data-record-screen]');
		const groups = screen.locator('[data-record-group]');
		const firstGroup = groups.first();
		const heading = firstGroup.getByRole('heading', { level: 1, name: title, exact: true });
		await expect(heading).toBeVisible();
		await expect(firstGroup).toHaveCSS('border-top-width', '0px');
		await expect(groups.nth(1)).toHaveCSS('border-top-width', '1px');
		await expect(groups.nth(1)).toHaveCSS('border-top-style', 'solid');
		const order = await screen.evaluate((element) => {
			const title = element.querySelector('h1')!;
			const [, nextSection] = element.querySelectorAll('[data-record-group]');
			const answer = element.querySelector('[data-slot="screen-answer"]')!;
			const precedes = (first: Element, second: Element) =>
				Boolean(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING);
			const listing = element.querySelector('[data-slot="record-card"]')!;
			const section = title.closest('[data-page-section-edges]');
			return (
				!!section &&
				section.contains(answer) &&
				section.contains(listing) &&
				precedes(title, answer) &&
				precedes(answer, listing) &&
				!!nextSection &&
				precedes(listing, nextSection)
			);
		});
		expect(order).toBe(true);
		await expect(screen.locator('[data-slot="blueprint-listing-art"]')).toHaveCount(0);
	}
});

test(
	'non-marketing cards keep a neutral border on hover while How we measure keeps its brand hover border and yellow selection applies',
	{ tag: '@theme' },
	async ({ page }) => {
		const resolveTokenColor = async (token: string, selector = 'body') =>
			page.evaluate(
				({ token, selector }) => {
					const host = document.querySelector(selector) ?? document.body;
					const probe = document.createElement('div');
					probe.style.borderColor = `var(${token})`;
					probe.style.backgroundColor = `var(${token})`;
					host.append(probe);
					const { borderTopColor } = getComputedStyle(probe);
					probe.remove();
					return borderTopColor;
				},
				{ token, selector },
			);

		const settleAnimations = (card: Locator) =>
			card.evaluate((element) => {
				void getComputedStyle(element).borderTopColor;
				for (const animation of element.getAnimations()) animation.finish();
			});

		await page.goto('/?provider=stm');
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		const interactiveCard = page
			.getByRole('main')
			.locator('[data-slot="card"][data-interactive="true"]')
			.first();
		await expect(interactiveCard).toBeVisible();
		const neutralBorder = await resolveTokenColor('--border');
		const accentYellow = await resolveTokenColor('--accent');

		await interactiveCard.hover();
		await settleAnimations(interactiveCard);
		await expect(interactiveCard).toHaveCSS('border-top-color', neutralBorder);
		await expect(interactiveCard).toHaveCSS('outline-style', 'none');

		const cardLink = interactiveCard.locator('a[href]').first();
		await expect(cardLink).toBeVisible();
		await page.keyboard.press('Home');
		await cardLink.focus();
		await expect(cardLink).toBeFocused();
		const focusRing = await cardLink.evaluate((element) => {
			const style = getComputedStyle(element);
			return {
				visible: element.matches(':focus-visible'),
				outlineStyle: style.outlineStyle,
				outlineWidth: parseFloat(style.outlineWidth),
			};
		});
		expect(focusRing.visible).toBe(true);
		expect(focusRing.outlineStyle).toBe('solid');
		expect(focusRing.outlineWidth).toBeGreaterThanOrEqual(2);

		const selectionStyle = await page.evaluate(() => {
			const style = getComputedStyle(document.body, '::selection');
			return { backgroundColor: style.backgroundColor, color: style.color };
		});
		expect(selectionStyle).toEqual({
			backgroundColor: accentYellow,
			color: 'rgb(0, 0, 0)',
		});

		await page.goto(
			'/network?provider=stm&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
		);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		const networkCard = page
			.getByRole('main')
			.locator('[data-slot="card"][data-interactive="true"]')
			.first();
		await expect(networkCard).toBeVisible();
		await networkCard.hover();
		await settleAnimations(networkCard);
		await expect(networkCard).toHaveCSS('border-top-color', neutralBorder);
		await expect(networkCard).toHaveCSS('outline-style', 'none');

		await page.goto('/metrics/archive?provider=stm');
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		const archiveSectionCard = page
			.getByRole('main')
			.locator('[data-slot="card"].section-card')
			.first();
		const archiveHeader = archiveSectionCard.locator('.section-header').first();
		await expect(archiveHeader).toBeVisible();
		await archiveHeader.hover();
		await settleAnimations(archiveSectionCard);
		await expect(archiveSectionCard).toHaveCSS('border-top-color', neutralBorder);

		await page.goto('/metrics?provider=stm');
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		const marketingCard = page
			.getByRole('main')
			.locator(
				'[data-family="marketing"] .sections-column > section [data-slot="card"].section-card:has([data-slot="collapsible-trigger"])',
			)
			.first();
		const marketingHeader = marketingCard.locator('.section-header').first();
		await expect(marketingHeader).toBeVisible();
		const primaryColor = await resolveTokenColor('--primary', '[data-family="marketing"]');
		const marketingRestBorder = await marketingCard.evaluate(
			(element) => getComputedStyle(element).borderTopColor,
		);
		expect(marketingRestBorder).not.toBe(neutralBorder);

		await marketingHeader.hover();
		await settleAnimations(marketingCard);
		await expect(marketingCard).toHaveCSS('border-top-color', primaryColor);
	},
);
