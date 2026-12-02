import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import {
	closeMapInView,
	openMapControls,
	openMapInView,
	openMapLegend,
} from './map-frame-controls';

const providers = [
	{
		id: 'stm',
		stops: [
			['Mont-Royal', 45.512, -73.569],
			['Laurier', 45.522, -73.581],
			['Rosemont', 45.533, -73.594],
			['Beaubien', 45.544, -73.607],
		],
	},
	{
		id: 'octranspo',
		stops: [
			['Rideau', 45.428, -75.692],
			['Mackenzie King', 45.424, -75.689],
			['Laurier', 45.42, -75.682],
			['uOttawa', 45.416, -75.681],
		],
	},
] as const;

async function setup(page: Page, provider: (typeof providers)[number]) {
	const stops = provider.stops.map(([name, lat, lon], index) => ({
		id: `K1-${'ABCD'[index]}`,
		name,
		lat,
		lon,
		routes: ['24', '51'],
	}));
	await page.route(`**/api/stops/slim?provider=${provider.id}`, (route) =>
		route.fulfill({
			json: { generated_utc: '2026-11-21T00:00:00Z', stops },
		}),
	);
	await page.route(`**/api/schedule-edition?city=${provider.id}`, (route) =>
		route.fulfill({
			json: {
				schedule: {
					date: '2026-11-21',
					routes: ['24', '51'].map((id) => ({ id, short: id, long: id, type: 3 })),
					stops,
					route_directions: {
						51: [{ dir: 0, stops: stops.map(({ id }, seq) => ({ id, seq })) }],
					},
				},
			},
		}),
	);
}

test('applies the shared Record filters when switching readings with the keyboard', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await setup(page, providers[0]);
	const readingResponse = (layer: string) =>
		page.waitForResponse((response) => {
			const url = new URL(response.url());
			return url.pathname === '/api/map-record' && url.searchParams.get('layer') === layer;
		});
	const clear = readingResponse('clear-run');
	await page.goto(
		`/map?provider=stm&${period}&mapLayer=clear-run&route=24,51&vehicleType=3&dayType=weekend&timeOfDay=22-6&mapDirection=0`,
	);
	const assertScope = (url: string) => {
		const params = new URL(url).searchParams;
		expect(Object.fromEntries(params)).toMatchObject({
			from: '2026-11-18',
			to: '2026-11-21',
			lines: '["24","51"]',
			direction: '0',
			route_type: '3',
			day_type: 'weekend',
			hour_from: '22',
			hour_to: '6',
		});
	};
	const clearResponse = await clear;
	expect(clearResponse.ok()).toBe(true);
	assertScope(clearResponse.url());
	await openMapControls(page);
	await expect(
		page.getByRole('region', { name: 'Traffic delay in view' }).getByRole('listitem'),
	).toHaveCount(3);
	const speed = readingResponse('speed');
	await page.getByRole('radio', { name: 'Traffic delay' }).press('ArrowRight');
	await expect(page.getByRole('radio', { name: 'Speed', exact: true })).toBeFocused();
	await expect(page.getByRole('radio', { name: 'Speed', exact: true })).toBeChecked();
	await expect(page).toHaveURL(/[?&]mapLayer=speed\b/);
	const speedResponse = await speed;
	expect(speedResponse.ok()).toBe(true);
	assertScope(speedResponse.url());
	await expect(
		page.getByRole('region', { name: 'Speed in view' }).getByRole('listitem'),
	).toHaveCount(3);
	const wait = readingResponse('waits');
	await page.getByRole('radio', { name: 'Speed', exact: true }).press('ArrowRight');
	await expect(page.getByRole('radio', { name: 'Extra wait', exact: true })).toBeFocused();
	await expect(page.getByRole('radio', { name: 'Extra wait', exact: true })).toBeChecked();
	await expect(page).toHaveURL(/[?&]mapLayer=waits\b/);
	const waitResponse = await wait;
	expect(waitResponse.ok()).toBe(true);
	assertScope(waitResponse.url());
	await expect(
		page.getByRole('region', { name: 'Extra wait in view' }).getByRole('listitem'),
	).toHaveCount(4);
});

function recordMarks(page: Page): Promise<{ id: string; step: number }[]> {
	return page.locator('[data-map-runtime]').evaluate((root) => {
		const inspect = Reflect.get(root, Symbol.for('transit.map.renderReceipt'));
		return typeof inspect === 'function' ? inspect().recordMarks : [];
	});
}

function recordCameraZoom(page: Page): Promise<number | null> {
	return page.locator('[data-map-runtime]').evaluate((root) => {
		const inspect = Reflect.get(root, Symbol.for('transit.map.renderReceipt'));
		return typeof inspect === 'function' ? (inspect(true)?.camera?.zoom ?? null) : null;
	});
}

const period = 'frameMode=record&recordFrom=2026-11-18&recordTo=2026-11-21';

test('renders all Waits marks at far overview zoom without capping and keeps the full list across zoom changes', async ({
	page,
}) => {
	// Phone viewport keeps STM minZoom below 9 so mapview zoom 9.2 is genuinely honored.
	await page.setViewportSize({ width: 390, height: 844 });
	const stops = Array.from({ length: 303 }, (_, index) => ({
		id: `wait-${index}`,
		name: `Stop ${index}`,
		lat: 45.53 + (Math.floor(index / 20) - 8) * 0.001,
		lon: -73.59 + ((index % 20) - 10) * 0.001,
	}));
	await page.route('**/api/stops/slim?provider=stm', (route) =>
		route.fulfill({ json: { generated_utc: '2026-11-21T00:00:00Z', stops } }),
	);
	await page.route('**/api/map-record?*', (route) =>
		route.fulfill({
			json: {
				measure: 'excess_wait_time',
				minimum_sample: 20,
				line: stops.map(() => '24'),
				direction: stops.map(() => 0),
				stop: stops.map(({ id }) => id),
				value: stops.map((_, i) => (i === 302 ? null : i)),
				sample: stops.map((_, i) => (i === 302 ? 3 : 40)),
				state: stops.map((_, i) => (i === 302 ? 'too_few_to_judge' : 'measured')),
				low_coverage: stops.map(() => false),
				evidence: { days_not_measured: [] },
			},
		}),
	);
	await page.goto(`/map?provider=stm&${period}&mapLayer=waits&mapview=-73.59,45.53,9.2,0,0`);
	await openMapInView(page);

	const list = page.getByRole('region', { name: 'Extra wait in view' });
	const markIds = async () => new Set((await recordMarks(page)).map(({ id }) => id));
	const expectAllVisible = async (expectSub10: boolean) => {
		if (expectSub10) {
			await expect
				.poll(async () => (await recordCameraZoom(page)) ?? Number.POSITIVE_INFINITY)
				.toBeLessThanOrEqual(9.5);
		}
		await expect.poll(async () => (await markIds()).size).toBe(303);
		expect(await markIds()).toContain('["24",0,"wait-301"]');
		expect(await markIds()).toContain('["24",0,"wait-1"]');
		expect(await markIds()).toContain('["24",0,"wait-302"]');
		await expect(page.locator('[data-record-cap-note]')).toHaveCount(0);
		await expect(page.locator('[data-record-cap-legend-note]')).toHaveCount(0);
		await expect(list.getByText('303', { exact: true })).toBeVisible();
	};
	await expectAllVisible(true);

	await closeMapInView(page);
	await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
	await openMapInView(page);
	await expectAllVisible(false);

	await closeMapInView(page);
	await page.getByRole('button', { name: 'Zoom out', exact: true }).click();
	await openMapInView(page);
	await expectAllVisible(true);
});

for (const provider of providers) {
	for (const locale of ['en', 'fr']) {
		for (const layer of ['clear-run', 'speed', 'waits']) {
			test(`${provider.id} ${locale} maps and lists ${layer} readings @theme`, async ({
				page,
			}, info) => {
				const fr = locale === 'fr';
				const waits = layer === 'waits';
				const speed = layer === 'speed';
				const listName = waits
					? fr
						? 'Attentes en plus en vue'
						: 'Extra wait in view'
					: speed
						? fr
							? 'Vitesses en vue'
							: 'Speed in view'
						: fr
							? 'Ralentissements en vue'
							: 'Traffic delay in view';
				const legendName = waits
					? fr
						? 'Attente en plus à chaque arrêt'
						: 'Extra wait at each stop'
					: speed
						? fr
							? 'Vitesse des véhicules entre deux arrêts lorsque la circulation est fluide'
							: 'Vehicle speed between two stops when traffic is clear'
						: fr
							? 'Temps perdu entre deux arrêts, par rapport aux passages les plus rapides'
							: 'Time lost between two stops, against the fastest passes';
				await setup(page, provider);

				for (const width of waits ? [390, 1024, 1440] : [390, 1440]) {
					const phone = width === 390;
					await page.setViewportSize({ width, height: phone ? 844 : 900 });
					const readingResponse = page.waitForResponse(
						(response) =>
							response.url().includes(`/api/map-record?`) &&
							new URL(response.url()).searchParams.get('layer') === layer,
					);
					await page.goto(
						`${fr ? '/fr' : ''}/map?provider=${provider.id}&${period}&mapLayer=${layer}`,
					);
					expect((await readingResponse).ok()).toBe(true);
					await openMapInView(page);

					const list = page.getByRole('region', { name: listName });
					const rows = list.getByRole('listitem');
					await expect(rows).toHaveCount(waits ? 5 : 4);
					await expect(rows.first()).toContainText(
						waits ? /1[.,]5\s+min/u : speed ? /11\s+km\/h/u : /1[.,]6\s+min/u,
					);
					if (waits) {
						await expect(
							rows.getByRole('link', { name: fr ? /ligne 51\b/u : /line 51\b/u }).first(),
						).toHaveAccessibleName(
							new RegExp(`${fr ? 'Vers' : 'Toward'} ${provider.stops[3][0]}`, 'u'),
						);
					}
					const id = waits ? '["51",0,"K1-A"]' : '["K1-B","K1-C",1,1]';
					await expect
						.poll(() => recordMarks(page))
						.toContainEqual(
							expect.objectContaining({
								id,
								step: waits ? 2 : speed ? 4 : 3,
							}),
						);
					if (waits) {
						const stopRows = rows.filter({ hasText: provider.stops[0][0] });
						await expect(stopRows).toHaveCount(2);
						await expect(stopRows.first().getByRole('link')).toHaveAccessibleName(
							fr ? /ligne 51\b/u : /line 51\b/u,
						);
						await expect(stopRows.last().getByRole('link')).toHaveAccessibleName(
							fr ? /ligne 24\b/u : /line 24\b/u,
						);
						await expect(stopRows.last()).toContainText(/-8\s+s/u);
						expect((await recordMarks(page)).some((mark) => mark.id === '["24",0,"K1-A"]')).toBe(
							false,
						);
					}

					const evidence = process.env.TRANSIT_K1_PICTURES;
					if (evidence)
						await page.screenshot({
							path: join(
								evidence,
								`${layer}-${provider.id}-${locale}-${width}-${info.project.name}.png`,
							),
							animations: 'disabled',
						});
					await rows.first().getByRole('link').press('Enter');
					const selection = page.locator('[data-slot="record-map-selection"]');
					await expect(selection).toContainText(
						waits ? /1[.,]5\s+min/u : speed ? /11\s+km\/h/u : /1[.,]6\s+min/u,
					);
					if (!waits) {
						await expect(selection).toContainText(fr ? 'Passage typique' : 'Typical pass');
						await expect(selection).toContainText(/2[.,]9\s+min/u);
					}

					if (phone) await openMapLegend(page);
					const legend = page.locator(
						phone ? '[data-map-legend="phone"]' : '[data-map-legend="desktop"]',
					);
					await expect(legend.getByText(legendName, { exact: true })).toBeVisible();
					if (waits) {
						await expect(
							legend.getByText(
								fr
									? /^La carte montre la plus longue attente/u
									: /^The map shows the longest wait/u,
							),
						).toBeVisible();
						expect(
							await legend.evaluate(async (node) => {
								await document.fonts.ready;
								const box = node.getBoundingClientRect();
								const range = document.createRange();
								const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
								while (walker.nextNode()) {
									range.selectNodeContents(walker.currentNode);
									for (const text of range.getClientRects()) {
										if (
											text.width > 0 &&
											(text.left < box.left - 1 ||
												text.right > box.right + 1 ||
												text.top < box.top - 1 ||
												text.bottom > box.bottom + 1)
										)
											return false;
									}
								}
								return true;
							}),
						).toBe(true);
					}
					if (!phone) {
						const rail = page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
						await expect(rail).toBeVisible();
						const [railBox, bounds] = await Promise.all([
							rail.boundingBox(),
							page.locator('.map-surface').boundingBox(),
						]);
						expect(railBox!.y + railBox!.height).toBeLessThanOrEqual(
							bounds!.y + bounds!.height + 1,
						);
						await legend.scrollIntoViewIfNeeded();
						const box = (await legend.boundingBox())!;
						expect(box.x).toBeGreaterThanOrEqual(railBox!.x - 1);
						expect(box.x + box.width).toBeLessThanOrEqual(railBox!.x + railBox!.width + 1);
						expect(box.y + box.height).toBeLessThanOrEqual(bounds!.y + bounds!.height + 1);
						if (waits) {
							const outside = await rail.evaluate((node) => {
								const panel = node.getBoundingClientRect();
								return [...node.children].flatMap((child) =>
									[...child.getClientRects()]
										.filter(
											(rect) =>
												rect.width > 0 &&
												rect.height > 0 &&
												(rect.left < panel.left - 1 || rect.right > panel.right + 1),
										)
										.map(() => child.getAttribute('data-slot') ?? child.tagName),
								);
							});
							expect(outside, `left panel children at ${width}px`).toEqual([]);
						}
					}
					if (phone) await closeMapInView(page);
					await openMapControls(page);
					const trafficDelay = page.getByRole('radio', {
						name: fr ? 'Ralentissements' : 'Traffic delay',
					});
					await expect(trafficDelay).toBeVisible();
					expect(
						await trafficDelay.evaluate(async (button) => {
							await document.fonts.ready;
							const text = document.createRange();
							text.selectNodeContents(button);
							return new Set([...text.getClientRects()].map(({ top }) => top)).size;
						}),
					).toBe(1);
					await expect(
						page.getByRole('radio', {
							name: waits
								? fr
									? 'Attente en plus'
									: 'Extra wait'
								: speed
									? fr
										? 'Vitesse'
										: 'Speed'
									: fr
										? 'Ralentissements'
										: 'Traffic delay',
						}),
					).toBeChecked();
					if (phone) await closeMapInView(page);
				}
			});
		}
	}
}
