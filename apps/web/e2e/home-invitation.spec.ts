import { expect, test, type Page } from '@playwright/test';
import { overviewCopy } from '../src/lib/features/home/overviewRecord.copy';
import { roadmapLinks } from '../src/lib/features/roadmap/roadmap.copy';

test.beforeEach(({ browserName }, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
});

const period = 'recordFrom=2026-11-08&recordTo=2026-11-14';
const home = (locale: 'en' | 'fr') =>
	`${locale === 'fr' ? '/fr' : ''}/?provider=stm&frameMode=record&${period}`;

async function open(page: Page, locale: 'en' | 'fr') {
	await page.goto(home(locale));
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await expect(page.locator('[data-slot="record-ranking"] tbody tr').first()).toBeVisible();
}

const floor = (page: Page) => page.locator('[data-slot="construction-ground-floor"]');
const floorHeight = (page: Page) =>
	floor(page).evaluate((floor) => floor.getBoundingClientRect().height);
/** The footer's place in the page, which the reveal must never move. */
const footerTop = (page: Page) =>
	page
		.getByTestId('footer')
		.evaluate((footer) => Math.round(footer.getBoundingClientRect().top + window.scrollY));
/** How far each prop's artwork sits below its resting place, in px (the kit lifts it with `translate`). */
const lifts = (page: Page) =>
	page.locator('[data-construction-prop] > svg').evaluateAll((all) =>
		all.map((svg) => {
			const translate = getComputedStyle(svg).translate;
			return translate === 'none' ? 0 : parseFloat(translate.split(' ')[1] ?? '0');
		}),
	);
/** The ground's reveal from 0 to 1, as the kit publishes it on the floor. */
const progress = (page: Page) =>
	floor(page).evaluate((floor) =>
		Number(getComputedStyle(floor).getPropertyValue('--ground-progress')),
	);

/**
 * Scroll to `share` of the reveal: the reveal starts when the collapsed floor reaches the viewport's
 * bottom edge and ends one ground height later. Negative shares stop above the ground.
 */
async function revealTo(page: Page, share: number) {
	await page.evaluate((share) => {
		const floor = document.querySelector('[data-slot="construction-ground-floor"]')!;
		const stage = document.querySelector('[data-slot="construction-ground-stage"]')!;
		const top = floor.getBoundingClientRect().top + window.scrollY;
		const height = stage.getBoundingClientRect().height;
		window.scrollTo(0, top - document.documentElement.clientHeight + share * height);
	}, share);
}

for (const locale of ['en', 'fr'] as const) {
	const copy = overviewCopy[locale];

	test(`${locale}: the Overview says what Transit is and ends with the invitation, then the props`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await open(page, locale);
		await expect(page.locator('[data-screen-intro]')).toHaveText(
			copy.intro(locale === 'fr' ? 'Montréal et Ottawa' : 'Montréal and Ottawa'),
		);
		// Today's answer stays above the fold under the introduction.
		const answer = page.locator('[data-slot="screen-answer"] .metric-value').first();
		await expect(answer).toBeInViewport({ ratio: 1 });

		const invitation = page.getByRole('article', { name: copy.contribute.title, exact: true });
		await expect(invitation).toContainText(copy.contribute.lead);
		await expect(invitation).toContainText(copy.contribute.thanks);
		const links = invitation.getByRole('link');
		await expect(links).toHaveText([
			copy.errorRow,
			copy.contribute.citeLink,
			copy.contribute.codeLink,
			copy.contribute.cityLink,
		]);
		const [error, download, code, city] = await links.evaluateAll((anchors) =>
			anchors.map((anchor) => (anchor as HTMLAnchorElement).href),
		);
		const prefix = locale === 'fr' ? '/fr' : '';
		expect(new URL(error).pathname + new URL(error).hash).toBe(`${prefix}/metrics#about-transit`);
		expect(new URL(error).searchParams.get('provider')).toBe('stm');
		expect(new URL(download).pathname).toBe(`${prefix}/download`);
		expect(code).toBe(roadmapLinks.code);
		expect(city).toBe(roadmapLinks.contact[locale]);

		// The invitation is the last card; the props stand after it, just above the footer.
		const order = await page.evaluate(() => {
			const cards = [...document.querySelectorAll('main [data-slot="record-card"]')];
			const last = cards.at(-1)!;
			const floor = document.querySelector('[data-slot="construction-ground-floor"]')!;
			const footer = document.querySelector('[data-testid="footer"]')!;
			return {
				lastIsInvitation: !!last.querySelector('[data-slot="overview-contribute"]'),
				floorAfterCards: !!(last.compareDocumentPosition(floor) & Node.DOCUMENT_POSITION_FOLLOWING),
				floorBeforeFooter: !!(
					floor.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING
				),
			};
		});
		expect(order).toEqual({
			lastIsInvitation: true,
			floorAfterCards: true,
			floorBeforeFooter: true,
		});
	});
}

/** The footer's top in the viewport: the reveal may only run while it is below the screen. */
const footerInView = (page: Page) =>
	page.getByTestId('footer').evaluate((footer) => footer.getBoundingClientRect().top);

/** Wheel from the top of the page to its end, collecting the layout shifts on the way. */
async function scrollToEnd(page: Page) {
	await page.evaluate(() => {
		const shifts: { value: number; sources: string[] }[] = [];
		Object.assign(window, { homeShifts: shifts });
		new PerformanceObserver((list) => {
			for (const entry of list.getEntries() as (PerformanceEntry & {
				value: number;
				hadRecentInput: boolean;
				sources?: { node?: Node | null }[];
			})[]) {
				if (entry.hadRecentInput) continue;
				shifts.push({
					value: entry.value,
					sources: (entry.sources ?? []).map(({ node }) =>
						node instanceof Element ? node.outerHTML.slice(0, 80) : String(node),
					),
				});
			}
		}).observe({ type: 'layout-shift' });
	});
	// One wheel notch (120 px) per frame, as a fast mouse wheel scrolls: mouse.wheel does not wait
	// for its scroll, so wait for each notch to land before the next one.
	for (let end = false; !end; ) {
		const before = await page.evaluate(() => window.scrollY);
		await page.mouse.wheel(0, 120);
		await page.waitForFunction((y) => window.scrollY !== y, before);
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
		end = await page.evaluate(
			() => window.scrollY + innerHeight >= document.documentElement.scrollHeight - 1,
		);
	}
	await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
	return page.evaluate(() => (window as unknown as { homeShifts: unknown[] }).homeShifts);
}

test('the ground opens with the props while the footer is still below the screen', async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(page, 'en');
	// Far above the ground: no props and no empty space under the last card.
	await expect.poll(() => progress(page)).toBe(0);
	expect(await floorHeight(page)).toBe(0);

	// The reveal follows the scroll while the art is on screen, and the footer stays below the
	// screen until the ground is whole.
	for (const share of [0.2, 0.4, 0.6, 0.8]) {
		await revealTo(page, share);
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => done(null))));
		await expect.poll(() => progress(page), `reveal at ${share}`).toBeCloseTo(share, 1);
		expect(await footerInView(page), `footer at ${share} of the reveal`).toBeGreaterThanOrEqual(
			900 - 1,
		);
	}

	// Halfway: the props are half risen and the ground half open.
	await revealTo(page, 0.5);
	await expect.poll(() => progress(page)).toBeGreaterThan(0.3);
	expect(await progress(page)).toBeLessThan(0.7);
	expect(Math.min(...(await lifts(page)))).toBeGreaterThan(0);
	const half = await floorHeight(page);
	expect(half).toBeGreaterThan(60);
	expect(half).toBeLessThan(180);

	await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
	await expect.poll(() => progress(page)).toBe(1);
	expect(await floorHeight(page)).toBe(240);
	expect(new Set(await lifts(page))).toEqual(new Set([0]));
	const widths = await page
		.locator('[data-construction-prop]')
		.evaluateAll((all) =>
			Object.fromEntries(
				all.map((el) => [
					el.getAttribute('data-construction-prop'),
					el.getBoundingClientRect().width,
				]),
			),
		);
	expect(widths).toEqual({ sign: 167, helmet: 60, barricade: 200, balise: 156 });

	await page.evaluate(() => window.scrollTo(0, 0));
	await expect.poll(() => progress(page)).toBe(0);
	expect(await floorHeight(page)).toBe(0);
});

for (const [width, height, locale] of [
	[1440, 900, 'en'],
	[390, 844, 'fr'],
] as const) {
	test(`wheeling to the footer moves nothing in view (${width} px, ${locale})`, async ({
		page,
	}) => {
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await page.setViewportSize({ width, height });
		await open(page, locale);
		await expect(page.getByRole('main').locator('[data-record-pending]')).toHaveCount(0);
		expect(await scrollToEnd(page)).toEqual([]);
		await expect.poll(() => progress(page)).toBe(1);
	});
}

for (const width of [320, 390] as const) {
	test(`the props fit a ${width} px phone without sideways scroll`, async ({ page }) => {
		await page.emulateMedia({ reducedMotion: 'no-preference' });
		await page.setViewportSize({ width, height: 844 });
		await open(page, 'fr');
		await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
		await expect.poll(() => progress(page)).toBe(1);
		expect(await floorHeight(page)).toBe(100);
		const fit = await page.evaluate(() => ({
			overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
			outside: [...document.querySelectorAll('[data-construction-prop]')].filter((el) => {
				const { left, right } = el.getBoundingClientRect();
				return left < 0 || right > document.documentElement.clientWidth;
			}).length,
		}));
		expect(fit).toEqual({ overflow: 0, outside: 0 });
	});
}

test('with reduced motion the ground holds its height and the props appear in place', async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(page, 'en');
	await expect.poll(() => progress(page)).toBe(1);
	expect(await floorHeight(page)).toBe(240);
	const footer = await footerTop(page);
	// Where the moving scene would be half revealed, the reduced scene is already whole, in place.
	await revealTo(page, 0.5);
	expect(await progress(page)).toBe(1);
	expect([await floorHeight(page), await footerTop(page)]).toEqual([240, footer]);
	expect(new Set(await lifts(page))).toEqual(new Set([0]));
	await revealTo(page, -0.2);
	expect(await progress(page)).toBe(1);
	expect([await floorHeight(page), await footerTop(page)]).toEqual([240, footer]);
});

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
	test(`a footer link reached by keyboard stays in view while the ground opens (${reducedMotion})`, async ({
		page,
	}) => {
		await page.emulateMedia({ reducedMotion });
		await page.setViewportSize({ width: 1280, height: 900 });
		await open(page, 'en');
		// The footer stays hidden while a card's reading is still on its way (AppShell's streaming
		// footer), and a hidden link cannot take focus: wait for every card, as a reader does.
		await expect(page.getByRole('main').locator('[data-record-pending]')).toHaveCount(0);
		const house = page
			.getByTestId('footer-brand')
			.locator('[data-slot="product-brand"] a[data-slot="wordmark"]');
		await expect(house).toBeVisible();
		await page.keyboard.press('Home');
		await house.focus();
		await expect(house).toBeFocused();
		// Focus below the ground opens it at once, before the link is scrolled into view.
		await expect.poll(() => progress(page)).toBe(1);
		expect(await floorHeight(page)).toBe(240);
		await expect(house).toBeInViewport({ ratio: 1 });
		expect(
			await house.evaluate((link) => {
				const { left, top, width, height } = link.getBoundingClientRect();
				const hit = document.elementFromPoint(left + width / 2, top + height / 2);
				return hit === link || link.contains(hit);
			}),
		).toBe(true);
	});
}

test('Shift+Tab from the top reaches the footer with the ground already open', async ({ page }) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.setViewportSize({ width: 1280, height: 900 });
	await open(page, 'en');
	await expect(page.getByRole('main').locator('[data-record-pending]')).toHaveCount(0);
	await expect.poll(() => progress(page)).toBe(0);
	await page.keyboard.press('Shift+Tab');
	const focused = page.locator(':focus');
	await expect(focused).toHaveCount(1);
	expect(await focused.evaluate((el) => !!el.closest('[data-testid="footer"]'))).toBe(true);
	await expect(focused).toBeInViewport({ ratio: 1 });
	expect(await floorHeight(page)).toBe(240);
});

test('the End key opens the ground before it jumps, so the page ends where it landed', async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(page, 'en');
	await expect.poll(() => progress(page)).toBe(0);
	await page.keyboard.press('End');
	await expect(page.locator('[data-slot="construction-ground-floor"]')).toHaveAttribute(
		'data-opened',
		'true',
	);
	await expect
		.poll(() =>
			page.evaluate(() => document.documentElement.scrollHeight - window.scrollY - innerHeight),
		)
		.toBeLessThanOrEqual(1);
	expect(await floorHeight(page)).toBe(240);
});
