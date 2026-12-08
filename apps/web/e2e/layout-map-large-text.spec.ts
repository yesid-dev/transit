import { expect, type Locator } from '@playwright/test';
import { test } from './layout-test';
import { closedCardHeaders } from './closed-rail-cards';
import { closeCompactFrameControls, openFrameControls } from './frame-controls';
import { openMapControls } from './map-frame-controls';

/** Every card part that crosses the sheet or its card, or clips its own content. */
function edgeDefects(sheet: Locator) {
	return sheet.evaluate((root) => {
		const edge = root.getBoundingClientRect();
		const found: string[] = [];
		const name = (node: Element) =>
			`${node.tagName.toLowerCase()}.${[...node.classList].slice(0, 2).join('.')} "${(node.textContent ?? '').trim().slice(0, 24)}"`;
		for (const node of root.querySelectorAll<HTMLElement>(
			'[data-slot="controls-rail"], .rail-card__toggle, .rail-card__toggle > *, .rail-card__tail > *, .controls-rail__body > *, .segmented-choice, .segmented-choice-segment',
		)) {
			if (!node.getClientRects().length) continue;
			const box = node.getBoundingClientRect();
			if (box.left < edge.left - 1 || box.right > edge.right + 1)
				found.push(`${name(node)} outside the sheet by ${Math.round(box.right - edge.right)} px`);
			const style = getComputedStyle(node);
			if (node.scrollWidth > node.clientWidth + 1 && style.overflowX !== 'visible') {
				found.push(`${name(node)} clips ${node.scrollWidth - node.clientWidth} px`);
			}
			const owner = node.matches('.rail-card__toggle > *, .rail-card__tail > *')
				? node.closest('.rail-card__toggle')
				: node.closest('[data-slot="controls-rail"]');
			if (owner && owner !== node) {
				const ownerBox = owner.getBoundingClientRect();
				if (box.right > ownerBox.right + 1)
					found.push(`${name(node)} past its card by ${Math.round(box.right - ownerBox.right)} px`);
			}
		}
		return found;
	});
}

// The config runs this file in one phone project: each test sets its own 320 px width and 200% text.
for (const locale of ['en', 'fr'] as const)
	test(`${locale} every map menu card fits a 320 px phone at 200% text, open and closed @layout`, async ({
		page,
		viewport,
	}) => {
		await page.setViewportSize({ width: 320, height: viewport!.height });
		await page.goto(
			`${locale === 'fr' ? '/fr' : ''}/map?provider=stm&frameMode=record&mapLayer=stops`,
		);
		await openMapControls(page);
		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		const sheet = page.locator('[data-slot="surface-rail-mobile"] [data-frame-controls="mobile"]');
		await expect(sheet).toBeVisible();
		const finish = () =>
			page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));

		// Open every card the reader may have closed, so each body is measured.
		for (const toggle of await sheet.locator('.rail-card__toggle[aria-expanded="false"]').all())
			await toggle.click();
		await expect(sheet.locator('.rail-card__toggle[aria-expanded="false"]')).toHaveCount(0);
		await finish();
		expect(await edgeDefects(sheet), 'open cards').toEqual([]);
		const layers = sheet.locator('.record-layer-choice .segmented-choice-segment');
		await expect(layers).toHaveCount(5);
		// One choice per row once the longest layer word cannot share a row.
		const lefts = await layers.evaluateAll((nodes) =>
			nodes.map((node) => Math.round(node.getBoundingClientRect().left)),
		);
		expect(new Set(lefts).size).toBe(1);

		// Closed, each card keeps its choice readable beside or under its label.
		const toggles = await sheet.locator('.rail-card__toggle').all();
		for (const toggle of toggles) await toggle.click();
		await expect(sheet.locator('.rail-card__toggle[aria-expanded="true"]')).toHaveCount(0);
		await finish();
		expect(await edgeDefects(sheet), 'closed cards').toEqual([]);
		const summaries = await sheet.locator('[data-slot="rail-card-summary"]').evaluateAll((nodes) =>
			nodes.map((node) => ({
				text: node.textContent?.trim(),
				width: node.getBoundingClientRect().width,
				clipped: node.scrollWidth - node.clientWidth,
				em: parseFloat(getComputedStyle(node).fontSize),
			})),
		);
		expect(summaries.length).toBeGreaterThanOrEqual(5);
		for (const summary of summaries) {
			expect(summary.width, `summary "${summary.text}"`).toBeGreaterThanOrEqual(3 * summary.em);
			expect(summary.clipped, `summary "${summary.text}" clipped`).toBeLessThanOrEqual(1);
		}
		for (const toggle of toggles) await toggle.click();
		await expect(sheet.locator('.rail-card__toggle[aria-expanded="false"]')).toHaveCount(0);
	});

test('forced colours keep the lines between one-column layer choices @layout', async ({
	page,
	viewport,
}) => {
	await page.setViewportSize({ width: 320, height: viewport!.height });
	await page.emulateMedia({ forcedColors: 'active' });
	await page.goto('/fr/map?provider=stm&frameMode=record&mapLayer=stops');
	await openMapControls(page);
	await page.addStyleTag({ content: 'html { font-size: 200%; }' });
	const layers = page.locator(
		'[data-slot="surface-rail-mobile"] .record-layer-choice .segmented-choice-segment',
	);
	await expect(layers).toHaveCount(5);
	const lines = await layers.evaluateAll((nodes) =>
		nodes.map((node) => {
			const style = getComputedStyle(node);
			return {
				left: Math.round(node.getBoundingClientRect().left),
				style: style.borderTopStyle,
				width: parseFloat(style.borderTopWidth),
				line: style.borderTopColor,
				fill: style.backgroundColor,
			};
		}),
	);
	expect(new Set(lines.map((line) => line.left)).size).toBe(1);
	for (const [index, line] of lines.slice(1).entries()) {
		expect(line.style, `row ${index + 2}`).toBe('solid');
		expect(line.width, `row ${index + 2}`).toBeGreaterThanOrEqual(1);
		expect(line.line, `row ${index + 2}`).not.toBe(line.fill);
	}
});

for (const locale of ['en', 'fr'] as const)
	test(`${locale} a closed card keeps its chevron beside its choice at 360 and 390 px and 200% text @layout`, async ({
		page,
		viewport,
	}) => {
		const prefix = locale === 'fr' ? '/fr' : '';
		for (const width of [390, 360]) {
			await page.setViewportSize({ width, height: viewport!.height });
			for (const path of [
				'/map?provider=stm&frameMode=record&mapLayer=stops',
				'/rankings?provider=stm',
			]) {
				await page.goto(`${prefix}${path}`);
				let root: Locator;
				if (path.startsWith('/map')) {
					await openMapControls(page);
					root = page.locator('[data-slot="surface-rail-mobile"] [data-frame-controls="mobile"]');
				} else {
					root = await openFrameControls(page, locale);
				}
				const baseHeaders = await closedCardHeaders(root);
				const where = `${width} ${path}`;
				expect(baseHeaders.length, where).toBeGreaterThanOrEqual(4);
				for (const header of baseHeaders) {
					expect(header.expanded, `${where} 100% ${header.label}`).toBe('false');
					if (header.oneLine) expect(header.height, `${where} 100% ${header.label}`).toBe(44);
					expect(
						header.summaryClipped,
						`${where} 100% ${header.label} clipped`,
					).toBeLessThanOrEqual(1);
				}
				await page.addStyleTag({ content: 'html { font-size: 200%; }' });
				const headers = await closedCardHeaders(root);
				expect(headers.length, where).toBeGreaterThanOrEqual(4);
				for (const header of headers) {
					expect(header.expanded, `${where} ${header.label}`).toBe('false');
					expect(header.summaryClipped, `${where} ${header.label} clipped`).toBeLessThanOrEqual(1);
					if (header.summaryMiddle !== null)
						expect(
							Math.abs(header.summaryMiddle - header.chevronMiddle!),
							`${where} ${header.label}: chevron on the summary's row`,
						).toBeLessThanOrEqual(4);
					expect(header.textToToggle, `${where} ${header.label}`).toBeGreaterThanOrEqual(4);
				}
				await closeCompactFrameControls(page, locale);
			}
		}
	});
