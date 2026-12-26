import { expect, type Locator, type Page } from '@playwright/test';
import { test } from './layout-test';
import { doubleText, focusRing, minimumTargetSize } from './layout-helpers';
import { YESID_HOUSE_LINK } from '../src/lib/content/nav';
import { localizeHref } from '../src/lib/i18n/routing';
import { announcement } from '../src/lib/site/announcement';
import { PRODUCT_NAME, REPOSITORY_URL } from '../src/lib/site/deployment';

// The footer's brand cell shows the product name alone with its orange dot, followed directly by
// one "Made by yesid.dev" / "Fait par yesid.dev" credit line at normal body size. At 200% text on
// a phone the product name scales down to fit its column so it never clips or leaves the page.

type Provider = 'stm' | 'octranspo';
type Locale = 'en' | 'fr';
type Route = '/' | '/privacy';

type BrandCase = {
	route: Route;
	provider: Provider;
	locale: Locale;
	width: number;
	scale: 100 | 200;
};

const cases: BrandCase[] = [];
for (const route of ['/privacy', '/'] as const)
	for (const provider of ['stm', 'octranspo'] as const)
		for (const locale of ['en', 'fr'] as const)
			for (const width of [320, 360] as const)
				for (const scale of [100, 200] as const)
					cases.push({ route, provider, locale, width, scale });
// A tablet's narrow column, and the desktop row, at the ordinary text size.
for (const locale of ['en', 'fr'] as const)
	cases.push({ route: '/privacy', provider: 'stm', locale, width: 768, scale: 100 });
for (const provider of ['stm', 'octranspo'] as const)
	for (const locale of ['en', 'fr'] as const)
		cases.push({ route: '/', provider, locale, width: 1280, scale: 100 });

const brand = (page: Page) => page.getByTestId('footer-brand');
const cluster = (page: Page) => brand(page).locator('[data-slot="product-brand"]');
const product = (page: Page) => cluster(page).locator('a[data-slot="product-brand-name"]');
const madeBy = (page: Page) => brand(page).locator('[data-slot="made-by"]');
const madeByLink = (page: Page) => madeBy(page).locator('a');

type Box = {
	left: number;
	right: number;
	top: number;
	bottom: number;
	width: number;
	height: number;
};

const metrics = (page: Page) =>
	page.evaluate(() => {
		const box = (element: Element): Box => {
			const { left, right, top, bottom, width, height } = element.getBoundingClientRect();
			return { left, right, top, bottom, width, height };
		};
		const parseRgb = (value: string): [number, number, number] => {
			const parts = (value.match(/\d+(?:\.\d+)?/g) ?? []).slice(0, 3).map(Number);
			return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
		};
		const srgb = (channel: number) => {
			const v = channel / 255;
			return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
		};
		const luminance = ([r, g, b]: [number, number, number]) =>
			0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
		const contrast = (fg: [number, number, number], bg: [number, number, number]) => {
			const l1 = luminance(fg);
			const l2 = luminance(bg);
			return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
		};

		const footerEl = document.querySelector<HTMLElement>('[data-testid="footer"]')!;
		const footerBg = parseRgb(getComputedStyle(footerEl).backgroundColor);
		// The cell the footer gives the brand: the wrapper's own parent.
		const wrapper = document.querySelector<HTMLElement>('[data-testid="footer-brand"]')!;
		const productEl = wrapper.querySelector<HTMLAnchorElement>(
			'a[data-slot="product-brand-name"]',
		)!;
		const madeByEl = wrapper.querySelector<HTMLElement>('[data-slot="made-by"]')!;
		const creditEl = madeByEl.querySelector<HTMLAnchorElement>('a')!;
		const productStyle = getComputedStyle(productEl);
		const madeByStyle = getComputedStyle(madeByEl);
		const creditStyle = getComputedStyle(creditEl);
		const dotEl = productEl.querySelector<HTMLElement>('[data-slot="product-mark-dot"]')!;
		const dotColor = getComputedStyle(dotEl).color;

		return {
			wrapper: box(wrapper),
			cell: box(wrapper.parentElement!),
			product: {
				text: (productEl.textContent ?? '').trim(),
				href: productEl.getAttribute('href'),
				box: box(productEl),
				fontSize: productStyle.fontSize,
				dotColor,
				clipped:
					productEl.scrollWidth > productEl.clientWidth + 1 ||
					productEl.scrollHeight > productEl.clientHeight + 1,
			},
			madeBy: {
				text: (madeByEl.textContent ?? '').trim(),
				box: box(madeByEl),
				fontSize: madeByStyle.fontSize,
				contrast: contrast(parseRgb(madeByStyle.color), footerBg),
				clipped: madeByEl.scrollWidth > madeByEl.clientWidth + 1,
			},
			credit: {
				text: (creditEl.textContent ?? '').trim(),
				href: creditEl.getAttribute('href'),
				target: creditEl.getAttribute('target'),
				rel: creditEl.getAttribute('rel'),
				box: box(creditEl),
				fontSize: creditStyle.fontSize,
				color: creditStyle.color,
				underline: creditStyle.textDecorationLine.includes('underline'),
				contrast: contrast(parseRgb(creditStyle.color), footerBg),
				clipped:
					creditEl.scrollWidth > creditEl.clientWidth + 1 ||
					creditEl.scrollHeight > creditEl.clientHeight + 1,
			},
			wordmarkCount: wrapper.querySelectorAll('[data-slot="wordmark"]').length,
			yesidLinkCount: footerEl.querySelectorAll('a[href*="yesid.dev"]').length,
			rootFont: getComputedStyle(document.documentElement).fontSize,
			footer: box(footerEl),
			viewportWidth: window.innerWidth,
			scrollX: window.scrollX,
		};
	});

async function settled(page: Page) {
	await expect(cluster(page)).toBeVisible();
	await page.evaluate(async () => {
		await document.fonts.ready;
	});
	let last = await metrics(page);
	for (let attempt = 0; attempt < 30; attempt++) {
		await page.evaluate(
			() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
		);
		const now = await metrics(page);
		if (JSON.stringify(now) === JSON.stringify(last)) return now;
		last = now;
	}
	return last;
}

// Keyboard arrival. A key press sets the keyboard modality (see the caller), then each link takes
// focus and the browser reveals it: the link must match :focus-visible, draw its ring, and its own
// centre point must resolve to the link rather than chrome covering it. WebKit leaves links out of
// its sequential tab order, so this path focuses each link directly instead of pretending Tab is
// portable; Enter still proves keyboard activation.
async function expectKeyboardReachable(link: Locator, name: string) {
	await link.focus();
	await expect(link, `${name} takes focus`).toBeFocused();
	await expect(link, `${name} is on screen`).toBeInViewport();
	const focus = await link.evaluate((element) => {
		const rect = element.getBoundingClientRect();
		const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);

		return {
			unobscured: hit === element || element.contains(hit),
		};
	});
	const ring = await link.evaluate(focusRing);
	expect(ring.visible, `${name} :focus-visible`).toBe(true);
	expect(ring.outline, `${name} focus ring`).toBe('solid');
	expect(ring.width, `${name} ring width`).toBeGreaterThanOrEqual(2);
	expect(focus.unobscured, `${name} not covered`).toBe(true);
}

async function expectBrandKeyboardOrder(page: Page) {
	// A key press first: the page opens at the top, and focus then scrolls forward into the footer.
	await page.keyboard.press('Home');
	await expectKeyboardReachable(product(page), 'product');
	await expect(product(page)).toHaveText(PRODUCT_NAME);
	await expectKeyboardReachable(madeByLink(page), 'made-by');
	await expect(madeByLink(page)).toHaveText('yesid.dev');
}

test('phone announcement state leaves footer links clear through hydration', async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 900 });
	let release!: () => void;
	const gate = new Promise<void>((resolve) => (release = resolve));
	await page.route('**/_app/immutable/**/*.js', async (route) => {
		await gate;
		await route.fallback();
	});
	try {
		await page.goto(localizeHref('/privacy', 'fr', 'octranspo'), { waitUntil: 'domcontentloaded' });
		await doubleText(page);
		await expect(page.locator('html[data-hydrated]')).toHaveCount(0);
		const chrome = page.locator('[data-slot="app-shell-chrome"]');
		if (!announcement.enabled) {
			await expect(chrome).toHaveCount(0);
		}
		await expect(
			page.getByTestId('footer').getByRole('link', { name: 'Feuille de route' }),
		).toHaveAttribute('href', '/fr/roadmap?provider=octranspo');
		// WebKit's fonts.ready also waits for the document load held by the hydration gate.
		await expect
			.poll(() =>
				page.evaluate(() => [...document.fonts].some((face) => face.status === 'loading')),
			)
			.toBe(false);
		await page.keyboard.press('Home');
		const link = product(page);
		await expectKeyboardReachable(link, 'product');

		release();
		await expect(page.locator('html[data-hydrated]')).toHaveCount(1);
		await expect(page.locator('[data-announcement-measured]')).toHaveCount(
			announcement.enabled ? 1 : 0,
		);
		if (!announcement.enabled) {
			await expect(chrome).toHaveCount(0);
		}
		await expect(link).toBeFocused();
		const unobscured = await link.evaluate((element) => {
			const rect = element.getBoundingClientRect();
			const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
			return hit === element || element.contains(hit);
		});
		expect(unobscured, 'hydration keeps the already-focused brand link clear').toBe(true);
		await expectKeyboardReachable(madeByLink(page), 'made-by');
	} finally {
		release();
	}
});

for (const locale of ['en', 'fr'] as const)
	test(`${locale} the link in the line under the brand shows the focus ring`, async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 900 });
		await page.goto(localizeHref('/privacy', locale, 'stm'));
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		const link = page.getByTestId('footer').locator('[data-slot="ai-note"] a');
		// A key press first: the browser then shows the ring on what takes focus.
		await page.keyboard.press('Tab');
		await link.focus();
		const ring = await link.evaluate(focusRing);
		expect(ring).toMatchObject({ visible: true, outline: 'solid' });
		expect(ring.width).toBeGreaterThanOrEqual(2);
	});

for (const brandCase of cases)
	test(`${brandCase.locale} ${brandCase.provider} ${brandCase.route} ${brandCase.width}px ${brandCase.scale}% footer brand holds its column`, async ({
		page,
	}) => {
		const { route, provider, locale, width, scale } = brandCase;
		await page.setViewportSize({ width, height: 900 });
		await page.goto(localizeHref(route, locale, provider));
		if (scale === 200) {
			// Text scaling is an input: raise the root and assert the computed size it lands on.
			await doubleText(page);
			await expect
				.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
				.toBe('32px');
		}

		// The Record sections above the footer can still change height during hydration.
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		if (route === '/') {
			// Every waiting card has filled in (a waiting card shows no words for its first 3 s).
			await expect(page.getByRole('main').locator('[data-record-pending]')).toHaveCount(0);
		}
		const measured = await settled(page);

		// Text size is an input, not a consequence: assert the emulated root it scales from.
		expect(measured.rootFont, 'root font').toBe(scale === 200 ? '32px' : '16px');
		expect(measured.wordmarkCount, 'no house wordmark in footer').toBe(0);
		expect(measured.yesidLinkCount, 'one yesid.dev link in footer').toBe(1);

		expect(measured.product.text).toBe(PRODUCT_NAME);
		await expect(product(page)).toHaveAccessibleName(PRODUCT_NAME);
		expect(measured.product.href).toBe(localizeHref('/', locale, provider));

		expect(measured.madeBy.text).toBe(locale === 'fr' ? 'Fait par yesid.dev' : 'Made by yesid.dev');
		expect(measured.madeBy.fontSize, 'made-by font size').toBe(scale === 200 ? '32px' : '16px');
		expect(measured.madeBy.contrast, 'made-by text contrast').toBeGreaterThanOrEqual(4.5);
		expect(measured.madeBy.clipped, 'made-by line clips').toBe(false);

		expect(measured.credit.text).toBe('yesid.dev');
		await expect(madeByLink(page)).toHaveAccessibleName(
			locale === 'fr'
				? 'yesid.dev (s’ouvre dans un nouvel onglet)'
				: 'yesid.dev (opens in a new tab)',
		);
		expect(measured.credit.href).toBe(YESID_HOUSE_LINK.href);
		expect(measured.credit.target).toBe('_blank');
		expect(measured.credit.rel).toBe('noopener');
		expect(measured.credit.fontSize, 'credit link font size').toBe(scale === 200 ? '32px' : '16px');
		expect(measured.credit.color, 'credit link uses brand orange').toBe(measured.product.dotColor);
		expect(measured.credit.underline, 'credit link is underlined').toBe(true);
		expect(measured.credit.contrast, 'credit link contrast').toBeGreaterThanOrEqual(4.5);

		const productFont = Number.parseFloat(measured.product.fontSize);
		if (scale === 100) expect(productFont, 'product font').toBe(24);
		else {
			// As large as 200% text asks for, up to the width of the column.
			expect(productFont, 'product font').toBeCloseTo(
				Math.min(48, measured.wrapper.width / 7.5),
				0,
			);
			expect(productFont, 'product font').toBeGreaterThan(24);
		}
		expect(measured.product.box.height, 'product link height').toBe(scale === 200 ? 64 : 44);
		expect([measured.product.clipped, measured.credit.clipped], 'labels clip').toEqual([
			false,
			false,
		]);

		// The wrapper fills the column the footer gives it and never leaves the page's width.
		expect(
			Math.abs(measured.wrapper.width - measured.cell.width),
			'wrapper fills column',
		).toBeLessThanOrEqual(1);
		expect(measured.wrapper.left).toBeGreaterThanOrEqual(measured.cell.left - 1);
		expect(measured.wrapper.right).toBeLessThanOrEqual(measured.cell.right + 1);
		for (const [name, link] of [
			['product', measured.product],
			['made-by', measured.credit],
		] as const) {
			expect(link.box.left, `${name} inside column`).toBeGreaterThanOrEqual(
				measured.wrapper.left - 1,
			);
			expect(link.box.right, `${name} inside column`).toBeLessThanOrEqual(
				measured.wrapper.right + 1,
			);
			expect(link.box.left, `${name} inside viewport`).toBeGreaterThanOrEqual(0);
			expect(link.box.right, `${name} inside viewport`).toBeLessThanOrEqual(measured.viewportWidth);
			expect(link.box.height, `${name} target`).toBeGreaterThanOrEqual(minimumTargetSize);
			expect(link.box.width, `${name} target`).toBeGreaterThanOrEqual(minimumTargetSize);
		}

		// The made-by line sits directly below the product name without overlapping its tap target.
		expect(measured.madeBy.box.top, 'made-by below product').toBeGreaterThanOrEqual(
			measured.product.box.bottom - 0.5,
		);
		expect(
			Math.abs(measured.madeBy.box.left - measured.product.box.left),
			'start aligned',
		).toBeLessThanOrEqual(1);

		// The AI note under the brand wraps inside the same column.
		const note = page.getByTestId('footer').locator('[data-slot="ai-note"]');
		await expect(note.getByRole('link')).toHaveAttribute('href', REPOSITORY_URL);
		const noteBox = (await note.boundingBox())!;
		expect(noteBox.x, 'note inside column').toBeGreaterThanOrEqual(measured.cell.left - 1);
		expect(noteBox.x + noteBox.width, 'note inside column').toBeLessThanOrEqual(
			measured.cell.right + 1,
		);
		expect(await note.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
		expect(measured.scrollX).toBe(0);
		expect(measured.footer.left).toBeGreaterThanOrEqual(0);
		expect(measured.footer.right).toBeLessThanOrEqual(measured.viewportWidth + 0.5);

		// Both links are keyboard reachable, visible on focus and not covered by other chrome.
		await expectBrandKeyboardOrder(page);

		// A representative narrow Privacy case also proves the product link goes home.
		if (route === '/privacy' && locale === 'en' && provider === 'stm' && scale === 200) {
			await product(page).focus();
			await expect(product(page)).toBeFocused();
			await page.keyboard.press('Enter');
			await expect
				.poll(() => {
					const url = new URL(page.url());
					return url.pathname + url.search;
				})
				.toBe(localizeHref('/', locale, provider));
		}
	});
