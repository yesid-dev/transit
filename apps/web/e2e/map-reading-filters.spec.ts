import { expect, test, type Locator } from '@playwright/test';
import { join } from 'node:path';
import { captureFixture, captureUrl, captureVehicle } from './capture-fixture';
import { textDefects } from './layout-helpers';
import { closeMapInView, openMapControls, openMapInView } from './map-frame-controls';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

const providers = [
	{
		id: 'stm',
		latitude: 45.5,
		longitude: -73.6,
		lines: [
			{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
			{ id: '51', short: '51', long: 'Édouard-Montpetit', type: 3 },
			{ id: '1', short: '1', long: 'Verte', type: 1 },
		],
		destinations: ['Station Fairview-Pointe-Claire (Ouest)', 'Station Laurier'],
		excluded: '80',
	},
	{
		id: 'octranspo',
		latitude: 45.41,
		longitude: -75.69,
		lines: [
			{ id: '6', short: '6', long: 'Greenboro', type: 3 },
			{ id: '7', short: '7', long: 'Carleton', type: 3 },
			// The server-rendered schedule (e2e/routes-index.json) types 1-373 as metro (1).
			{ id: '1-373', short: '1', long: 'O-Train', type: 1 },
		],
		destinations: ['Greenboro Station via Bank Street', 'Carleton'],
		excluded: '75',
	},
] as const;

async function expectLabelToFit(field: Locator) {
	const clipped = await field.evaluate(async (element) => {
		await document.fonts.ready;
		const fieldBox = element.getBoundingClientRect();
		const text = document.createRange();
		text.selectNodeContents(element);
		return [...text.getClientRects()].some(
			(box) =>
				box.left < fieldBox.left - 0.5 ||
				box.right > fieldBox.right + 0.5 ||
				box.top < fieldBox.top - 0.5 ||
				box.bottom > fieldBox.bottom + 0.5,
		);
	});
	expect(clipped).toBe(false);
}

for (const provider of providers) {
	for (const locale of ['en', 'fr'] as const) {
		test(`${provider.id} ${locale} restores map reading filters and matching vehicles @theme`, async ({
			page,
		}, info) => {
			const fr = locale === 'fr';
			const now = Date.now();
			const [first, second, rail] = provider.lines;
			await page.clock.setFixedTime(now + 5_000);
			await page.route(`**/api/schedule-edition?city=${provider.id}`, (route) =>
				route.fulfill({
					json: {
						schedule: {
							date: '2026-11-21',
							routes: provider.lines,
							stops: [],
							route_directions: Object.fromEntries(
								[first, second].map((line, index) => [
									line.id,
									[
										{ dir: 0, headsign: provider.destinations[index], stops: [] },
										{ dir: 1, headsign: fr ? 'Centre-ville' : 'Downtown', stops: [] },
									],
								]),
							),
						},
					},
				}),
			);
			await page.route(captureUrl, (route) =>
				route.fulfill({
					json: captureFixture(now, {
						city: provider.id,
						vehicle_positions: [
							['40061', first.id, 0],
							['40062', second.id, 0],
							['40063', first.id, 1],
							['40064', rail.id, 0],
							['40065', provider.excluded, 0],
						].map(([id, line, direction], index) =>
							captureVehicle(now, {
								id: String(id),
								vehicle_id: String(id),
								route_id: String(line),
								direction_id: Number(direction),
								latitude: provider.latitude + index / 1000,
								longitude: provider.longitude,
							}),
						),
					}),
				}),
			);

			const params = new URLSearchParams({
				provider: provider.id,
				route: provider.lines.map(({ id }) => id).join(','),
				vehicleType: '3',
				mapDirection: '0',
			});
			for (const width of [320, 390, 1024, 1440]) {
				await page.setViewportSize({ width, height: width < 1024 ? 844 : 900 });
				await page.goto(`${fr ? '/fr' : ''}/map?${params}`);
				await openMapInView(page);
				const rows = page.locator('[data-report-row]:visible');
				await expect(rows).toHaveCount(2);
				await expect(rows.locator('a[data-in-view-vehicle="40061"]')).toBeVisible();
				await expect(rows.locator('a[data-in-view-vehicle="40062"]')).toBeVisible();
				if (width < 1024) await closeMapInView(page);
				await openMapControls(page);
				// Live mode hides Record-only Days and Time of day controls.
				await expect(page.getByRole('group', { name: fr ? 'Jours' : 'Days' })).toHaveCount(0);
				await expect(
					page.getByRole('group', { name: fr ? 'Moment de la journée' : 'Time of day' }),
				).toHaveCount(0);
				// The older vehicleType link selects the rail's Mode card; the panel no longer repeats it.
				const otherMode = fr ? 'Métro' : 'Metro';
				await expect(page.getByRole('combobox', { name: 'Mode', exact: true })).toHaveCount(0);
				const mode = page.getByRole('group', { name: 'Mode', exact: true });
				await expect(mode.getByRole('radio', { name: fr ? 'Autobus' : 'Bus' })).toBeChecked();
				await expect(mode.getByRole('radio', { name: otherMode, exact: true })).toHaveCount(1);
				await page.locator('[data-map-filter-trigger]').click();
				const panel = page.locator('.map-filters:visible');
				await expect(
					panel.getByRole('combobox', {
						name: fr ? 'Type de véhicule' : 'Vehicle type',
						exact: true,
					}),
				).toHaveCount(0);
				const direction = panel.getByRole('combobox', {
					name: fr ? 'Sens' : 'Direction',
					exact: true,
				});
				await expect(direction).toBeDisabled();
				await expect(direction).toContainText(fr ? 'Les deux sens' : 'Both directions');
				const hintText = fr ? 'Choisissez d’abord une ligne.' : 'Pick one line first.';
				const hint = panel.getByText(hintText, { exact: true });
				await expect(hint).toBeVisible();
				await expect(direction).toHaveAccessibleDescription(hintText);
				await expectLabelToFit(hint);
				if (fr && width >= 1024) {
					const lineCount = await hint.evaluate((element) => {
						const text = document.createRange();
						text.selectNodeContents(element);
						return new Set([...text.getClientRects()].map(({ top }) => top)).size;
					});
					expect(lineCount).toBe(1);
				}
				await expect(page.locator('[data-map-reading-line-picker]:visible')).toHaveCount(1);
				const overflow = await panel.evaluate(async (root) => {
					await document.fonts.ready;
					const right = root.getBoundingClientRect().right;
					const text = document.createElement('canvas').getContext('2d')!;
					const controls = root.querySelectorAll(
						'select, [data-map-reading-line-picker], [data-map-direction-filter]',
					);
					return {
						panel: root.scrollWidth - root.clientWidth,
						clippedSelects: [...root.querySelectorAll('select')].filter((select) => {
							const style = getComputedStyle(select);
							text.font = style.font;
							const label = select.selectedOptions[0]?.textContent ?? '';
							const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
							return text.measureText(label).width > select.clientWidth - padding;
						}).length,
						clippedLineInputs: [
							...root.querySelectorAll<HTMLInputElement>('[data-map-reading-line-picker] input'),
						].filter((input) => {
							const style = getComputedStyle(input);
							text.font = style.font;
							const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
							return (
								text.measureText(input.value || input.placeholder).width >
								input.clientWidth - padding
							);
						}).length,
						fields: [...controls].filter(
							(control) => control.getBoundingClientRect().right > right + 0.5,
						).length,
					};
				});
				expect(overflow.panel).toBe(0);
				expect(overflow.fields).toBe(0);
				expect(overflow.clippedSelects).toBe(0);
				expect(overflow.clippedLineInputs).toBe(0);
				const tags = panel.locator('[data-map-selected-lines] button[aria-label]');
				await expect(tags).toHaveCount(3);
				for (const { short, long } of provider.lines) {
					await expect(
						panel.getByRole('button', {
							name: fr ? `Retirer la ligne ${short}, ${long}` : `Remove line ${short}, ${long}`,
							exact: true,
						}),
					).toBeVisible();
				}
				const tapTargets = await tags.evaluateAll((buttons) =>
					buttons.map((button) => {
						const { width, height } = button.getBoundingClientRect();
						return Math.min(width, height);
					}),
				);
				expect(Math.min(...tapTargets)).toBeGreaterThanOrEqual(44);
				const tag = (number: string) =>
					tags.filter({ has: page.getByText(number, { exact: true }) });
				const picker = panel.getByRole('button', {
					name: fr ? 'Ajouter une ligne au filtre' : 'Add a line filter',
					exact: true,
				});
				await expect(tag(first.short)).toBeVisible();
				await expect(tag(second.short)).toBeVisible();
				await expect(tag(first.short)).toContainText(first.long);
				await expect(tag(second.short)).toContainText(second.long);
				expect(
					await textDefects(page, '.map-filters [data-map-selected-lines]'),
					`${provider.id} ${locale} ${width}px chosen-line chips`,
				).toEqual([]);
				expect((await tags.last().boundingBox())!.y).toBeLessThan((await picker.boundingBox())!.y);

				const evidence = process.env.TRANSIT_K2_PICTURES;
				if (evidence) {
					await tags.first().scrollIntoViewIfNeeded();
					await page.screenshot({
						path: join(evidence, `${provider.id}-${locale}-${width}-${info.project.name}.png`),
						animations: 'disabled',
					});
				}

				await tag(second.short).click();
				await tag(rail.short).click();
				await expect(tags).toHaveCount(1);
				await expect(direction).toBeEnabled();
				await expect(direction).not.toHaveAttribute('aria-describedby');
				await expect(hint).toBeHidden();
				await expect(
					panel.locator('[data-map-direction-filter] [data-slot="combobox"]'),
				).toHaveAttribute('data-clearable', 'false');
				await direction.click();
				await page.getByRole('option', { name: provider.destinations[0] }).click();
				await expect(direction).toContainText(provider.destinations[0], { ignoreCase: true });
				await expectLabelToFit(direction);
				await expect(page).toHaveURL(/[?&]mapDirection=0(?:&|$)/);
				if (evidence) {
					await direction.scrollIntoViewIfNeeded();
					await page.screenshot({
						path: join(
							evidence,
							'single-line',
							`${provider.id}-${locale}-${width}-${info.project.name}.png`,
						),
						animations: 'disabled',
					});
				}

				if (width === 1440) {
					await picker.click();
					await page
						.getByRole('listbox', {
							name: fr ? 'Ajouter une ligne au filtre' : 'Add a line filter',
						})
						.getByRole('option', { name: new RegExp(`^${second.short}\\b`, 'u') })
						.click();
					await expect(tags).toHaveCount(2);
					await expect(direction).toBeDisabled();
					await expect(page).not.toHaveURL(/[?&]mapDirection=/);
					await expect(
						page
							.getByRole('group', { name: 'Mode', exact: true })
							.getByRole('radio', { name: fr ? 'Autobus' : 'Bus' }),
					).toBeChecked();
					await expect(direction).toBeDisabled();
				}
			}
		});
	}
}

test('Record sends the chosen period and reading filters for Stops and Corridors', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const received = await recordMapFixture(page);
	await page.goto(
		`/map?${recordMapPeriod}&route=24,51&vehicleType=3&timeOfDay=22-6&mapDirection=1&recordDirection=1`,
	);
	await openMapControls(page);
	const filters = ['["24","51"]', '3', '22', '6', '1'];
	const keys = ['lines', 'route_type', 'hour_from', 'hour_to', 'direction'];
	await expect.poll(() => keys.map((key) => received.at(-1)?.get(key))).toEqual(filters);
	expect(received.at(-1)?.get('from')).toBe('2026-11-18');
	expect(received.at(-1)?.get('to')).toBe('2026-11-21');
	await page.getByRole('radio', { name: 'Schedule delay' }).click();
	await expect.poll(() => received.at(-1)?.get('layer')).toBe('corridors');
	await expect.poll(() => keys.map((key) => received.at(-1)?.get(key))).toEqual(filters);
	// Top-level Days and Time of day controls match other Record pages and support custom hours.
	const days = page.getByRole('group', { name: 'Days' });
	const timeOfDay = page.getByRole('group', { name: 'Time of day' });
	await expect(timeOfDay.locator('[data-slot="frame-hours-summary"]')).toHaveText('22:00 – 06:00');
	await expect(timeOfDay.getByRole('radio', { name: 'All day' })).not.toBeChecked();
	await days.getByRole('radio', { name: 'Weekends' }).click();
	await expect(page).toHaveURL(/[?&]day_type=weekend(?:&|$)/);
	await expect.poll(() => received.at(-1)?.get('day_type')).toBe('weekend');
	await timeOfDay.getByRole('radio', { name: 'Morning' }).click();
	await expect(page).toHaveURL(/[?&]time_band=morning(?:&|$)/);
	await expect(page).not.toHaveURL(/[?&]timeOfDay=/);
	await expect
		.poll(() => [received.at(-1)?.get('hour_from'), received.at(-1)?.get('hour_to')])
		.toEqual(['5', '9']);
	await timeOfDay.getByRole('button', { name: 'Choose other hours' }).click();
	await timeOfDay.getByRole('combobox', { name: 'From', exact: true }).selectOption('17');
	await expect(
		timeOfDay.getByRole('combobox', { name: 'From', exact: true }).locator('option[value="17"]'),
	).toHaveText('17:00');
	await timeOfDay.getByRole('combobox', { name: 'Until', exact: true }).selectOption('20');
	await timeOfDay.getByRole('button', { name: 'Show these hours' }).click();
	await expect(page).toHaveURL(/[?&]timeOfDay=17-20(?:&|$)/);
	await expect(page).not.toHaveURL(/[?&]time_band=/);
	await expect
		.poll(() => [received.at(-1)?.get('hour_from'), received.at(-1)?.get('hour_to')])
		.toEqual(['17', '20']);
	await page.locator('[data-map-filter-trigger]').click();
	const panel = page.locator('.map-filters:visible');
	await expect(panel.getByRole('combobox', { name: 'Time of day', exact: true })).toHaveCount(0);
	await expect(panel.getByRole('combobox', { name: 'Days', exact: true })).toHaveCount(0);
	const direction = panel.getByRole('combobox', { name: 'Direction', exact: true });
	await expect(direction).toBeDisabled();
	await panel.locator('[data-map-selected-lines] button').filter({ hasText: '51' }).click();
	await expect(direction).toBeEnabled();
	await direction.click();
	await page.getByRole('option', { name: /Jean-Talon/u }).click();
	await expect(page).toHaveURL(/[?&]mapDirection=0(?:&|$)/);
	await expect(page).not.toHaveURL(/[?&]recordDirection=/);
	await expect.poll(() => received.at(-1)?.get('direction')).toBe('0');
});

test('one line picker focuses a single line and adds more lines without leaving that focus active', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.route('**/api/schedule-edition?city=stm', (route) =>
		route.fulfill({
			json: {
				schedule: {
					date: '2026-11-21',
					routes: providers[0].lines,
					stops: [],
					route_directions: {},
				},
			},
		}),
	);
	await page.goto('/map?provider=stm');
	await openMapControls(page);
	await page.locator('[data-map-filter-trigger]').click();
	const picker = page.getByRole('button', { name: 'Add a line filter', exact: true });
	await expect(picker).toHaveCount(1);
	await picker.click();
	await page.getByRole('option', { name: /^24\b/u }).click();
	await expect(page).toHaveURL(/[?&]line=24(?:&|$)/);
	await picker.click();
	await page.getByRole('option', { name: /^51\b/u }).click();
	await expect.poll(() => new URL(page.url()).searchParams.get('route')).toBe('24,51');
	await expect(page).not.toHaveURL(/[?&]line=/);
});

for (const locale of ['en', 'fr'] as const) {
	test(`${locale} chosen-line chip stacks cleanly and Direction keeps whole words at 320 and 390 px 200% text`, async ({
		page,
	}) => {
		const fr = locale === 'fr';
		const provider = providers[0];
		const [first] = provider.lines;
		await page.route(`**/api/schedule-edition?city=${provider.id}`, (route) =>
			route.fulfill({
				json: {
					schedule: {
						date: '2026-11-21',
						routes: provider.lines,
						stops: [],
						route_directions: {
							[first.id]: [
								{ dir: 0, headsign: provider.destinations[0], stops: [] },
								{ dir: 1, headsign: fr ? 'Centre-ville' : 'Downtown', stops: [] },
							],
						},
					},
				},
			}),
		);

		for (const width of [390, 320]) {
			await page.setViewportSize({ width, height: 844 });
			await page.goto(`${fr ? '/fr' : ''}/map?provider=${provider.id}&route=${first.id}`);
			await openMapControls(page);
			await page.locator('[data-map-filter-trigger]').click();
			const panel = page.locator('.map-filters:visible');
			await expect(panel).toBeVisible();
			await page.addStyleTag({ content: 'html { font-size: 200%; }' });
			await page.evaluate(() => document.fonts.ready);

			const chip = panel.locator('[data-map-selected-lines] button[aria-label]');
			await expect(chip).toHaveCount(1);
			await expect(chip).toContainText(first.long);
			expect(
				await textDefects(page, '.map-filters [data-map-selected-lines]'),
				`${locale} ${width}px 200% chosen-line chip`,
			).toEqual([]);

			const chipMetrics = await chip.evaluate((button) => {
				const btn = button.getBoundingClientRect();
				const plate = button.querySelector('[data-slot="route-plate"]')!.getBoundingClientRect();
				const name = button.querySelector('.mf-line-chip-name')!.getBoundingClientRect();
				const close = button.querySelector('[aria-hidden="true"]')!.getBoundingClientRect();
				return {
					width: btn.width,
					height: btn.height,
					scrollOverflow: button.scrollWidth - button.clientWidth,
					plateInside: plate.left >= btn.left - 0.5 && plate.right <= btn.right + 0.5,
					nameInside: name.left >= btn.left - 0.5 && name.right <= btn.right + 0.5,
					closeInside: close.left >= btn.left - 0.5 && close.right <= btn.right + 0.5,
					nameBelowPlate: name.top >= plate.bottom - 1,
				};
			});
			expect(
				chipMetrics.height,
				`${locale} ${width}px 200% chip tap height`,
			).toBeGreaterThanOrEqual(44);
			expect(chipMetrics.scrollOverflow, `${locale} ${width}px 200% chip overflow`).toBe(0);
			expect(chipMetrics.plateInside, `${locale} ${width}px 200% plate inside chip`).toBe(true);
			expect(chipMetrics.nameInside, `${locale} ${width}px 200% name inside chip`).toBe(true);
			expect(chipMetrics.closeInside, `${locale} ${width}px 200% close inside chip`).toBe(true);
			if (width === 320) {
				expect(
					chipMetrics.nameBelowPlate,
					`${locale} 320px 200% chip name drops cleanly below RoutePlate`,
				).toBe(true);
			}

			const direction = panel.getByRole('combobox', {
				name: fr ? 'Sens' : 'Direction',
				exact: true,
			});
			await expect(direction).toBeEnabled();
			await expect(direction).not.toHaveAttribute('aria-describedby');
			await expect(direction).toContainText(fr ? 'Les deux sens' : 'Both directions');
			expect(
				await textDefects(page, '.map-filters [data-map-direction-filter]'),
				`${locale} ${width}px 200% enabled direction`,
			).toEqual([]);
			const dirMetrics = await direction.evaluate((button) => {
				const btn = button.getBoundingClientRect();
				const label = button.querySelector('.combobox-select-label')!;
				const chevron = button.querySelector('.combobox-select-chevron svg')!;
				const range = document.createRange();
				range.selectNodeContents(label);
				const maxRight = Math.max(...[...range.getClientRects()].map((rect) => rect.right));
				return {
					height: btn.height,
					scrollOverflow: button.scrollWidth - button.clientWidth,
					clearsChevron: maxRight <= chevron.getBoundingClientRect().left + 0.5,
				};
			});
			expect(
				dirMetrics.height,
				`${locale} ${width}px 200% direction tap height`,
			).toBeGreaterThanOrEqual(44);
			expect(dirMetrics.scrollOverflow, `${locale} ${width}px 200% direction overflow`).toBe(0);
			expect(
				dirMetrics.clearsChevron,
				`${locale} ${width}px 200% direction label clears chevron`,
			).toBe(true);
		}
	});
}

test('tapping the line filter input on phone opens an in-flow list inside the sheet and selects without dismissing', async ({
	page,
}) => {
	test.skip(page.viewportSize()!.width >= 1024, 'Mobile modal controls sheet test');
	const provider = providers[0];
	const [first, second] = provider.lines;
	await page.route(`**/api/schedule-edition?city=${provider.id}`, (route) =>
		route.fulfill({
			json: {
				schedule: {
					date: '2026-11-21',
					routes: provider.lines,
					stops: [],
					route_directions: {},
				},
			},
		}),
	);
	await page.goto(`/map?provider=${provider.id}&route=${first.id}`);
	await openMapControls(page);
	const carrier = page.locator('[data-slot="surface-rail-mobile"]');
	await expect(carrier).toHaveAttribute('data-open', 'true');
	const sheet = carrier.locator('[data-frame-controls="mobile"]');
	await expect(sheet).toBeVisible();
	await sheet.locator('[data-map-filter-trigger]').click();
	const picker = sheet.locator('[data-map-reading-line-picker]');
	const input = picker.locator('input');
	await input.click();
	const listbox = picker.getByRole('listbox');
	await expect(listbox).toBeVisible();
	await listbox.getByRole('option', { name: new RegExp(`^${second.short}\\b`, 'u') }).click();
	await expect(carrier).toHaveAttribute('data-open', 'true');
	await expect(sheet).toBeVisible();
	await expect
		.poll(() => new URL(page.url()).searchParams.get('route'))
		.toBe(`${first.id},${second.id}`);
	await expect(sheet.locator('[data-map-selected-lines]')).toContainText(second.short);
});
