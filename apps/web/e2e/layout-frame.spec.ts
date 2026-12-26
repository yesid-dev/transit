import { expect, type Page } from '@playwright/test';
import { localizeHref } from '../src/lib/i18n/routing';
import { navPillCopy } from '../src/lib/i18n/messages';
import { test } from './layout-test';
import { focusRing, textDefects, waitForFrameClearance } from './layout-helpers';
import { openFrameControls } from './frame-controls';
import { closedCardHeaders } from './closed-rail-cards';
import { waitForMapReady } from './map-frame-controls';
import { frameCopy } from '../src/lib/components/shell/frameCopy';

const cities = {
	stm: {
		en: 'Source: Société de transport de Montréal (STM), CC BY 4.0.',
		fr: 'Source\u00a0: Société de transport de Montréal (STM), CC BY 4.0.',
	},
	octranspo: {
		en: 'Contains information licensed under the Open Government Licence – City of Ottawa.',
		fr: 'Contient de l’information visée par la Licence du gouvernement ouvert – Ville d’Ottawa.',
	},
};

const agencyByCity: Record<string, string> = { stm: 'STM', octranspo: 'OC Transpo' };
// French names the agency with the article its city declares: "la STM", "OC Transpo".
const frenchAgencyByCity: Record<string, string> = { stm: 'la STM', octranspo: 'OC Transpo' };
const taglines = {
	en: 'An independent public record of the transit service delivered. Not a trip planner.',
	fr: 'Un bilan public et indépendant du service de transport effectué. Pas un planificateur de trajets.',
};

async function open(page: Page, href: string) {
	await page.goto(href);
	await expect(page.locator('html[data-hydrated]')).toHaveCount(1);
}

for (const locale of ['en', 'fr'] as const) {
	const words = navPillCopy[locale];
	for (const width of [390, 1440]) {
		test(`${locale} View hints follow the selected mode at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			const copy = frameCopy[locale];
			for (const mode of ['live', 'record'] as const) {
				await open(page, localizeHref(`/vehicles?frameMode=${mode}`, locale, 'stm'));
				const controls = await openFrameControls(page, locale);
				const choice = controls.getByRole('group', { name: copy.view });
				await expect(choice.getByText(copy.viewHint[mode], { exact: true })).toHaveCount(1);
				await expect(
					choice.getByText(copy.viewHint[mode === 'live' ? 'record' : 'live'], { exact: true }),
				).toHaveCount(0);
			}
		});
	}
	test(`${locale} compact header reaches the city after the menu and clears the content`, async ({
		page,
		browserName,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await open(page, localizeHref('/lines', locale, 'stm'));
		const site = page.getByTestId('nav-pill');
		const menu = site.getByTestId('nav-menu-toggle');
		const city = site.getByRole('combobox', { name: words.network });
		await expect(city).toBeVisible();
		await expect(site.getByTestId('theme-toggle')).toBeVisible();
		await expect(site.getByTestId('language-toggle')).toBeVisible();
		expect((await page.getByRole('main').boundingBox())!.y).toBeLessThanOrEqual(140);
		// WebKit does not Tab between all native controls in its default keyboard mode.
		if (browserName === 'chromium') {
			await menu.focus();
			await page.keyboard.press('Tab');
			await expect(city).toBeFocused();
		}
	});

	test(`${locale} city select provides a 44px activation target`, async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await open(page, localizeHref('/lines', locale, 'stm'));
		const city = page.getByTestId('nav-pill').getByRole('combobox', { name: words.network });
		expect((await city.boundingBox())!.height).toBeGreaterThanOrEqual(44);
	});

	test(`${locale} from 1024 to 1279px the header keeps the page links and a search button`, async ({
		page,
	}) => {
		const current = { en: 'Lines', fr: 'Lignes' }[locale];
		for (const width of [1024, 1180, 1279, 1280]) {
			await page.setViewportSize({ width, height: 900 });
			await open(page, localizeHref('/lines', locale, 'stm'));
			await page.evaluate(() => document.fonts.ready);
			const pill = page.getByTestId('nav-pill');
			const links = pill.locator('.nav-links a:visible');
			await expect(links, `${width}px page links`).toHaveCount(4);
			await expect(pill.locator('.nav-links a[aria-current="page"]')).toHaveText(current);
			const button = pill.getByRole('button', { name: words.searchAria.all, exact: true });
			const field = pill.getByRole('combobox', { name: words.searchAria.all });
			if (width < 1280) {
				await expect(button).toBeVisible();
				await expect(field).toHaveCount(0);
			} else {
				await expect(button).toHaveCount(0);
				await expect(field).toBeVisible();
			}
			// The city stays in the pill's row, so the chrome keeps the 1280px height.
			const row = await pill.evaluate((nav) => {
				const top = (selector: string) =>
					Math.round(nav.querySelector(selector)!.getBoundingClientRect().top);
				return {
					theme: top('[data-testid="theme-toggle"]'),
					city: top('[data-slot="site-header-network"]'),
					below: nav.hasAttribute('data-network-below'),
				};
			});
			expect(row.below, `${width}px city below the pill`).toBe(false);
			expect(row.city).toBe(row.theme);
			const bounds = (await pill.boundingBox())!;
			expect(bounds.x).toBeGreaterThanOrEqual(0);
			expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
		}
	});

	test(`${locale} the compact search button and city fit at 1024px and 200% text`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1024, height: 900 });
		await open(page, localizeHref('/privacy', locale, 'stm'));
		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		await page.evaluate(() => document.fonts.ready);
		const pill = page.getByTestId('nav-pill');
		await expect(page.locator('[data-slot="app-frame"]')).toHaveAttribute(
			'data-rail-layout',
			'compact',
		);
		await expect(pill.getByRole('combobox', { name: words.searchAria.all })).toHaveCount(0);
		await expect(pill.getByRole('button', { name: words.searchAria.all })).toBeVisible();
		await expect(pill.getByRole('combobox', { name: words.network })).toBeVisible();
		const bounds = (await pill.boundingBox())!;
		expect(bounds.x).toBeGreaterThanOrEqual(0);
		expect(bounds.x + bounds.width).toBeLessThanOrEqual(1024);
	});

	test(`${locale} compact header keeps pill fixed, vacated band clickable, city reachable and fits at 200% text across 390, 768 and 1023px`, async ({
		page,
		browserName,
	}) => {
		for (const width of [390, 768, 1023]) {
			await page.setViewportSize({ width, height: 844 });
			await open(page, localizeHref('/privacy', locale, 'stm'));
			await waitForFrameClearance(page);
			const pill = page.getByTestId('nav-pill');
			const network = pill.locator('[data-slot="site-header-network"]');
			const search = pill.getByRole('button', { name: words.searchAria.all });
			const menu = pill.getByTestId('nav-menu-toggle');
			await expect(network).toBeVisible();
			const pillStart = (await pill.boundingBox())!;
			const networkStart = (await network.boundingBox())!;

			await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }));
			await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThanOrEqual(240);
			await expect(network).toHaveAttribute('data-network-hidden', 'true');
			await expect(network).toHaveCSS('opacity', '0');
			await expect(network).toHaveCSS('pointer-events', 'none');
			// The city row can leave the viewport before WebKit paints the sticky chrome.
			await page.evaluate(
				() =>
					new Promise<void>((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
					),
			);
			expect((await pill.boundingBox())!.y, `${locale} ${width}px sticky pill`).toBeCloseTo(
				pillStart.y,
				0,
			);

			const vacated = await page.evaluate(() => {
				const pr = document.querySelector('[data-testid="nav-pill"]')!.getBoundingClientRect();
				const hit = document.elementFromPoint(window.innerWidth / 2, pr.bottom + 24);
				return {
					hitInMain: Boolean(hit?.closest('main')),
					hitTag: hit ? `${hit.tagName}.${hit.className}` : null,
				};
			});
			expect(vacated.hitInMain, `${locale} ${width}px vacated hit: ${vacated.hitTag}`).toBe(true);

			// Search sheet opens and returns focus without losing scroll position.
			const searchBox = (await search.boundingBox())!;
			await page.mouse.click(searchBox.x + searchBox.width / 2, searchBox.y + searchBox.height / 2);
			await expect(page.getByRole('dialog')).toBeVisible();
			await page.keyboard.press('Escape');
			await expect(page.getByRole('dialog')).toHaveCount(0);
			await expect(search).toBeFocused();

			// Keyboard focus brings the scrolled network row back into view.
			if (browserName === 'chromium') {
				await menu.focus();
				await page.keyboard.press('Tab');
				const city = pill.getByRole('combobox', { name: words.network });
				await expect(city).toBeFocused();
				await expect
					.poll(async () => (await network.boundingBox())!.y)
					.toBeCloseTo(networkStart.y, 0);
			}

			// At 200% text the compact header and city picker fit within the viewport.
			await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
			await page.addStyleTag({ content: 'html { font-size: 200%; }' });
			await page.evaluate(() => document.fonts.ready);
			await expect(search).toBeVisible();
			await expect(network).toBeVisible();
			const zoomedPill = (await pill.boundingBox())!;
			expect(zoomedPill.x, `${locale} ${width}px 200% pill start`).toBeGreaterThanOrEqual(0);
			expect(
				zoomedPill.x + zoomedPill.width,
				`${locale} ${width}px 200% pill end`,
			).toBeLessThanOrEqual(width);
			expect(
				await page.evaluate(() => document.documentElement.scrollWidth),
				`${locale} ${width}px 200% page width`,
			).toBeLessThanOrEqual(width);
		}
	});

	for (const [city, licences] of Object.entries(cities)) {
		test(`${locale} ${city} credits the source and identifies the site as independent`, async ({
			page,
		}) => {
			const agency = agencyByCity[city];
			const disclaimer =
				locale === 'fr'
					? `Site non officiel, sans affiliation avec ${frenchAgencyByCity[city]}.`
					: `Unofficial website, not affiliated with ${agency}.`;
			for (const href of ['/', '/?frameMode=live']) {
				await open(page, localizeHref(href, locale, city));
				const footer = page.getByRole('contentinfo');
				await expect(footer.locator('[data-slot="footer-hazard-edge"]')).toBeVisible();
				await expect(footer.locator('[data-slot="source-credit"]')).toHaveText(licences[locale]);
				await expect(footer.locator('[data-slot="agency-disclaimer"]')).toHaveText(disclaimer);
			}
			await open(page, localizeHref('/map', locale, city));
			await expect(page.getByRole('contentinfo')).toHaveCount(0);
			const creditToggle = page.locator('[data-slot="map-credit-toggle"]');
			await expect(creditToggle).toBeVisible();
			await creditToggle.click();
			const creditPanel = page.locator('[data-slot="map-credit-panel"]');
			await expect(creditPanel).toBeVisible();
			await expect(creditPanel).toContainText(licences[locale]);
			await expect(creditPanel).toContainText(disclaimer);
			await open(page, localizeHref('/privacy', locale, city));
			const legal = page.getByTestId('footer');
			await expect(legal.locator('[data-slot="footer-hazard-edge"]')).toBeVisible();
			await expect(legal.getByText(taglines[locale], { exact: true })).toBeVisible();
			await expect(legal.locator('[data-slot="agency-disclaimer"]')).toHaveText(disclaimer);
			await expect(legal.locator('[data-slot="source-credit"]')).toHaveCount(0);
			await expect(legal).not.toContainText(licences[locale]);
		});
	}
}

test('the reading rail shares the content gutter and clears the header', async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 900 });
	await open(page, '/?provider=stm&frameMode=record');
	const frame = page.locator('[data-slot="app-frame"]');
	await expect(frame).toHaveAttribute('data-rail-layout', 'paired');
	for (const width of [1024, 1206, 1280, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		await waitForFrameClearance(page);
		const gaps = await frame.evaluate((element) => {
			const bounds = element.getBoundingClientRect();
			const rail = element.querySelector('[data-slot="surface-rail"]')!.getBoundingClientRect();
			const chrome = element
				.querySelector('[data-slot="app-frame-chrome"]')!
				.getBoundingClientRect();
			const evidence = element.querySelector('.app-frame-evidence:not(.surface-rail--mobile)');
			const evidenceVisible = evidence && getComputedStyle(evidence).display !== 'none';
			const surface = element.querySelector('main [data-slot="surface"]')!;
			return {
				start: rail.left - bounds.left,
				end: evidenceVisible
					? bounds.right - evidence.getBoundingClientRect().right
					: bounds.right -
						surface.getBoundingClientRect().right +
						parseFloat(getComputedStyle(surface).paddingInlineEnd),
				top: rail.top - chrome.bottom,
			};
		});
		expect(gaps.start, `inline gutter at ${width} px`).toBeCloseTo(gaps.end, 1);
		expect(gaps.top, `top gap at ${width} px`).toBeCloseTo(16, 1);
	}
});

for (const locale of ['en', 'fr'] as const) {
	test(`${locale} wide desktop keeps the center column aligned with the navbar pill on 3-column and 2-column pages`, async ({
		page,
	}) => {
		const routes = [
			['overview (3-col)', '/?provider=stm&frameMode=record'],
			['network (3-col)', '/network?provider=stm&frameMode=record'],
			['lines', '/lines?provider=stm&frameMode=record'],
			['receipt (2-col)', '/receipt?provider=stm&recordFrom=2026-11-18&recordTo=2026-11-20'],
		] as const;
		for (const width of [1440, 1920]) {
			await page.setViewportSize({ width, height: 900 });
			for (const [label, path] of routes) {
				await open(page, localizeHref(path, locale));
				await expect(page.getByRole('main').locator('[data-record-pending]')).toHaveCount(0);
				await waitForFrameClearance(page);
				const metrics = await page.evaluate(() => {
					const pill = document.querySelector('[data-testid="nav-pill"]')!.getBoundingClientRect();
					const main = document.querySelector('main#main')!.getBoundingClientRect();
					const controls = document
						.querySelector('.app-frame-controls-rail:not(.surface-rail--mobile)')!
						.getBoundingClientRect();
					const evidenceEl = document.querySelector(
						'.app-frame-evidence:not(.surface-rail--mobile)',
					);
					const evidence =
						evidenceEl && getComputedStyle(evidenceEl).display !== 'none'
							? evidenceEl.getBoundingClientRect()
							: null;
					return {
						pillCenter: pill.left + pill.width / 2,
						mainCenter: main.left + main.width / 2,
						controlsWidth: controls.width,
						evidenceWidth: evidence?.width ?? null,
					};
				});
				expect(
					Math.abs(metrics.mainCenter - metrics.pillCenter),
					`${locale} ${label} at ${width}px (main=${metrics.mainCenter}, pill=${metrics.pillCenter})`,
				).toBeLessThanOrEqual(2);
				const expectedRailWidth = width === 1440 ? 259.2 : 280;
				expect(
					Math.abs(metrics.controlsWidth - expectedRailWidth),
					`${locale} ${label} controls width at ${width}px (got ${metrics.controlsWidth})`,
				).toBeLessThanOrEqual(2);
				if (metrics.evidenceWidth !== null) {
					expect(
						Math.abs(metrics.controlsWidth - metrics.evidenceWidth),
						`${locale} ${label} symmetric rail widths at ${width}px`,
					).toBeLessThanOrEqual(1);
				}
				expect(
					await textDefects(page, '.app-frame-controls-rail:not(.surface-rail--mobile)'),
					`${locale} ${label} controls rail text at ${width}px`,
				).toEqual([]);
				if (metrics.evidenceWidth !== null) {
					expect(
						await textDefects(page, '.app-frame-evidence:not(.surface-rail--mobile)'),
						`${locale} ${label} evidence rail text at ${width}px`,
					).toEqual([]);
				}
			}
		}
	});
}

test('desktop controls keep their column and control changes retain focus and scroll', async ({
	page,
	browserName,
	request,
}) => {
	// Reproduce the post-midnight window without depending on the runner's date or time zone.
	await page.clock.setFixedTime(new Date('2026-11-27T05:05:00Z'));
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(
		page,
		'/?provider=stm&frameMode=record&period=7-days&recordFrom=2026-11-20&recordTo=2026-11-26',
	);
	await waitForFrameClearance(page);
	const rail = page.getByRole('complementary', { name: 'Controls', exact: true });
	expect(Math.abs((await rail.boundingBox())!.width - 259.2)).toBeLessThanOrEqual(2);
	const bodyFont = await page.locator('body').evaluate((node) => getComputedStyle(node).fontFamily);
	await expect(rail.getByRole('radio', { name: '7 days', exact: true })).toHaveCSS(
		'font-family',
		bodyFont,
	);
	const main = page.getByRole('main');
	const x = (await main.boundingBox())!.x;
	if (browserName === 'chromium') {
		const search = page
			.getByTestId('nav-pill')
			.getByRole('combobox', { name: navPillCopy.en.searchAria.all });
		await search.focus();
		await page.keyboard.press('Tab');
		await expect(
			page.getByTestId('nav-pill').getByRole('combobox', { name: navPillCopy.en.network }),
		).toBeFocused();
	}
	const menu = page.getByTestId('nav-menu-toggle');
	await menu.click();
	await page
		.getByRole('dialog', { name: navPillCopy.en.menu })
		.locator('[data-slot="menu-group"]')
		.getByRole('link', { name: 'Lines', exact: true })
		.click();
	await expect(page).toHaveURL(
		(url) =>
			url.pathname === '/lines' &&
			url.searchParams.get('period') === '7-days' &&
			url.searchParams.get('recordFrom') === '2026-11-20' &&
			url.searchParams.get('recordTo') === '2026-11-26',
	);
	await expect(main).toBeFocused();
	await waitForFrameClearance(page);
	expect(await page.evaluate(() => window.scrollY)).toBe(0);
	expect((await main.boundingBox())!.x).toBe(x);

	await expect(rail.getByRole('group', { name: 'View', exact: true })).toHaveCount(0);
	const cards = await rail
		.locator('[data-slot="controls-rail"]')
		.evaluateAll((elements) => elements.map((element) => getComputedStyle(element).padding));
	expect(new Set(cards).size).toBe(1);
	await expect(rail.getByText('Record starts 13 October 2026.')).toBeVisible();
	const preset = rail.getByRole('radio', { name: '28 days', exact: true });
	const performance = main.getByRole('article', { name: 'Every measured line', exact: true });
	const stamp = '[data-slot="stamp"][data-kind="record"]';
	const answerStamp = main.locator(`[data-slot="screen-answer"] ${stamp}`);
	const cardStamps = performance.locator(stamp);
	const firstLine = performance.getByRole('row', { name: /Sherbrooke/ });
	const position = () =>
		performance.evaluate((section) => ({
			scroll: window.scrollY,
			headingTop: section.querySelector('h2')!.getBoundingClientRect().top,
			tableHeaderTop: section.querySelector('thead')!.getBoundingClientRect().top,
		}));
	const trips = firstLine.getByRole('cell', { name: /^90 of 105/ });
	const punctuality = firstLine.getByRole('cell', { name: /^80\.0%/ });
	await expect(trips).toBeVisible();
	await expect(punctuality).toBeVisible();
	await expect(answerStamp).toBeVisible();
	const shownPeriod = await answerStamp.innerText();
	await expect(cardStamps).toHaveCount(0);
	await page.evaluate(() => document.fonts.ready);
	await preset.focus();
	await page.evaluate(() => window.scrollTo(0, 250));
	// Hold the new period's Record answers at the fixture engine, so they stream after the page.
	const hold = 'layout-frame-lines-28-days';
	const port = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
	const holdUrl = (action: string) =>
		`http://127.0.0.1:${port}/__overview/${action}?fixture=${encodeURIComponent(hold)}`;
	await request.post(holdUrl('hold'));
	await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': hold });
	const before = await position();
	expect(before.scroll).toBe(250);
	const rowTop = await firstLine.evaluate((row) => row.getBoundingClientRect().top);
	try {
		await page.keyboard.press('Space');
		await expect(page).toHaveURL(
			(url) =>
				url.searchParams.get('period') === '28-days' &&
				url.searchParams.get('recordFrom') === '2026-10-30' &&
				url.searchParams.get('recordTo') === '2026-11-26',
		);
		await expect(preset).toBeFocused();
		await expect(page.locator('#line-performance')).toHaveAttribute('aria-busy', 'true');
		await expect(trips).toBeVisible();
		await expect(punctuality).toBeVisible();
		const pending = performance.locator('[data-record-pending][aria-busy="true"]').first();
		await expect(pending).toBeVisible();
		expect(
			await pending.evaluate((summary) => {
				const table = summary.closest('article')?.querySelector('table');
				return Boolean(
					table && table.compareDocumentPosition(summary) & Node.DOCUMENT_POSITION_FOLLOWING,
				);
			}),
		).toBe(true);
		expect(await position(), 'while line readings are pending').toEqual(before);
		await expect(answerStamp).toHaveText(shownPeriod);
		await expect(cardStamps).toHaveCount(0);
	} finally {
		await request.post(holdUrl('release'));
		await page.setExtraHTTPHeaders({});
	}
	await expect(trips).toBeVisible();
	await expect(punctuality).toBeVisible();
	await expect(preset).toBeFocused();
	expect(await position(), 'after both readings arrive').toEqual(before);
	await expect(answerStamp).not.toHaveText(shownPeriod);
	await expect(cardStamps).toHaveCount(0);
	expect(await firstLine.evaluate((row) => row.getBoundingClientRect().top)).toBe(rowTop);
	await expect(rail.locator('[data-slot="frame-period-summary"]')).toContainText('28 days');
});

test('phone controls open a sheet and return focus to the pill', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await open(
		page,
		'/fr/lines?provider=stm&period=7-days&recordFrom=2026-11-08&recordTo=2026-11-14',
	);
	const pill = page.getByRole('button', { name: /^Options 7 jours.*Ouvrir les options/ });
	await expect(pill).toBeVisible();
	expect(
		await pill.evaluate((button) => {
			const { left, width } = button.getBoundingClientRect();
			return left + width / 2 - document.documentElement.clientWidth / 2;
		}),
	).toBeCloseTo(0, 0);
	await pill.focus();
	await page.keyboard.press('Enter');
	const sheet = page.getByRole('dialog', { name: 'Options', exact: true });
	await expect(sheet).toBeVisible();
	await expect(sheet.getByRole('group', { name: 'Vue', exact: true })).toHaveCount(0);
	await expect(
		sheet.getByRole('radiogroup', { name: 'Période', exact: true }).getByRole('radio'),
	).toHaveCount(6);
	await expect(sheet.getByRole('radio', { name: '12 mois', exact: true })).toBeVisible();
	await expect(sheet.getByText('Bilan depuis le 13 octobre 2026.')).toBeVisible();
	await expect(sheet.locator('[data-slot="frame-period-summary"]')).toContainText(
		'du 8 au 14 nov. 2026',
	);
	await page.keyboard.press('Escape');
	await expect(sheet).toBeHidden();
	await expect(pill).toBeFocused();
});

test('Live map keeps pinned dates in the address and shows them again in Record', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(
		page,
		'/map?provider=stm&frameMode=live&period=7-days&recordFrom=2026-11-08&recordTo=2026-11-14',
	);
	await waitForMapReady(page);
	const rail = page.getByRole('complementary', { name: 'Controls', exact: true });
	// Live shows View only: the dates come back with Record.
	await expect(rail.getByText('Period', { exact: true })).toHaveCount(0);
	await expect(rail.getByRole('switch', { name: 'Pause live updates' })).toBeVisible();
	await expect(rail.getByRole('radiogroup', { name: 'Period' })).toHaveCount(0);
	await expect(rail.getByRole('button', { name: 'Choose other dates' })).toHaveCount(0);
	await rail.getByRole('radio', { name: 'Record', exact: true }).click();
	await expect(page).toHaveURL(/mapLayer=stops/);
	await expect(page).toHaveURL(/recordFrom=2026-11-08.*recordTo=2026-11-14/);
	await expect(rail.locator('[data-slot="frame-period-summary"]')).toContainText(
		'8 to 14 Nov 2026',
	);
	// The map menu is every page's menu: View, then Period in its own card, then the cuts.
	const cards = rail.locator('[data-frame-controls="desktop"] > [data-slot="controls-rail"]');
	await expect
		.poll(() => cards.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label'))))
		.toEqual(expect.arrayContaining(['View', 'Period']));
	const labels = await cards.evaluateAll((nodes) =>
		nodes.map((node) => node.getAttribute('aria-label')),
	);
	expect(labels.slice(0, 2)).toEqual(['View', 'Period']);
	const period = rail.getByRole('group', { name: 'Period', exact: true });
	await expect(period.getByRole('radiogroup', { name: 'Period' })).toBeVisible();
	await period.getByRole('button', { name: /^Period/ }).click();
	await expect(period.getByRole('radiogroup', { name: 'Period' })).toBeHidden();
	await expect(rail.getByRole('group', { name: 'View', exact: true })).toBeVisible();
	await period.getByRole('button', { name: /^Period/ }).click();
	await expect(period.getByRole('radiogroup', { name: 'Period' })).toBeVisible();
	await expect(rail.getByRole('group', { name: 'Legend', exact: true })).toBeVisible();
});

test('the footer, presets and Ottawa city label keep whole words at 200% text', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(page, '/?provider=stm');
	await page.addStyleTag({ content: 'html { font-size: 200%; }' });
	await expect(page.locator('[data-slot="app-frame"]')).toHaveAttribute(
		'data-rail-layout',
		'compact',
	);
	await waitForFrameClearance(page);
	expect(
		(await textDefects(page)).filter(
			({ kind, selector }) => kind === 'broken-word' && selector.includes('footer-'),
		),
	).toEqual([]);
	const rail = await openFrameControls(page);
	await expect(rail.getByRole('radio', { name: 'Yesterday', exact: true })).toBeVisible();
	expect(
		(await textDefects(page)).filter(
			({ kind, selector }) => kind === 'broken-word' && selector.includes('segmented-choice'),
		),
	).toEqual([]);
	await open(page, '/fr?provider=stm');
	await page.addStyleTag({ content: 'html { font-size: 200%; }' });
	await expect(page.locator('[data-slot="app-frame"]')).toHaveAttribute(
		'data-rail-layout',
		'compact',
	);
	await waitForFrameClearance(page);
	expect(
		(await textDefects(page)).filter(
			({ kind, selector }) => kind === 'broken-word' && selector.includes('footer-'),
		),
	).toEqual([]);
	expect(await page.getByTestId('footer').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
		true,
	);

	await page.setViewportSize({ width: 390, height: 844 });
	await open(page, '/fr/privacy?provider=octranspo');
	await page.addStyleTag({ content: 'html { font-size: 200%; }' });
	await expect(page.locator('[data-slot="site-header-network"]')).toBeVisible();
	await page.evaluate(() => document.fonts.ready);
	expect(
		(await textDefects(page)).filter(
			({ kind, selector }) => kind === 'broken-word' && selector.includes('network-picker'),
		),
	).toEqual([]);
});

test('the map title and camera controls clear their neighbours at normal and enlarged text', async ({
	page,
}) => {
	await open(page, '/map?provider=stm&frameMode=live');
	await waitForMapReady(page);
	for (const width of [320, 390, 1024, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		for (const scale of [100, 200]) {
			await page.evaluate(
				(value) => (document.documentElement.style.fontSize = value + '%'),
				scale,
			);
			const paired = width >= 1024 && scale === 100;
			await expect(page.locator('[data-slot="app-frame"]')).toHaveAttribute(
				'data-rail-layout',
				paired ? 'paired' : 'compact',
			);
			await expect
				.poll(() =>
					page.evaluate(() => {
						const box = (selector: string) =>
							document.querySelector(selector)!.getBoundingClientRect();
						return {
							aboveFooter: box('.map-camera-actions').bottom <= innerHeight,
							belowChrome: box('.map-head').top >= box('[data-slot="app-frame-chrome"]').bottom - 1,
						};
					}),
				)
				.toEqual({ aboveFooter: true, belowChrome: true });
		}
	}
});

test('the compact map keeps its tools in one sheet and credits available', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 900 });
	await open(page, '/map?provider=stm&frameMode=live');
	await waitForMapReady(page);
	const peek = page.locator('[data-slot="map-mobile-peek"]');
	const list = page.locator('[data-slot="map-mobile-primary-trigger"]');
	const controls = page.locator('[data-slot="map-mobile-controls-trigger"]');
	const footer = page.locator('[data-slot="map-source-footer"]');
	await expect(footer).toHaveCount(0);
	await expect(peek).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
	await expect(peek).toHaveCSS('pointer-events', 'none');
	for (const side of ['top', 'right', 'bottom', 'left'] as const) {
		await expect(peek).toHaveCSS(`border-${side}-width`, '0px');
	}
	for (const button of [list, controls]) {
		await expect(button).toHaveCSS('pointer-events', 'auto');
		await expect(button).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
		for (const side of ['top', 'right', 'bottom', 'left'] as const) {
			await expect(button).toHaveCSS(`border-${side}-width`, '1px');
		}
		const restingBorder = await button.evaluate((el) => getComputedStyle(el).borderTopColor);
		await button.hover();
		await expect(button).toHaveCSS('border-top-color', restingBorder);
		const iconBox = (await button.locator('svg').boundingBox())!;
		expect(iconBox.width).toBeCloseTo(17, 0);
		expect(iconBox.height).toBeCloseTo(17, 0);
	}
	await page.mouse.move(0, 0);
	for (const width of [320, 344, 390, 768, 1023]) {
		await page.setViewportSize({ width, height: 900 });
		for (const scale of [100, 200]) {
			await page.evaluate(
				(percent) => (document.documentElement.style.fontSize = percent + '%'),
				scale,
			);
			await expect
				.poll(async () => {
					const a = await list.boundingBox();
					const b = await controls.boundingBox();
					return (
						!!a &&
						!!b &&
						a.x + a.width <= b.x + 1 &&
						b.x - (a.x + a.width) >= 6 &&
						a.width >= 44 &&
						b.width >= 44 &&
						a.height >= 44 &&
						b.height >= 44 &&
						a.y + a.height <= 900 &&
						b.x + b.width <= width
					);
				})
				.toBe(true);
			expect(await textDefects(page, '[data-slot="map-mobile-peek"]')).toEqual([]);
			const controlsLabel = controls.getByText(frameCopy.en.controls, { exact: true });
			if (scale === 100 && width === 320) {
				await expect(controlsLabel).toBeHidden();
			} else if (scale === 100 && (width === 344 || width === 390)) {
				await expect(controlsLabel).toBeVisible();
			}
		}
	}
	await page.setViewportSize({ width: 390, height: 900 });
	await page.evaluate(() => (document.documentElement.style.fontSize = '100%'));
	const sheet = page.locator('[data-slot="map-mobile-sheet"]');
	const railCarrier = page.locator('[data-slot="surface-rail-mobile"]');
	const railSheet = railCarrier.locator('aside[data-slot="surface-rail"]');
	const filters = railSheet.locator('[data-map-filter-trigger]');
	await expect(filters).toBeHidden();
	await expect(list).toHaveAttribute('aria-expanded', 'false');
	await expect(controls).toHaveAttribute('aria-expanded', 'false');

	// Controls button opens the unified SurfaceRail controls sheet (not the List/Legend sheet).
	await controls.click();
	await expect(controls).toHaveAttribute('aria-expanded', 'true');
	await expect(railCarrier).toHaveAttribute('data-open', 'true');
	await expect(railSheet).toBeVisible();
	await expect(sheet).toBeHidden();
	await expect(railSheet.locator('[data-slot="surface-rail-handle"]')).toBeVisible();
	await expect(railSheet.locator('[data-slot="surface-rail-close"]')).toHaveCount(1);
	await expect(railSheet).toHaveCSS('box-shadow', 'none');
	await expect(filters).toBeVisible();

	// Closing with Escape returns focus cleanly to the Controls button.
	await page.keyboard.press('Escape');
	await expect(railCarrier).toHaveAttribute('data-present', 'false');
	await expect(controls).toHaveAttribute('aria-expanded', 'false');
	await expect(controls).toBeFocused();

	// Closing with the single top-right X button also returns focus cleanly.
	await controls.click();
	await expect(railSheet).toBeVisible();
	await railSheet.locator('[data-slot="surface-rail-close"]').click();
	await expect(railCarrier).toHaveAttribute('data-present', 'false');
	await expect(controls).toBeFocused();

	// Closing by clicking the scrim also returns focus cleanly.
	await controls.click();
	await expect(railSheet).toBeVisible();
	await railCarrier
		.locator('.surface-rail-scrim')
		.click({ position: { x: 10, y: 10 }, force: true });
	await expect(railCarrier).toHaveAttribute('data-present', 'false');
	await expect(controls).toBeFocused();

	// List/Legend sheet keeps only List and Legend tabs (no duplicate Controls tab).
	await list.click();
	await expect(list).toHaveAttribute('aria-expanded', 'true');
	await expect(sheet).toBeVisible();
	await expect(sheet.getByRole('tab')).toHaveCount(2);
	const legendTab = sheet.getByRole('tab', { name: 'Legend' });
	await legendTab.click();
	await expect(sheet.locator('[data-map-legend="phone"]')).toBeVisible();
	await page.keyboard.press('ArrowLeft');
	await expect(sheet.getByRole('tab').first()).toBeFocused();
	const tabRing = await sheet.getByRole('tab').first().evaluate(focusRing);
	expect(tabRing).toEqual({ visible: true, outline: 'solid', width: 2 });
	await page.keyboard.press('Escape');
	await expect(sheet).toBeHidden();
	await expect(list).toHaveAttribute('aria-expanded', 'false');
	await expect(list).toBeFocused();

	const attribution = page.getByRole('button', { name: 'Toggle attribution', exact: true });
	await attribution.click();
	const creditPanel = page.locator('[data-slot="map-credit-panel"]');
	await expect(creditPanel).toBeVisible();
	await expect(creditPanel).toContainText('CC BY 4.0');
	await expect(creditPanel).toContainText('© OpenStreetMap contributors');
	await expect(creditPanel).toContainText('© Protomaps');
	await page.keyboard.press('Escape');
	await expect(attribution).toHaveAttribute('aria-expanded', 'false');
	await expect(attribution).toBeFocused();

	// French compact peek uses "Options" from 340px upward and stays free of mid-word wraps.
	await open(page, localizeHref('/map?provider=stm&frameMode=live', 'fr'));
	await waitForMapReady(page);
	const frControls = page.locator('[data-slot="map-mobile-controls-trigger"]');
	for (const width of [320, 344, 390]) {
		await page.setViewportSize({ width, height: 900 });
		for (const scale of [100, 200]) {
			await page.evaluate(
				(percent) => (document.documentElement.style.fontSize = percent + '%'),
				scale,
			);
			expect(await textDefects(page, '[data-slot="map-mobile-peek"]')).toEqual([]);
			const frLabel = frControls.getByText(frameCopy.fr.controls, { exact: true });
			if (scale === 100 && width === 320) await expect(frLabel).toBeHidden();
			else if (scale === 100) await expect(frLabel).toBeVisible();
		}
	}
});

test('the map credit button keeps the full network credit reachable at narrow and enlarged sizes', async ({
	page,
}) => {
	const firstNotice =
		'Some of the data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.';
	const secondNotice =
		'Route and arrival data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.';

	const measureClosedChrome = () =>
		page.evaluate(() => {
			const selectors = [
				'[data-slot="map-live-chip"]',
				'.map-camera-actions',
				'[data-slot="map-mobile-peek"]',
				'[data-slot="map-credit-toggle"]',
			];
			const boxes = selectors.flatMap((selector) => {
				const element = document.querySelector<HTMLElement>(selector);
				if (!element || !element.checkVisibility()) return [];
				const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
				return width > 0 && height > 0 ? [{ selector, left, right, top, bottom }] : [];
			});
			const overlaps: string[] = [];
			for (let i = 0; i < boxes.length; i += 1) {
				for (let j = i + 1; j < boxes.length; j += 1) {
					const a = boxes[i]!;
					const b = boxes[j]!;
					if (
						a.left < b.right - 1 &&
						a.right > b.left + 1 &&
						a.top < b.bottom - 1 &&
						a.bottom > b.top + 1
					) {
						overlaps.push(`${a.selector} <> ${b.selector}`);
					}
				}
			}
			const dock = document.querySelector<HTMLElement>('[data-slot="map-mobile-dock"]');
			const resetView = document.querySelector<HTMLElement>('[data-slot="map-reset-view"]');
			const peek = document.querySelector<HTMLElement>('[data-slot="map-mobile-peek"]');
			const toggle = document.querySelector<HTMLElement>('[data-slot="map-credit-toggle"]');
			const icon = toggle?.querySelector<SVGElement>('.map-credit-icon-info svg') ?? null;
			const toggleRect = toggle?.getBoundingClientRect() ?? null;
			const iconRect = icon?.getBoundingClientRect() ?? null;
			const resetRect = resetView?.getBoundingClientRect() ?? null;
			const peekRect = peek?.getBoundingClientRect() ?? null;
			const resetCoveredByPeek = Boolean(
				resetRect &&
				peekRect &&
				resetRect.left < peekRect.right - 1 &&
				resetRect.right > peekRect.left + 1 &&
				resetRect.top < peekRect.bottom - 1 &&
				resetRect.bottom > peekRect.top + 1,
			);
			return {
				overlaps,
				resetCoveredByPeek,
				dockOverflowX: dock ? Math.ceil(dock.getBoundingClientRect().right - window.innerWidth) : 0,
				horizontalOverflow:
					document.documentElement.scrollWidth - document.documentElement.clientWidth,
				buttonWidth: toggleRect ? Math.round(toggleRect.width) : 0,
				buttonHeight: toggleRect ? Math.round(toggleRect.height) : 0,
				iconCenterDelta:
					toggleRect && iconRect
						? Math.max(
								Math.abs(
									iconRect.left + iconRect.width / 2 - (toggleRect.left + toggleRect.width / 2),
								),
								Math.abs(
									iconRect.top + iconRect.height / 2 - (toggleRect.top + toggleRect.height / 2),
								),
							)
						: 99,
			};
		});

	const measureOpenPanel = () =>
		page.evaluate(() => {
			const shell = document.querySelector<HTMLElement>('[data-slot="map-credit-shell"]');
			const panel = document.querySelector<HTMLElement>('[data-slot="map-credit-panel"]');
			const chrome = document.querySelector<HTMLElement>('[data-slot="app-frame-chrome"]');
			const lower =
				document.querySelector<HTMLElement>('[data-slot="map-mobile-peek"]') ??
				document.querySelector<HTMLElement>('.map-camera-actions');
			if (!shell || !panel || !chrome) return null;
			const shellRect = shell.getBoundingClientRect();
			const chromeRect = chrome.getBoundingClientRect();
			const lowerRect = lower?.getBoundingClientRect() ?? null;
			const overflowing = panel.scrollHeight > panel.clientHeight + 1;
			if (overflowing) panel.scrollTop = panel.scrollHeight;
			const canReachBottom =
				!overflowing || panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 2;
			panel.scrollTop = 0;
			return {
				withinWidth: shellRect.left >= 11 && shellRect.right <= window.innerWidth - 11,
				belowHeader: shellRect.top >= chromeRect.bottom - 1,
				aboveLower: lowerRect
					? shellRect.bottom <= lowerRect.top + 1
					: shellRect.bottom <= window.innerHeight,
				clippedX: panel.scrollWidth - panel.clientWidth,
				overflowing,
				tabIndex: panel.getAttribute('tabindex'),
				canReachBottom,
			};
		});

	await page.setExtraHTTPHeaders({ 'x-transit-fixture-scope': 'long-credit' });
	for (const locale of ['en', 'fr'] as const) {
		await page.setViewportSize({ width: 390, height: 844 });
		await open(page, localizeHref('/map?frameMode=live', locale, 'translink'));
		await waitForMapReady(page);
		await expect(page.locator('[data-slot="map-mobile-credit"]')).toHaveCount(0);
		await expect(page.locator('[data-slot="map-source-footer"]')).toHaveCount(0);

		const toggle = page.locator('[data-slot="map-credit-toggle"]');
		const panel = page.locator('[data-slot="map-credit-panel"]');
		await expect(toggle).toBeVisible();
		await expect(toggle).toHaveAttribute('aria-expanded', 'false');

		for (const [width, height] of [
			[320, 568],
			[320, 640],
			[390, 844],
			[844, 390],
			[768, 1024],
			[1440, 900],
		] as const) {
			await page.setViewportSize({ width, height });
			await page.evaluate(() => (document.documentElement.style.fontSize = '100%'));
			await expect.poll(measureClosedChrome).toMatchObject({
				overlaps: [],
				resetCoveredByPeek: false,
				dockOverflowX: 0,
				horizontalOverflow: 0,
				buttonWidth: 36,
				buttonHeight: 36,
			});
			expect((await measureClosedChrome()).iconCenterDelta).toBeLessThanOrEqual(0.5);

			await toggle.click();
			await expect(toggle).toHaveAttribute('aria-expanded', 'true');
			await expect(panel).toBeVisible();
			await expect(panel).toContainText('© OpenStreetMap contributors');
			await expect(panel).toContainText('© Protomaps');
			await expect(panel).toContainText(firstNotice);
			await expect(panel).toContainText(secondNotice);
			await expect(panel).toContainText(
				locale === 'fr'
					? 'Site non officiel, sans affiliation avec TransLink.'
					: 'Unofficial website, not affiliated with TransLink.',
			);
			await expect.poll(measureOpenPanel).toMatchObject({
				withinWidth: true,
				belowHeader: true,
				aboveLower: true,
				canReachBottom: true,
			});
			expect((await measureOpenPanel())!.clippedX).toBeLessThanOrEqual(1);
			await page.keyboard.press('Escape');
			await expect(toggle).toHaveAttribute('aria-expanded', 'false');
			await expect(toggle).toBeFocused();
		}

		for (const [width, height] of [
			[390, 844],
			[320, 568],
		] as const) {
			await page.setViewportSize({ width, height });
			await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
			await expect.poll(measureClosedChrome).toMatchObject({
				overlaps: [],
				resetCoveredByPeek: false,
				dockOverflowX: 0,
				horizontalOverflow: 0,
			});
			await toggle.click();
			await expect(panel).toBeVisible();
			await expect.poll(measureOpenPanel).toMatchObject({
				withinWidth: true,
				belowHeader: true,
				aboveLower: true,
				overflowing: true,
				tabIndex: '0',
				canReachBottom: true,
			});
			await toggle.click();
			await expect(toggle).toHaveAttribute('aria-expanded', 'false');
		}
		await page.evaluate(() => (document.documentElement.style.fontSize = '100%'));
	}

	// Short credits stay compact and clear of controls at 100% and 200%, including 320x568.
	await page.setExtraHTTPHeaders({});
	for (const locale of ['en', 'fr'] as const) {
		await page.setViewportSize({ width: 390, height: 844 });
		await open(page, localizeHref('/map?frameMode=live', locale, 'stm'));
		await waitForMapReady(page);
		const toggle = page.locator('[data-slot="map-credit-toggle"]');
		const panel = page.locator('[data-slot="map-credit-panel"]');
		await expect(page.locator('[data-slot="map-mobile-credit"]')).toHaveCount(0);
		await expect(toggle).toBeVisible();
		await toggle.click();
		await expect(panel).toBeVisible();
		await expect(panel).toContainText(cities.stm[locale]);
		await expect(panel).toContainText(locale === 'fr' ? 'Données de transport' : 'Transit data');
		await page.keyboard.press('Escape');
		await expect(toggle).toHaveAttribute('aria-expanded', 'false');

		for (const [width, height] of [
			[390, 844],
			[320, 568],
		] as const) {
			await page.setViewportSize({ width, height });
			await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
			await expect.poll(measureClosedChrome).toMatchObject({
				overlaps: [],
				resetCoveredByPeek: false,
				dockOverflowX: 0,
				horizontalOverflow: 0,
			});
		}
		await page.evaluate(() => (document.documentElement.style.fontSize = '100%'));
	}
});

test('the desktop map rail keeps one gap and one card edge from View to Legend', async ({
	page,
}) => {
	for (const [width, height] of [
		[1440, 900],
		[1280, 720],
	] as const) {
		await page.setViewportSize({ width, height });
		for (const query of [
			'frameMode=live',
			'frameMode=record&mapLayer=stops&period=7-days&recordFrom=2026-11-08&recordTo=2026-11-14',
		]) {
			await open(page, `/map?provider=stm&${query}`);
			await waitForMapReady(page);
			await expect(page.locator('.map-rail[data-map-rail-visible="true"]')).toHaveCount(1);
			const legend = page.locator('[data-map-legend="desktop"]');
			await expect(legend).toBeAttached();
			const cards = await page
				.locator(
					'[data-frame-controls="desktop"] > [data-slot="controls-rail"], [data-map-legend="desktop"]',
				)
				.evaluateAll((nodes) =>
					nodes.map((node) => {
						const box = node.getBoundingClientRect();
						const style = getComputedStyle(node);
						return {
							label: node.getAttribute('aria-label'),
							top: box.top,
							bottom: box.bottom,
							padding: `${style.paddingTop} ${style.paddingLeft}`,
						};
					}),
				);
			const where = `${width}x${height} ${query}`;
			expect(cards.at(-1)?.label, where).toBe('Legend');
			const gaps = cards.slice(1).map((card, index) => card.top - cards[index]!.bottom);
			for (const gap of gaps) expect(gap, `${where} gaps ${gaps.join(', ')}`).toBeCloseTo(8, 0);
			expect(new Set(cards.map((card) => card.padding)).size, where).toBe(1);
		}
	}
});

test('the Record layer choice keeps two columns beside a classic desktop scrollbar', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	for (const prefix of ['', '/fr']) {
		await open(page, `${prefix}/map?provider=stm&frameMode=record&mapLayer=stops`);
		await waitForMapReady(page);
		await expect(page.locator('.map-rail[data-map-rail-visible="true"]')).toHaveCount(1);
		const rail = page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
		// Headless Chromium hides scrollbars; a classic Windows scrollbar takes 10 px from the rail.
		await rail.evaluate((node: HTMLElement) => {
			// Add only what a real scrollbar does not already take.
			const missing = Math.max(0, 10 - (node.offsetWidth - node.clientWidth));
			const end = parseFloat(getComputedStyle(node).paddingInlineEnd);
			node.style.paddingInlineEnd = `${end + missing}px`;
		});
		const layers = page.locator('[data-frame-controls="desktop"] .record-layer-choice');
		// The later passes widen the text by about 4% and 10%, as other font rendering would: the
		// longest word's column must grow instead of breaking the word.
		for (const spacing of ['normal', '0.02em', '0.05em']) {
			await layers.evaluate((choice, value) => {
				for (const node of choice.querySelectorAll<HTMLElement>('.segmented-choice-segment'))
					node.style.letterSpacing = value;
			}, spacing);
			const where = `${prefix || '/en'} letter-spacing ${spacing}`;
			const shape = await layers.evaluate((choice) => {
				const segments = [...choice.querySelectorAll('.segmented-choice-segment')];
				return {
					width: choice.getBoundingClientRect().width,
					columns: new Set(segments.map((node) => Math.round(node.getBoundingClientRect().left)))
						.size,
					clipped: choice.scrollWidth > choice.clientWidth + 1,
					lines: segments.map((node) => {
						const range = document.createRange();
						range.selectNodeContents(node);
						const rects = [...range.getClientRects()];
						return {
							text: node.textContent?.trim() ?? '',
							count: new Set(rects.map(({ top }) => Math.round(top))).size,
							// How far the text runs past its own choice; the grid clips only at its edge.
							spill:
								Math.max(...rects.map(({ right }) => right)) - node.getBoundingClientRect().right,
						};
					}),
				};
			});
			expect(shape.width, where).toBeLessThanOrEqual(245);
			expect(shape.columns, where).toBe(2);
			expect(shape.clipped, where).toBe(false);
			// Each one-word label stays on one line ("Ralentissements" is the longest).
			const oneWord = shape.lines.filter(({ text }) => !/\s/u.test(text));
			expect(oneWord.length, where).toBeGreaterThan(0);
			for (const label of oneWord) expect(label.count, `${where} ${label.text}`).toBe(1);
			for (const label of shape.lines)
				expect(label.spill, `${where} ${label.text} spills`).toBeLessThanOrEqual(0.5);
		}
	}
});

test('closed rail cards keep their text clear of the card edge and the focus ring', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	for (const href of [
		'/fr/map?provider=stm&frameMode=record&mapLayer=stops',
		'/fr?provider=stm&frameMode=record',
	]) {
		await open(page, href);
		if (href.startsWith('/fr/map')) await waitForMapReady(page);
		await waitForFrameClearance(page);
		const rail = page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
		await expect(rail.locator('[data-slot="controls-rail"]').first()).toBeVisible();
		const headers = await closedCardHeaders(rail);
		expect(headers.length, href).toBeGreaterThanOrEqual(4);
		expect(headers.filter((header) => header.oneLine).length, href).toBeGreaterThanOrEqual(3);
		// "Moment de la journée" closed takes two lines on the rail.
		for (const header of headers) {
			expect(header.expanded, `${href} ${header.label}`).toBe('false');
			// A closed header on one line keeps the 44 px target exactly.
			if (header.oneLine) expect(header.height, `${href} ${header.label}`).toBe(44);
			expect(header.summaryClipped, `${href} ${header.label} clipped`).toBeLessThanOrEqual(1);
			expect(header.textToToggle, `${href} ${header.label}`).toBeGreaterThanOrEqual(4);
			expect(header.textToCard, `${href} ${header.label}`).toBeGreaterThanOrEqual(8);
		}
	}
});
