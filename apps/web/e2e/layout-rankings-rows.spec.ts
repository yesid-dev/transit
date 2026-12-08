import { expect } from '@playwright/test';
import { test } from './layout-test';
import { textDefects } from './layout-helpers';

const dates = 'recordFrom=2026-10-27&recordTo=2026-11-02';
const desktopWidths = [1280, 1366, 1440, 1600, 1920] as const;

for (const locale of ['en', 'fr'] as const) {
	const prefix = locale === 'fr' ? '/fr' : '';

	test(`${locale} rankings rows stay compact at 1440 and readable across desktop widths @layout`, async ({
		page,
	}, info) => {
		await page.goto(`${prefix}/rankings?provider=stm&kind=line&${dates}`);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
		await expect(page.locator('#ranking tbody tr').first()).toBeVisible();
		await page.evaluate(() => document.fonts.ready);

		const measureRow = () =>
			page.evaluate(() => {
				const row = document.querySelector('#ranking tbody tr')!;
				const lineCol = row.querySelector('th')!;
				const detail = row.querySelector('.ranking-detail')!;
				const doc = document.documentElement;
				return {
					rowHeight: Math.round(row.getBoundingClientRect().height),
					lineWidth: Math.round(lineCol.getBoundingClientRect().width),
					detailWidth: Math.round(detail.getBoundingClientRect().width),
					overflow: doc.scrollWidth - doc.clientWidth,
				};
			});

		// Measure 1920 first as the reference height, then verify the rail-constrained widths.
		await page.setViewportSize({ width: 1920, height: 1080 });
		await page.evaluate(
			() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
		);
		const ref1920 = await measureRow();
		expect(ref1920.overflow, `${locale} 1920px overflow`).toBeLessThanOrEqual(0);

		const byWidth: Record<number, Awaited<ReturnType<typeof measureRow>>> = { 1920: ref1920 };
		for (const width of [1280, 1366, 1440, 1600] as const) {
			await page.setViewportSize({ width, height: 900 });
			await page.evaluate(
				() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
			);
			const reading = await measureRow();
			byWidth[width] = reading;
			expect(reading.overflow, `${locale} ${width}px overflow`).toBeLessThanOrEqual(0);
			// The line description takes the full Line column width rather than sitting in a narrow gutter.
			expect(
				reading.detailWidth,
				`${locale} ${width}px description spans Line column`,
			).toBeGreaterThanOrEqual(reading.lineWidth - 24);
		}

		// At 1440 the row stays close to the 1920 height instead of collapsing into a tall column.
		const at1440 = byWidth[1440]!;
		expect(at1440.lineWidth, `${locale} 1440px Line column width`).toBeGreaterThanOrEqual(320);
		expect(
			at1440.rowHeight,
			`${locale} 1440px row height (${at1440.rowHeight}px vs 1920px ${ref1920.rowHeight}px)`,
		).toBeLessThanOrEqual(Math.max(ref1920.rowHeight + 55, 160));

		// At 200% text, every desktop width stays free of sideways overflow and broken words.
		await page.addStyleTag({ content: 'html { font-size: 200% }' });
		for (const width of desktopWidths) {
			await page.setViewportSize({ width, height: 900 });
			await page.evaluate(
				() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
			);
			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			);
			expect(overflow, `${locale} ${width}px 200% text overflow`).toBeLessThanOrEqual(0);
			expect(await textDefects(page), `${locale} ${width}px 200% text defects`).toEqual([]);
		}

		await info.attach(`rankings-rows-${locale}`, {
			body: JSON.stringify(byWidth),
			contentType: 'application/json',
		});
	});
}
