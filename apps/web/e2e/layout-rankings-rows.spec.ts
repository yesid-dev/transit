import { expect } from '@playwright/test';
import { test } from './layout-test';
import { textDefects } from './layout-helpers';

const dates = 'recordFrom=2026-10-27&recordTo=2026-11-02';
const stopsDates = 'recordFrom=2026-11-08&recordTo=2026-11-14';
const desktopWidths = [1280, 1366, 1440, 1600, 1920] as const;

for (const locale of ['en', 'fr'] as const) {
	const prefix = locale === 'fr' ? '/fr' : '';

	test(`${locale} rankings rows stay compact at 1440 and readable across desktop widths @layout`, async ({
		page,
	}, info) => {
		await page.goto(`${prefix}/rankings?provider=stm&kind=line&${dates}`);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '', { timeout: 15_000 });
		await expect(page.locator('#ranking tbody tr').first()).toBeVisible();
		await page.evaluate(() => document.fonts.ready);

		const measureRow = () =>
			page.evaluate(() => {
				const row = document.querySelector('#ranking tbody tr')!;
				const lineCol = row.querySelector('th')!;
				const cell = row.querySelector('.name-cell')!;
				const plate = row.querySelector('.name-cell .plate')!;
				const label = row.querySelector('.name-cell .name-label')!;
				const detail = row.querySelector('.name-cell .detail')!;
				const doc = document.documentElement;
				return {
					rowHeight: Math.round(row.getBoundingClientRect().height),
					lineWidth: Math.round(lineCol.getBoundingClientRect().width),
					cellWidth: Math.round(cell.getBoundingClientRect().width),
					detailWidth: Math.round(detail.getBoundingClientRect().width),
					plateLeft: Math.round(plate.getBoundingClientRect().left),
					labelLeft: Math.round(label.getBoundingClientRect().left),
					detailLeft: Math.round(detail.getBoundingClientRect().left),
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
		// Wide layout keeps the description aligned under the name, unchanged from 1920.
		expect(
			Math.abs(ref1920.detailLeft - ref1920.labelLeft),
			`${locale} 1920px description aligns under name`,
		).toBeLessThanOrEqual(2);
		expect(ref1920.rowHeight, `${locale} 1920px row height`).toBeLessThanOrEqual(115);

		const byWidth: Record<number, Awaited<ReturnType<typeof measureRow>>> = { 1920: ref1920 };
		for (const width of [1280, 1366, 1440, 1600] as const) {
			await page.setViewportSize({ width, height: 900 });
			await page.evaluate(
				() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
			);
			const reading = await measureRow();
			byWidth[width] = reading;
			expect(reading.overflow, `${locale} ${width}px overflow`).toBeLessThanOrEqual(0);
			// Below 60rem, the description aligns under the plate (col 2) across the name cell width.
			expect(
				Math.abs(reading.detailLeft - reading.plateLeft),
				`${locale} ${width}px description aligns under plate`,
			).toBeLessThanOrEqual(2);
			expect(
				reading.detailWidth,
				`${locale} ${width}px description spans name cell`,
			).toBeGreaterThanOrEqual(reading.cellWidth - 4);
		}

		// At 1440 the row stays close to the 1920 height instead of collapsing into a tall column.
		const at1440 = byWidth[1440]!;
		expect(at1440.lineWidth, `${locale} 1440px Line column width`).toBeGreaterThanOrEqual(320);
		expect(
			at1440.rowHeight,
			`${locale} 1440px row height (${at1440.rowHeight}px vs 1920px ${ref1920.rowHeight}px)`,
		).toBeLessThanOrEqual(Math.max(ref1920.rowHeight + 45, 150));

		// At 200% text, every desktop width stays free of sideways overflow, broken words and inflated
		// Counted/Range columns that squeeze Line.
		await page.addStyleTag({ content: 'html { font-size: 200% }' });
		const at200: Record<number, Awaited<ReturnType<typeof measureRow>>> = {};
		for (const width of desktopWidths) {
			await page.setViewportSize({ width, height: 900 });
			await page.evaluate(
				() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
			);
			const reading = await measureRow();
			at200[width] = reading;
			expect(reading.overflow, `${locale} ${width}px 200% text overflow`).toBeLessThanOrEqual(0);
			expect(
				reading.lineWidth,
				`${locale} ${width}px 200% Line column width (${reading.lineWidth}px)`,
			).toBeGreaterThanOrEqual(width >= 1920 ? 1000 : width >= 1440 ? 700 : 580);
			expect(
				reading.rowHeight,
				`${locale} ${width}px 200% row height (${reading.rowHeight}px)`,
			).toBeLessThanOrEqual(370);
			expect(await textDefects(page), `${locale} ${width}px 200% text defects`).toEqual([]);
		}

		await info.attach(`rankings-rows-${locale}`, {
			body: JSON.stringify({ at100: byWidth, at200 }),
			contentType: 'application/json',
		});
	});

	test(`${locale} stops table stays free of sideways scroll at 1440 and 200% text @layout`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(`${prefix}/stops?provider=stm&frameMode=record&${stopsDates}`);
		await expect(page.locator('html')).toHaveAttribute('data-hydrated', '', { timeout: 15_000 });
		await expect(page.locator('#stop-results tbody tr').first()).toBeVisible();
		await page.evaluate(() => document.fonts.ready);
		await page.addStyleTag({ content: 'html { font-size: 200% }' });
		await page.evaluate(
			() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
		);

		const scroll = await page.evaluate(() => {
			const doc = document.documentElement;
			const tables = [...document.querySelectorAll('#stop-results table')];
			const tableOverflows = tables.map((table) => {
				const frame = table.parentElement!;
				return Math.max(0, Math.round(frame.scrollWidth - frame.clientWidth));
			});
			return {
				pageOverflow: Math.max(0, Math.round(doc.scrollWidth - doc.clientWidth)),
				tableOverflow: Math.max(0, ...tableOverflows),
			};
		});
		expect(scroll.pageOverflow, `${locale} stops 1440 200% page overflow`).toBe(0);
		expect(scroll.tableOverflow, `${locale} stops 1440 200% table overflow`).toBe(0);
	});
}
