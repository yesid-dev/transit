import { expect, type Locator, type Page } from '@playwright/test';
import { test } from './layout-test';
import { focusRing, waitForFrameClearance } from './layout-helpers';
import { navPillCopy } from '../src/lib/i18n/messages';
import { localizeHref } from '../src/lib/i18n/routing';

async function targetFits(control: Locator, page: Page) {
	await expect(control).toBeVisible();
	const box = (await control.boundingBox())!;
	expect(box.width).toBeGreaterThanOrEqual(44);
	expect(box.height).toBeGreaterThanOrEqual(44);
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
}

async function pillFits(pill: Locator) {
	const box = (await pill.boundingBox())!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(
		await pill.evaluate(() => document.documentElement.clientWidth),
	);
}

// The header's brand is the product name alone, on one line. The markup holds no house mark, no
// divider beside the name and no link to yesid.dev, hidden or not.
async function productNameAlone(pill: Locator) {
	const brand = pill.locator('[data-slot="product-brand"]');
	const name = brand.locator('[data-slot="product-brand-name"]');
	await expect(name).toBeVisible();
	await singleLine(name);
	await expect(name).toHaveAccessibleName('Transit Stats');
	await expect(name).toHaveText('Transit Stats');
	// The space between the words is drawn as a dot.
	expect(
		await name
			.locator('[data-slot="product-mark-dot"]')
			.evaluate((dot) => getComputedStyle(dot, '::before').content),
	).toBe('"."');
	await expect(brand.locator('> *')).toHaveCount(1);
	await expect(pill.locator('a[href*="yesid.dev"]')).toHaveCount(0);
}

test('the header name has the brand orange in its dot and in its keyboard focus ring', async ({
	page,
}) => {
	await page.goto(localizeHref('/privacy', 'en', 'stm'));
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	const name = page.locator('header [data-slot="product-brand-name"]');
	const orange = await name.evaluate((element) => {
		const probe = element.appendChild(document.createElement('i'));
		probe.style.color = 'var(--primary)';
		const { color } = getComputedStyle(probe);
		probe.remove();
		return color;
	});
	expect(
		await name
			.locator('[data-slot="product-mark-dot"]')
			.evaluate((dot) => getComputedStyle(dot, '::before').color),
	).toBe(orange);
	// A key press first: the browser then shows the ring on what takes focus.
	await page.keyboard.press('Tab');
	await name.focus();
	const ring = await name.evaluate(focusRing);
	expect(ring).toMatchObject({ visible: true, outline: 'solid' });
	expect(ring.width).toBeGreaterThanOrEqual(2);
	expect(await name.evaluate((element) => getComputedStyle(element).outlineColor)).toBe(orange);
});

async function singleLine(label: Locator) {
	expect(
		await label.evaluate((element) => {
			// The lines its text stands on: a mark is several inline pieces on one line.
			const lines = new Set<number>();
			const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			while (texts.nextNode()) {
				const range = document.createRange();
				range.selectNodeContents(texts.currentNode);
				for (const box of range.getClientRects()) lines.add(Math.round(box.bottom));
			}
			return lines.size;
		}),
	).toBe(1);
}

for (const [surface, path] of [
	['default', '/'],
	// November 17 is held by the Daily report streaming fixture. Pin this
	// navbar check to the normal Record period so it never picks up that hold.
	['Record', '/receipt?recordFrom=2026-11-18&recordTo=2026-11-20'],
] as const) {
	test(`French navbar stays on one row on phones on the ${surface} page`, async ({
		page,
	}, info) => {
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
		const navigation: { width: number; loadMs: number }[] = [];
		for (const width of [320, 360, 375, 390, 414]) {
			await page.setViewportSize({ width, height: 844 });
			const start = performance.now();
			const response = await page.goto(localizeHref(path, 'fr', 'stm'));
			navigation.push({ width, loadMs: Math.round(performance.now() - start) });
			expect(response?.status()).toBe(200);
			await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
			await waitForFrameClearance(page);

			const pill = page.getByTestId('nav-pill');
			await pillFits(pill);
			const controls = [
				pill.locator('[data-slot="product-brand"]'),
				pill.getByRole('button', { name: /Rechercher/ }),
				pill.getByTestId('theme-toggle'),
				pill.getByTestId('language-toggle'),
				pill.getByTestId('nav-menu-toggle'),
			];
			const centers = [];
			for (const control of controls) {
				await targetFits(control, page);
				const box = (await control.boundingBox())!;
				centers.push(box.y + box.height / 2);
			}
			expect(
				Math.max(...centers) - Math.min(...centers),
				`${path} at ${width}px`,
			).toBeLessThanOrEqual(1);
			await productNameAlone(pill);
			// "Transit |": the name does not touch the divider after it, at the 320px floor too.
			const gap = await pill.evaluate((element) => {
				const name = element
					.querySelector('[data-slot="product-brand-name"]')!
					.getBoundingClientRect();
				const next = [...element.querySelectorAll('.nav-divider')]
					.map((divider) => divider.getBoundingClientRect())
					.find((box) => box.width > 0 && box.left >= name.right);
				return next ? next.left - name.right : null;
			});
			expect(gap, `${path} divider after the name at ${width}px`).not.toBeNull();
			expect(gap!, `${path} gap after the name at ${width}px`).toBeGreaterThanOrEqual(
				width < 340 ? 1.5 : 3.5,
			);
		}
		await info.attach('navbar-navigation', {
			body: JSON.stringify(navigation),
			contentType: 'application/json',
		});
	});
}

// Owner ruling (16 November 2026): grouped menus read as organized columns from 768px and as one
// column below it. Layout offsets, not client rects, so the menu's opening transform cannot skew them.
async function menuLayout(page: Page) {
	return page.evaluate(() => {
		const rows = new Map<number, DOMRect[]>();
		for (const group of document.querySelectorAll('[role="dialog"] [data-slot="menu-group"]')) {
			const box = group.getBoundingClientRect();
			const top = Math.round(box.top);
			rows.set(top, [...(rows.get(top) ?? []), box]);
		}
		const viewport = document.documentElement.clientWidth;
		const lines = [...document.querySelectorAll('[role="dialog"] .menu-label')].map((label) => {
			const range = document.createRange();
			range.selectNodeContents(label);
			return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
		});
		const row = [...rows.values()];
		const pill = document.querySelector('[data-testid="nav-pill"]')?.getBoundingClientRect();
		const overlay = document.querySelector('.menu-overlay')?.getBoundingClientRect();
		return {
			counts: row.map((boxes) => boxes.length),
			outer: row.map((boxes) => [boxes[0]!.left, viewport - boxes.at(-1)!.right]),
			lefts: row.map((boxes) => boxes.map((box) => box.left)),
			gaps: row.flatMap((boxes) =>
				boxes.slice(1).map((box, index) => box.left - boxes[index]!.right),
			),
			overlayGap: pill && overlay ? Math.round(overlay.top - pill.bottom) : null,
			lines,
		};
	});
}

// The owner also asked for uniform optical space on both sides of every navbar `|`. Measure the
// visual ink-box edges (text glyphs, SVG icons, or bordered inputs) rather than 44px hit targets,
// covering every .nav-divider and .nav-network::before.
async function pillDividerGaps(page: Page) {
	return page.evaluate(() => {
		const isHidden = (element: Element | null): boolean => {
			for (
				let node: Element | null = element;
				node && node !== document.body;
				node = node.parentElement
			) {
				const style = getComputedStyle(node);
				if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
					return true;
				}
				if (node.classList.contains('sr-only')) return true;
			}
			return false;
		};
		const shown = (element: Element | null): element is HTMLElement => {
			if (!(element instanceof HTMLElement)) return false;
			if (isHidden(element)) return false;
			// An out-of-flow control (Transit drops the provider row below the pill on phones)
			// does not set the flow space beside a divider.
			if (['absolute', 'fixed'].includes(getComputedStyle(element).position)) return false;
			return element.getBoundingClientRect().width > 0.5;
		};
		const inkBox = (element: HTMLElement): { left: number; right: number } => {
			const input = element.matches('input')
				? element
				: element.querySelector<HTMLElement>('input.nav-search-input');
			if (input && !isHidden(input)) {
				const rect = input.getBoundingClientRect();
				if (rect.width > 0.5) return { left: rect.left, right: rect.right };
			}
			const rects: DOMRect[] = [];
			for (const svg of element.querySelectorAll('svg')) {
				if (isHidden(svg)) continue;
				const rect = svg.getBoundingClientRect();
				if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
			}
			const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
			for (let text = walker.nextNode(); text; text = walker.nextNode()) {
				if (!text.textContent?.trim()) continue;
				const owner = text.parentElement;
				if (!owner || isHidden(owner) || owner.closest('svg, select, option')) continue;
				const range = document.createRange();
				range.selectNodeContents(text);
				for (const rect of range.getClientRects()) {
					if (rect.width > 0.5 && rect.height > 0.5) rects.push(rect);
				}
			}
			if (rects.length === 0) {
				const rect = element.getBoundingClientRect();
				return { left: rect.left, right: rect.right };
			}
			return {
				left: Math.min(...rects.map((r) => r.left)),
				right: Math.max(...rects.map((r) => r.right)),
			};
		};
		type Direction = 'previous' | 'next';
		const boundary = (element: Element, step: Direction): HTMLElement | null => {
			if (shown(element)) {
				// Descend into pure layout wrappers (.nav-links, .nav-search, .nav-network, .nav-trailing)
				// so we measure the actual adjacent control (e.g. last link or first icon button).
				if (
					element.matches('.nav-links, .nav-search, .nav-network, .nav-trailing, .pill-controls') ||
					(element.tagName === 'SPAN' && element.hasAttribute('data-priority'))
				) {
					const children = Array.from(element.children);
					if (step === 'previous') children.reverse();
					for (const child of children) {
						if (child.matches('.nav-divider')) continue;
						const candidate = boundary(child, step);
						if (candidate) return candidate;
					}
					return null;
				}
				return element;
			}
			if (getComputedStyle(element).display !== 'contents') return null;
			const children = Array.from(element.children);
			if (step === 'previous') children.reverse();
			for (const child of children) {
				if (child.matches('.nav-divider')) continue;
				const candidate = boundary(child, step);
				if (candidate) return candidate;
			}
			return null;
		};
		const neighbour = (element: Element, step: Direction): HTMLElement | null => {
			const sibling = step === 'next' ? 'nextElementSibling' : 'previousElementSibling';
			for (let node = element[sibling]; node; node = node[sibling]) {
				const candidate = boundary(node, step);
				if (candidate) return candidate;
			}
			return null;
		};

		const pill = document.querySelector<HTMLElement>('[data-testid="nav-pill"]')!;
		const entries: Array<{
			label: string;
			left: number | null;
			right: number | null;
			boxRightGap: number | null;
			splitSpace: number;
			adjacentIconRight: boolean;
		}> = [];

		for (const divider of [...pill.querySelectorAll('.nav-divider')].filter(shown)) {
			const box = divider.getBoundingClientRect();
			const parent = divider.parentElement!;
			const before = neighbour(divider, 'previous') ?? neighbour(parent, 'previous');
			const after = neighbour(divider, 'next') ?? neighbour(parent, 'next');
			const beforeInk = before ? inkBox(before) : null;
			const afterInk = after ? inkBox(after) : null;
			const splitSpace = parseFloat(getComputedStyle(divider).marginLeft) || 0;
			entries.push({
				label: divider.className,
				left: beforeInk ? box.left - beforeInk.right : null,
				right: afterInk ? afterInk.left - box.right : null,
				boxRightGap: after ? after.getBoundingClientRect().left - box.right : null,
				splitSpace,
				adjacentIconRight: Boolean(
					after?.matches('[data-slot="nav-compact-search"], [data-slot="theme-toggle"]'),
				),
			});
		}

		// Also measure SiteHeader's `.nav-network::before` pseudo-element divider on desktop.
		const navNetwork = pill.querySelector<HTMLElement>('[data-slot="site-header-network"]');
		if (navNetwork && shown(navNetwork)) {
			const beforeStyle = getComputedStyle(navNetwork, '::before');
			const dividerWidth = parseFloat(beforeStyle.width);
			if (beforeStyle.display !== 'none' && beforeStyle.content !== 'none' && dividerWidth > 0.5) {
				const marginLeft = parseFloat(beforeStyle.marginLeft) || 0;
				const netRect = navNetwork.getBoundingClientRect();
				const divLeft = netRect.left + marginLeft;
				const divRight = divLeft + dividerWidth;
				const before = neighbour(navNetwork, 'previous');
				const after = boundary(navNetwork, 'next');
				const beforeInk = before ? inkBox(before) : null;
				const afterInk = after ? inkBox(after) : null;
				entries.push({
					label: 'nav-network::before',
					left: beforeInk ? divLeft - beforeInk.right : null,
					right: afterInk ? afterInk.left - divRight : null,
					boxRightGap: after ? after.getBoundingClientRect().left - divRight : null,
					splitSpace: marginLeft,
					adjacentIconRight: false,
				});
			}
		}

		return entries;
	});
}

for (const locale of ['en', 'fr'] as const)
	test(`${locale} shell keeps its labelled search and both toggles at every header width`, async ({
		page,
	}) => {
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
		const copy = navPillCopy[locale];
		for (const width of [320, 360, 390, 480, 767, 768, 1024, 1206, 1280, 1440, 1920]) {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(localizeHref('/privacy?provider=stm', locale));
			await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
			const pill = page.getByTestId('nav-pill');
			await pillFits(pill);
			await productNameAlone(pill);

			if (width >= 1024) {
				// The kit places the city visually before moving its DOM node into desktop Tab order.
				await expect
					.poll(() =>
						pill
							.locator('[data-slot="site-header-network"]')
							.evaluate(
								(city) =>
									getComputedStyle(city).position === 'absolute' ||
									city.nextElementSibling?.classList.contains('nav-trailing') === true,
							),
					)
					.toBe(true);
			}

			// Every `|` keeps uniform visual ink-box spacing on both sides. Below 768px the 44px icon
			// hit target on the right of the trailing divider imposes a minimum ~13.5px optical inset
			// while splitSpace shrinks to 2..10px, so its right margin clamps cleanly at 0px.
			const gaps = await pillDividerGaps(page);
			expect(gaps.length, `visible dividers at ${width}px`).toBeGreaterThan(0);
			for (const gap of gaps) {
				expect(gap.left, `${width}px ${gap.label} left ink gap`).not.toBeNull();
				expect(gap.right, `${width}px ${gap.label} right ink gap`).not.toBeNull();
				expect(Math.min(gap.left!, gap.right!)).toBeGreaterThan(0);
				if (gap.adjacentIconRight && gap.splitSpace < 14) {
					expect(
						gap.boxRightGap!,
						`${width}px ${gap.label} trimmed right margin before 44px icon`,
					).toBeLessThanOrEqual(1);
				} else {
					expect(
						Math.abs(gap.left! - gap.right!),
						`${width}px ${gap.label} optical ink gaps (left=${gap.left?.toFixed(1)}, right=${gap.right?.toFixed(1)})`,
					).toBeLessThanOrEqual(2.5);
				}
			}
			const theme = pill.getByRole('switch', { name: copy.theme });
			const language = pill.getByTestId('language-toggle');
			const menu = pill.getByRole('button', { name: copy.openMenu, exact: true });
			for (const control of [theme, language, menu]) await targetFits(control, page);
			// The toggle is named by the language it leads to (yesid.design 0.58.1).
			await expect(language).toHaveAccessibleName(
				new RegExp(copy.names[locale === 'en' ? 'fr' : 'en']),
			);
			const refresh = pill.getByRole('button', { name: copy.refresh, exact: true });
			await expect(refresh).toHaveCount(0);
			if (width < 1024) {
				const search = pill.getByRole('button', { name: copy.searchAria.all, exact: true });
				await targetFits(search, page);
				// An icon button, as on yesid.dev: it leaves the product name its room.
				await expect(search).toHaveText('');
			} else if (width < 1280) {
				// Beside the page links the search is the icon button that opens the sheet.
				const search = pill.getByRole('button', { name: copy.searchAria.all, exact: true });
				await targetFits(search, page);
				await expect(search).toHaveText('');
				await expect(pill.getByRole('combobox', { name: copy.searchAria.all })).toHaveCount(0);
			}
			await menu.focus();
			await page.keyboard.press('Enter');
			await expect(page.getByRole('dialog', { name: copy.menu })).toBeVisible();
			// One collapsible column below 768px. From 768px to 1279px the four groups align on a
			// 2x2 CSS Grid; from 1280px they sit on one centered row with equal gaps.
			const wrappedRows: Record<number, number[]> = { 768: [2, 2], 1024: [2, 2], 1206: [2, 2] };
			const layout = await menuLayout(page);
			expect(layout.counts, `${width}px menu rows`).toEqual(
				width < 768 ? [1, 1, 1, 1] : (wrappedRows[width] ?? [4]),
			);
			if (width < 1024) {
				expect(
					layout.overlayGap,
					`${width}px compact overlay gap below pill`,
				).toBeGreaterThanOrEqual(15);
				expect(layout.overlayGap, `${width}px compact overlay gap below pill`).toBeLessThanOrEqual(
					20,
				);
			}
			if (width >= 768) {
				expect(layout.lines, `${width}px menu labels on one line`).toEqual(
					layout.lines.map(() => 1),
				);
				for (const [left, right] of layout.outer)
					expect(Math.abs(left! - right!), `${width}px menu row centred`).toBeLessThanOrEqual(1);
				for (const gap of layout.gaps)
					expect(Math.abs(gap - layout.gaps[0]!), `${width}px menu gaps`).toBeLessThanOrEqual(1);
				if (layout.lefts.length === 2) {
					expect(
						Math.abs(layout.lefts[0]![0]! - layout.lefts[1]![0]!),
						`${width}px column 1 aligned`,
					).toBeLessThanOrEqual(1);
					expect(
						Math.abs(layout.lefts[0]![1]! - layout.lefts[1]![1]!),
						`${width}px column 2 aligned`,
					).toBeLessThanOrEqual(1);
				}
			}
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
				width,
			);
			await pillFits(pill);
			await productNameAlone(pill);
			await expect(refresh).toHaveCount(0);
			await expect(
				pill.getByRole('button', { name: copy.searchAria.all, exact: true }),
			).toBeHidden();
			for (const control of [theme, language]) await targetFits(control, page);
			await expect(page.getByTestId('theme-toggle')).toHaveCount(1);
			await expect(page.getByTestId('language-toggle')).toHaveCount(1);
			await page.keyboard.press('Escape');
			await expect(menu).toBeFocused();
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
				width,
			);
			await expect(page.getByTestId('footer').getByText(/^(SYSTEM|SYSTÈME)/)).toHaveCount(0);
		}
	});

for (const locale of ['en', 'fr'] as const)
	test(`${locale} the product name stands alone at 600px, with the phone menu open and at 200% text`, async ({
		page,
	}) => {
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
		await page.setViewportSize({ width: 600, height: 844 });
		await page.goto(localizeHref('/privacy?provider=stm', locale));
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		const pill = page.getByTestId('nav-pill');
		const fits = async () => {
			await pillFits(pill);
			await productNameAlone(pill);
		};
		await fits();

		await page.setViewportSize({ width: 390, height: 844 });
		await pill.getByTestId('nav-menu-toggle').click();
		await expect(page.getByRole('dialog', { name: navPillCopy[locale].menu })).toBeVisible();
		await fits();
		await page.keyboard.press('Escape');
		await expect(page.getByRole('dialog')).toHaveCount(0);

		// The name takes the pill's first row at this size, and stays inside the pill.
		await page.setViewportSize({ width: 320, height: 844 });
		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		await expect(page.locator('html')).toHaveCSS('font-size', '32px');
		await fits();
		const outer = (await pill.boundingBox())!;
		const name = (await pill.locator('[data-slot="product-brand-name"]').boundingBox())!;
		expect(name.x).toBeGreaterThanOrEqual(outer.x);
		expect(name.x + name.width).toBeLessThanOrEqual(outer.x + outer.width);
	});
