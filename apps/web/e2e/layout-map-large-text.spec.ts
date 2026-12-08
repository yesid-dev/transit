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

for (const locale of ['en', 'fr'] as const)
	test(`${locale} custom hours and map filters keep whole values at 200% text, phone stack uses 12 px gap, and header ring clears text @layout`, async ({
		page,
		viewport,
	}) => {
		const prefix = locale === 'fr' ? '/fr' : '';
		await page.setViewportSize({ width: 390, height: viewport!.height });
		await page.goto(`${prefix}/map?provider=stm&frameMode=record&mapLayer=stops`);
		await openMapControls(page);
		const sheet = page.locator('[data-slot="surface-rail-mobile"] [data-frame-controls="mobile"]');
		await expect(sheet).toBeVisible();

		// Phone map menu shares the 12 px card stack gap of /lines and /rankings.
		expect(
			await sheet.evaluate((node) => getComputedStyle(node).rowGap),
			'mobile map stack gap at 100%',
		).toBe('12px');

		// Header focus ring is inset 2 px inside the toggle; header text must clear that ring.
		const toggleClearance = await sheet
			.locator('.rail-card__toggle')
			.first()
			.evaluate((toggle) => {
				const label = toggle.querySelector('.controls-rail__label')!;
				const tBox = toggle.getBoundingClientRect();
				const lBox = label.getBoundingClientRect();
				return {
					leftGap: Math.round((lBox.left - tBox.left) * 10) / 10,
					toggleHeight: Math.round(tBox.height * 10) / 10,
				};
			});
		expect(toggleClearance.leftGap, 'label clears 2 px inset ring').toBeGreaterThanOrEqual(4);
		expect(toggleClearance.toggleHeight, 'toggle height').toBeGreaterThanOrEqual(44);

		// Open custom hours: at 390 px / 100% text, From and Until keep their 2-column row.
		const hoursButton = sheet.getByRole('button', {
			name: locale === 'fr' ? 'Choisir d’autres heures' : 'Choose other hours',
		});
		await hoursButton.click();
		const hourSelects = sheet.locator('[data-slot="inline-hour-range"] select');
		await expect(hourSelects).toHaveCount(2);
		const at100 = await hourSelects.evaluateAll((nodes) =>
			nodes.map((node) => {
				const box = node.getBoundingClientRect();
				return { top: Math.round(box.top), left: Math.round(box.left) };
			}),
		);
		expect(at100[0]!.top, '100% custom hours stay side by side').toBe(at100[1]!.top);
		expect(at100[1]!.left).toBeGreaterThan(at100[0]!.left);

		// Open map filters and verify the Line combobox keeps its own accessible name containing the visible word.
		await sheet.locator('[data-map-filter-trigger]').click();
		const filters = sheet.locator('.map-filters:visible');
		await expect(filters).toBeVisible();
		await expect(
			filters.getByRole('combobox', {
				name: locale === 'fr' ? 'Ajouter une ligne au filtre' : 'Add a line filter',
				exact: true,
			}),
		).toBeVisible();

		// At 200% text: custom-hours selects stay unclipped across 390, 360, and 320 px;
		// map filter select and combobox stay unclipped across 390 and 320 px.
		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		await page.evaluate(() => document.fonts.ready);

		const measureFieldClip = async (locator: Locator) =>
			locator.evaluateAll((elements) => {
				const ctx = document.createElement('canvas').getContext('2d')!;
				return elements.map((el) => {
					const style = getComputedStyle(el);
					ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
					const padL = parseFloat(style.paddingLeft);
					const padR = parseFloat(style.paddingRight);
					const contentW = el.clientWidth - padL - padR;
					const box = el.getBoundingClientRect();
					if (el instanceof HTMLSelectElement || el instanceof HTMLInputElement) {
						const texts =
							el instanceof HTMLSelectElement
								? [...el.options].map((option) => option.textContent ?? '')
								: [el.value || el.placeholder];
						let widestText = '';
						let widestW = 0;
						for (const text of texts) {
							const w = ctx.measureText(text).width;
							if (w > widestW) {
								widestW = w;
								widestText = text;
							}
						}
						return {
							text: widestText,
							textW: Math.round(widestW * 10) / 10,
							contentW: Math.round(contentW * 10) / 10,
							overflowPx: Math.round(Math.max(0, widestW - contentW) * 10) / 10,
							height: Math.round(box.height * 10) / 10,
						};
					}
					const text = (el.textContent ?? '').trim();
					const labelEl =
						el.querySelector('.direction-disabled-label, .combobox-select-label') ?? el;
					const range = document.createRange();
					range.selectNodeContents(labelEl);
					const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
					const contentLeft = box.left + parseFloat(style.borderLeftWidth) + padL;
					const contentRight = box.right - parseFloat(style.borderRightWidth) - padR;
					const maxLineW = rects.length ? Math.max(...rects.map((r) => r.width)) : 0;
					const spill = rects.reduce(
						(worst, r) => Math.max(worst, contentLeft - r.left, r.right - contentRight),
						0,
					);
					const overflowPx = Math.max(spill, el.scrollWidth - el.clientWidth);
					return {
						text,
						textW: Math.round(maxLineW * 10) / 10,
						contentW: Math.round(contentW * 10) / 10,
						overflowPx: Math.round(Math.max(0, overflowPx) * 10) / 10,
						height: Math.round(box.height * 10) / 10,
					};
				});
			});

		// Map filters across 390 and 320 px at 200% text.
		for (const width of [390, 320]) {
			await page.setViewportSize({ width, height: viewport!.height });
			const directionControls = await measureFieldClip(
				filters.locator(
					'[data-map-direction-filter] [role="combobox"], [data-map-direction-filter] select',
				),
			);
			expect(directionControls).toHaveLength(1);
			for (const item of directionControls) {
				expect(item.text).toBe(locale === 'fr' ? 'Les deux sens' : 'Both directions');
				expect(
					item.overflowPx,
					`${locale} ${width}px 200% map filter direction "${item.text}" overflows by ${item.overflowPx}px (${item.textW}px vs ${item.contentW}px)`,
				).toBeLessThanOrEqual(0.5);
				expect(item.height).toBeGreaterThanOrEqual(44);
			}
			const filterLineInputs = await measureFieldClip(
				filters.locator('[data-map-reading-line-picker] input'),
			);
			expect(filterLineInputs.length).toBe(1);
			for (const item of filterLineInputs) {
				expect(
					item.overflowPx,
					`${locale} ${width}px 200% line combobox "${item.text}" (${item.textW}px > ${item.contentW}px)`,
				).toBeLessThanOrEqual(0.5);
				expect(item.height).toBeGreaterThanOrEqual(44);
			}
		}

		// Custom hours selects across 390, 360, and 320 px at 200% text.
		for (const width of [390, 360, 320]) {
			await page.setViewportSize({ width, height: viewport!.height });
			const hours = await measureFieldClip(hourSelects);
			expect(hours).toHaveLength(2);
			for (const item of hours) {
				expect(
					item.overflowPx,
					`${locale} ${width}px 200% custom hours "${item.text}" (${item.textW}px > ${item.contentW}px)`,
				).toBeLessThanOrEqual(0.5);
				expect(
					item.height,
					`${locale} ${width}px 200% custom hours tap height`,
				).toBeGreaterThanOrEqual(44);
			}
		}

		// /stops Filter combobox keeps its placeholder whole across 390 and 320 px at 200% text.
		await page.setViewportSize({ width: 390, height: viewport!.height });
		await page.goto(`${prefix}/stops?provider=stm`);
		const stopsControls = await openFrameControls(page, locale);
		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		await page.evaluate(() => document.fonts.ready);
		const stopsInputs = stopsControls.locator('[data-slot="combobox-input"]');
		await expect(stopsInputs).toHaveCount(1);
		for (const width of [390, 320]) {
			await page.setViewportSize({ width, height: viewport!.height });
			const fields = await measureFieldClip(stopsInputs);
			expect(fields).toHaveLength(1);
			for (const item of fields) {
				expect(
					item.overflowPx,
					`${locale} ${width}px 200% /stops filter combobox "${item.text}" (${item.textW}px > ${item.contentW}px)`,
				).toBeLessThanOrEqual(0.5);
				expect(
					item.height,
					`${locale} ${width}px 200% /stops combobox tap height`,
				).toBeGreaterThanOrEqual(44);
			}
		}
		await closeCompactFrameControls(page, locale);
	});
