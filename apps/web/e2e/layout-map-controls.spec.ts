import { test } from './layout-test';
import { expect, type Locator } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {
	closeMapControls,
	openMapControls,
	openMapLegend,
	closeMapInView,
} from './map-frame-controls';
import { defined } from '../src/tests/defined';

async function expectSingleRailScroll(target: Locator, slot: string) {
	const layout = await target.evaluate((element) => {
		const rail = element.closest('.app-frame-controls-rail, [data-slot="map-mobile-sheet"]')!;
		const scrollOwners: string[] = [];
		let fitsInline = true;
		for (let node: Element | null = element; node; node = node.parentElement) {
			if (/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) {
				scrollOwners.push(node.getAttribute('data-slot') ?? 'unlabeled');
			}
			fitsInline &&= node.scrollWidth <= node.clientWidth + 1;
			if (node === rail) break;
		}
		return { scrollOwners, fitsInline };
	});
	expect(layout).toEqual({ scrollOwners: [slot], fitsInline: true });
}

for (const locale of ['en', 'fr'] as const) {
	test(`${locale} map filters and legend share one scrolling rail @layout`, async ({
		page,
		viewport,
	}) => {
		const phone = viewport!.width < 1024;
		const controlsSlot = phone ? 'surface-rail-body' : 'surface-rail';
		const legendSlot = phone ? 'map-mobile-secondary-scroll' : 'surface-rail';
		const widths = viewport!.width === 1440 ? [1440, 1024] : [viewport!.width];
		const trigger = page.locator('[data-map-filter-trigger]:visible');
		const scroller = phone
			? page.locator(`[data-slot="${controlsSlot}"]`)
			: page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
		const legendScroller = phone ? page.locator(`[data-slot="${legendSlot}"]`) : scroller;
		for (const width of widths) {
			await page.setViewportSize({ width, height: viewport!.height });
			await page.goto(`${locale === 'fr' ? '/fr' : ''}/map?provider=stm`);
			await openMapControls(page);
			await expect(trigger).toHaveAttribute('aria-expanded', 'false');
			await expectSingleRailScroll(trigger, controlsSlot);
			await trigger.press('Enter');
			await expect(trigger).toHaveAttribute('aria-expanded', 'true');
			const status = scroller.locator('[data-filter-group="status"]');
			const group = status.locator('[data-slot="map-filter-trigger"]');
			if ((await group.getAttribute('aria-expanded')) === 'false') await group.press('Enter');
			const options = status.getByRole('checkbox');
			await expect(options.last()).toBeVisible();
			await options.nth(-2).focus();
			await page.keyboard.press('Tab');
			const last = options.last();
			await expect(last).toBeFocused();
			await expectSingleRailScroll(last, controlsSlot);
			await expect
				.poll(() =>
					last.evaluate(
						(element, selector) => {
							const scroll = element.closest(selector)!.getBoundingClientRect();
							const focus = element.getBoundingClientRect();
							return focus.top >= scroll.top - 1 && focus.bottom <= scroll.bottom + 1;
						},
						phone ? `[data-slot="${controlsSlot}"]` : '.app-frame-controls-rail',
					),
				)
				.toBe(true);

			if (phone) await openMapLegend(page);
			const legend = legendScroller.locator('[data-map-legend]');
			await expect(legend).toBeVisible();
			await expectSingleRailScroll(legend, legendSlot);
			if (phone) await openMapControls(page);
			await trigger.press('Enter');
			await expect(trigger).toHaveAttribute('aria-expanded', 'false');
			await expect(trigger).toBeFocused();
			await expectSingleRailScroll(trigger, controlsSlot);
		}
	});
}

for (const provider of ['stm', 'octranspo'])
	for (const locale of ['en', 'fr']) {
		test(`${provider} ${locale} map controls align and work by keyboard @layout`, async ({
			page,
		}) => {
			await page.goto(`${locale === 'fr' ? '/fr' : ''}/map?provider=${provider}`, {
				waitUntil: 'networkidle',
			});
			await openMapControls(page);
			await page.locator('[data-map-filter-trigger]').click();
			const panel = page.locator('.map-filters:visible');
			const stop = panel.getByRole('checkbox', {
				name: locale === 'fr' ? 'Arrêt' : 'Stop',
				exact: true,
			});
			await expect(stop).toHaveAttribute('aria-checked', 'true');
			const vehicle = panel.getByRole('checkbox', {
				name: locale === 'fr' ? 'Véhicule' : 'Vehicle',
				exact: true,
			});
			await expect(vehicle).toHaveAttribute('aria-checked', 'true');
			await expect(panel.locator('[data-filter-group="active"]')).toHaveCount(0);
			await expect(page).not.toHaveURL(/[?&]entity=/);

			await vehicle.press('Space');
			await expect(vehicle).toHaveAttribute('aria-checked', 'false');
			await expect(stop).toHaveAttribute('aria-checked', 'true');
			await expect(page).toHaveURL(/[?&]entity=stop(?:&|$)/);
			await vehicle.press('Enter');
			await expect(vehicle).toHaveAttribute('aria-checked', 'true');
			await expect(stop).toHaveAttribute('aria-checked', 'true');
			await expect(page).not.toHaveURL(/[?&]entity=/);

			await stop.press('Enter');
			await expect(stop).toHaveAttribute('aria-checked', 'false');
			await expect(vehicle).toHaveAttribute('aria-checked', 'true');
			await expect(page).toHaveURL(/[?&]entity=vehicle(?:&|$)/);
			await stop.press('Space');
			await expect(stop).toHaveAttribute('aria-checked', 'true');
			await expect(vehicle).toHaveAttribute('aria-checked', 'true');
			await expect(page).not.toHaveURL(/[?&]entity=/);
			const heading = panel.locator(
				'[data-filter-group="markers"] [data-slot="map-filter-trigger"]',
			);
			const row = await stop.boundingBox();
			const header = await heading.boundingBox();
			expect(Math.abs(row!.x - header!.x)).toBeLessThan(1);
			expect(Math.abs(row!.width - header!.width)).toBeLessThan(1);
			expect(row!.height).toBeGreaterThanOrEqual(44);
			expect(await stop.evaluate((el) => getComputedStyle(el).borderRadius)).toBe('0px');
			expect((await new AxeBuilder({ page }).include('.map-filters').analyze()).violations).toEqual(
				[],
			);
		});
	}

for (const locale of ['en', 'fr'])
	test(`${locale} map legend has its own aligned surface @layout`, async ({ page }) => {
		await page.goto(`${locale === 'fr' ? '/fr' : ''}/map`, { waitUntil: 'networkidle' });
		const phone = page.viewportSize()!.width < 1024;
		const name = locale === 'fr' ? 'Légende' : 'Legend';
		const card = page.locator(`[data-map-legend="${phone ? 'phone' : 'desktop'}"]`);
		if (phone) {
			const opener = page.locator('[data-slot="map-mobile-primary-trigger"]');
			await expect(opener).toBeVisible();
			const button = (await opener.boundingBox())!;
			expect(button.height).toBeGreaterThanOrEqual(44);
			await openMapLegend(page);
		} else {
			const panel = (await page.locator('[data-frame-controls="desktop"]').boundingBox())!;
			const box = (await card.boundingBox())!;
			expect(box.y).toBeGreaterThan(panel.y + panel.height);
			expect(Math.abs(box.x - panel.x)).toBeLessThanOrEqual(1);
			expect(Math.abs(box.width - panel.width)).toBeLessThanOrEqual(1);
		}
		await expect(card.getByRole('list').first()).toBeVisible();
		const geometry = await card.evaluate((root) => {
			const box = root.getBoundingClientRect();
			const rows = [...root.querySelectorAll('ul > li')];
			return {
				x: box.x,
				right: box.right,
				top: box.top,
				bottom: box.bottom,
				centres: rows.map((row) => {
					const mark = row.firstElementChild!.getBoundingClientRect();
					return mark.x + mark.width / 2;
				}),
				labels: rows.map((row) => row.lastElementChild!.getBoundingClientRect().x),
				clipped: [root, ...rows].some((row) => row.scrollWidth > row.clientWidth + 1),
			};
		});
		const centre = defined(geometry.centres[0], 'the first mark');
		const label = defined(geometry.labels[0], 'the first label');
		for (const value of geometry.centres) expect(Math.abs(value - centre)).toBeLessThanOrEqual(1);
		for (const value of geometry.labels) expect(Math.abs(value - label)).toBeLessThanOrEqual(1);
		expect(geometry.clipped).toBe(false);
		expect(geometry.x).toBeGreaterThanOrEqual(0);
		expect(geometry.right).toBeLessThanOrEqual(page.viewportSize()!.width);
		expect(geometry.top).toBeGreaterThanOrEqual(0);
		if (phone) {
			const surface = page.locator('[data-slot="map-mobile-sheet"]');
			expect(
				(await surface.boundingBox())!.y + (await surface.boundingBox())!.height,
			).toBeLessThanOrEqual(page.viewportSize()!.height);
		} else {
			const rail = page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
			const [cardBox, railBox] = await Promise.all([card.boundingBox(), rail.boundingBox()]);
			expect(railBox!.y + railBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
			if (cardBox!.y + cardBox!.height > railBox!.y + railBox!.height + 1) {
				await expect(rail.locator('[data-slot="map-rail-scroll-cue"]')).toBeVisible();
				await rail.evaluate((node) => {
					node.scrollTop = node.scrollHeight;
				});
			}
			const scrolledCard = (await card.boundingBox())!;
			expect(scrolledCard.y).toBeGreaterThanOrEqual(railBox!.y - 1);
			expect(scrolledCard.y + scrolledCard.height).toBeLessThanOrEqual(
				railBox!.y + railBox!.height + 1,
			);
			expect(scrolledCard.y + scrolledCard.height).toBeLessThanOrEqual(page.viewportSize()!.height);
		}
		expect(
			(
				await new AxeBuilder({ page })
					.include(`[data-map-legend="${phone ? 'phone' : 'desktop'}"]`)
					.analyze()
			).violations,
		).toEqual([]);
		if (phone) {
			await closeMapInView(page);
			await expect(card).toBeHidden();
			await openMapControls(page);
			await closeMapControls(page);
			await openMapLegend(page);
			await expect(card).toBeVisible();
		} else {
			await card.getByRole('button', { name }).click();
			await expect(card.getByRole('button', { name })).toHaveAttribute('aria-expanded', 'false');
			await expect(card.getByRole('list')).toBeHidden();
			expect((await card.boundingBox())!.height).toBeLessThan(geometry.bottom - geometry.top);
		}
	});

for (const locale of ['en', 'fr'] as const)
	test(`${locale} every map menu card fits a 320 px phone at 200% text @layout`, async ({
		page,
		viewport,
	}) => {
		test.skip(viewport!.width !== 390, 'one phone project measures the narrow sheet');
		await page.setViewportSize({ width: 320, height: viewport!.height });
		await page.goto(
			`${locale === 'fr' ? '/fr' : ''}/map?provider=stm&frameMode=record&mapLayer=stops`,
		);
		await openMapControls(page);
		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		const sheet = page.locator('[data-slot="surface-rail-mobile"] [data-frame-controls="mobile"]');
		await expect(sheet).toBeVisible();
		// Open every card the reader may have closed, so each body is measured.
		for (const toggle of await sheet.locator('.rail-card__toggle[aria-expanded="false"]').all())
			await toggle.click();
		await expect(sheet.locator('.rail-card__toggle[aria-expanded="false"]')).toHaveCount(0);
		await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
		const defects = await sheet.evaluate((root) => {
			const edge = root.getBoundingClientRect();
			const found: string[] = [];
			const name = (node: Element) =>
				`${node.tagName.toLowerCase()}.${[...node.classList].slice(0, 2).join('.')} "${(node.textContent ?? '').trim().slice(0, 24)}"`;
			for (const node of root.querySelectorAll<HTMLElement>(
				'[data-slot="controls-rail"], .rail-card__toggle, .controls-rail__label, .controls-rail__body > *, .segmented-choice, .segmented-choice-segment',
			)) {
				if (!node.getClientRects().length) continue;
				const box = node.getBoundingClientRect();
				if (box.left < edge.left - 1 || box.right > edge.right + 1)
					found.push(`${name(node)} outside the sheet by ${Math.round(box.right - edge.right)} px`);
				if (
					node.scrollWidth > node.clientWidth + 1 &&
					getComputedStyle(node).overflowX !== 'visible'
				)
					found.push(`${name(node)} clips ${node.scrollWidth - node.clientWidth} px`);
				const card = node.closest('[data-slot="controls-rail"]');
				if (card && card !== node) {
					const cardBox = card.getBoundingClientRect();
					if (box.right > cardBox.right + 1)
						found.push(
							`${name(node)} past its card by ${Math.round(box.right - cardBox.right)} px`,
						);
				}
			}
			return found;
		});
		expect(defects).toEqual([]);
		const layers = sheet.locator('.record-layer-choice .segmented-choice-segment');
		await expect(layers).toHaveCount(5);
		// One choice per row once the longest layer word cannot share a row.
		const lefts = await layers.evaluateAll((nodes) =>
			nodes.map((node) => Math.round(node.getBoundingClientRect().left)),
		);
		expect(new Set(lefts).size).toBe(1);
	});
