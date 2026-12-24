import { expect, test, type Locator } from '@playwright/test';
import { join } from 'node:path';
import {
	captureFixture,
	captureTrip,
	captureTripReport,
	captureUrl,
	captureVehicle,
	liveTripsUrl,
} from './capture-fixture';
import { openMapInView, waitForMapReady } from './map-frame-controls';

// Longest headsigns in the published STM and OC Transpo schedule editions for 26 November 2026.
const fixtures = [
	{
		city: 'stm',
		line: '747',
		latitude: 45.5,
		longitude: -73.6,
		destination: 'Est - Vers le centre-ville de Montréal trajet 1 gare d’autocars de Montréal',
		match: 'gare d’autocars de Montréal',
	},
	{
		city: 'octranspo',
		line: '98',
		latitude: 45.41,
		longitude: -75.69,
		destination: 'South Keys / Hunt Club Loop ~ South Keys / Boucle Hunt Club',
		match: 'Hunt Club',
	},
] as const;

async function expectFits(panel: Locator) {
	await expect(panel).toBeVisible();
	await expect
		.poll(() => panel.evaluate((node) => node.scrollWidth - node.clientWidth))
		.toBeLessThanOrEqual(0);
}

for (const fixture of fixtures) {
	for (const locale of ['en', 'fr'] as const) {
		test(`${fixture.city} ${locale} map panels fit long destinations and keep the delay visible @theme`, async ({
			page,
		}, info) => {
			const fr = locale === 'fr';
			const now = Date.now();
			const vehicleId = '40061';
			await page.clock.setFixedTime(now + 5_000);
			await page.route(captureUrl, (route) =>
				route.fulfill({
					json: captureFixture(now, {
						city: fixture.city,
						vehicle_positions: [
							captureVehicle(now, {
								vehicle_id: vehicleId,
								route_id: fixture.line,
								latitude: fixture.latitude,
								longitude: fixture.longitude,
								direction_id: 0,
								delay: 660,
							}),
						],
					}),
				}),
			);
			await page.route(liveTripsUrl, (route) =>
				route.fulfill({
					json: captureTripReport(fixture.city, new Date(now).toISOString(), [
						{ ...captureTrip('T1', fixture.line, []), direction_id: 0 },
					]),
				}),
			);
			await page.route(`**/api/schedule-edition?city=${fixture.city}`, async (route) => {
				const response = await route.fetch();
				const body = await response.json();
				if (!body.schedule.routes.some(({ id }: { id: string }) => id === fixture.line))
					body.schedule.routes.push({ id: fixture.line, short: fixture.line, type: 3 });
				body.schedule.route_directions[fixture.line] = [{ dir: 0, headsign: fixture.destination }];
				await route.fulfill({ response, json: body });
			});

			await page.setViewportSize({ width: 1024, height: 900 });
			await page.goto(`${fr ? '/fr' : ''}/map?provider=${fixture.city}`);
			await waitForMapReady(page);
			const left = page
				.locator('[data-slot="surface-rail"]')
				.filter({ has: page.locator('[data-frame-controls="desktop"]') });
			const right = page.locator('aside[data-slot="map-details"]');
			const row = right.locator(`[data-report-id="${vehicleId}"]`);
			const delay = row.locator('[data-map-row-value]');
			const destination = row.locator('small');
			const selection = page.locator('[data-slot="map-detail-overlay"]');

			for (const width of [1024, 1280, 1440, 1920]) {
				await page.setViewportSize({ width, height: 900 });
				await expect(destination).toContainText(fixture.match);
				await expect(delay).toBeVisible();
				await expect(delay).toContainText(/11\s*min/u);
				await expectFits(left);
				await expectFits(right);
				const destinationBounds = await destination.boundingBox();
				const nameBounds = await row.locator('[data-map-row-name]').boundingBox();
				const delayBounds = await delay.boundingBox();
				expect(destinationBounds!.x).toBeCloseTo(nameBounds!.x, 0);
				expect(destinationBounds!.x + destinationBounds!.width).toBeCloseTo(
					delayBounds!.x + delayBounds!.width,
					0,
				);
				expect(destinationBounds!.y).toBeGreaterThan(delayBounds!.y);
				expect(
					await delay.evaluate((column) => {
						const pane = column.closest('aside[data-slot="map-details"]')!;
						const limit = pane.getBoundingClientRect().left + pane.clientLeft + pane.clientWidth;
						return Math.round(column.getBoundingClientRect().right - limit);
					}),
				).toBeLessThanOrEqual(0);
				if (width === 1024 && fixture.city === 'stm') {
					expect(
						await destination.evaluate((node) => {
							const range = document.createRange();
							range.selectNodeContents(node);
							return range.getClientRects().length;
						}),
					).toBeGreaterThan(1);
				}
				const evidence = process.env.TRANSIT_MAP_PANEL_EVIDENCE_DIR;
				if (
					evidence &&
					width === 1440 &&
					!fr &&
					fixture.city === 'stm' &&
					info.project.name === 'dark'
				)
					await page.screenshot({ path: join(evidence, 'stm-en-1440.png') });

				await row.getByRole('link', { name: vehicleId }).click();
				const selectedDestination = selection.locator('[data-slot="map-selection-destination"]');
				const selectedDelay = selection.locator('.selection-delay');
				await expect(selectedDestination).toContainText(fixture.match);
				await expect(selectedDelay).toContainText(/11\s*min/u);
				const selectedDestinationBounds = await selectedDestination.boundingBox();
				const selectedDelayBounds = await selectedDelay.boundingBox();
				expect(selectedDestinationBounds!.x).toBeLessThan(selectedDelayBounds!.x);
				expect(selectedDestinationBounds!.y).toBeGreaterThan(selectedDelayBounds!.y);
				await expectFits(selection);
				await expectFits(right);
				await expectFits(left);
				await selection
					.getByRole('button', { name: fr ? 'Effacer la sélection' : 'Clear selection' })
					.click();
				await expect(selection).toBeHidden();
			}
		});
	}
}

for (const locale of ['en', 'fr'] as const) {
	test(`phone bottom sheet keeps live vehicle numbers whole without overlapping delay at 200% text (${locale})`, async ({
		page,
	}, info) => {
		test.skip(info.project.name !== 'phone');
		const fr = locale === 'fr';
		const fixture = fixtures[0];
		const now = Date.now();
		const vehicleId = '38038';
		await page.clock.setFixedTime(now + 5_000);
		await page.route(captureUrl, (route) =>
			route.fulfill({
				json: captureFixture(now, {
					city: fixture.city,
					vehicle_positions: [
						captureVehicle(now, {
							vehicle_id: vehicleId,
							route_id: fixture.line,
							latitude: fixture.latitude,
							longitude: fixture.longitude,
							direction_id: 0,
							delay: 660,
						}),
					],
				}),
			}),
		);
		await page.route(liveTripsUrl, (route) =>
			route.fulfill({
				json: captureTripReport(fixture.city, new Date(now).toISOString(), [
					{ ...captureTrip('T1', fixture.line, []), direction_id: 0 },
				]),
			}),
		);

		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`${fr ? '/fr' : ''}/map?provider=${fixture.city}`, {
			waitUntil: 'networkidle',
		});
		await openMapInView(page);
		const sheet = page.locator('[data-slot="map-mobile-sheet"]');
		const row = sheet.locator(`[data-report-id="${vehicleId}"]`);
		await expect(row).toBeVisible();

		// At 100% text, code, fleet number, and delay stay side by side on one row.
		const row100 = await row.evaluate((node) => {
			const name = node.querySelector<HTMLElement>('[data-map-row-name]')!.getBoundingClientRect();
			const value = node
				.querySelector<HTMLElement>('[data-map-row-value]')!
				.getBoundingClientRect();
			return {
				sameRow: Math.abs(name.top - value.top) < 8,
				gapX: Math.round((value.left - name.right) * 10) / 10,
			};
		});
		expect(row100.sameRow, `${locale} 390px 100% vehicle row should remain inline`).toBe(true);
		expect(row100.gapX, `${locale} 390px 100% name and value overlap`).toBeGreaterThanOrEqual(0);

		await page.addStyleTag({ content: 'html { font-size: 200%; }' });
		await page.evaluate(() => document.fonts.ready);

		for (const viewport of [
			{ width: 390, height: 844 },
			{ width: 320, height: 640 },
		]) {
			await page.setViewportSize(viewport);
			await row.scrollIntoViewIfNeeded();
			const metrics = await row.evaluate((node) => {
				const list = node.closest('ul')!;
				const nameEl = node.querySelector<HTMLElement>('[data-map-row-name]')!;
				const valueEl = node.querySelector<HTMLElement>('[data-map-row-value]')!;
				const nameBox = nameEl.getBoundingClientRect();
				const valueBox = valueEl.getBoundingClientRect();
				const range = document.createRange();
				range.selectNodeContents(nameEl);
				const nameLines = [...range.getClientRects()].filter(
					(rect) => rect.width >= 0.5 && rect.height >= 0.5,
				);
				const textRight = Math.max(...nameLines.map((rect) => rect.right), nameBox.right);
				const textBottom = Math.max(...nameLines.map((rect) => rect.bottom), nameBox.bottom);
				const horizOverlap =
					Math.min(textRight, valueBox.right) - Math.max(nameBox.left, valueBox.left);
				const vertOverlap =
					Math.min(textBottom, valueBox.bottom) - Math.max(nameBox.top, valueBox.top);
				return {
					nameBoxWidth: Math.round(nameBox.width * 10) / 10,
					nameLineCount: new Set(nameLines.map((rect) => Math.round(rect.top / 4))).size,
					overlaps: horizOverlap > 0.5 && vertOverlap > 0.5,
					valueBelowName: valueBox.top >= nameBox.bottom - 1,
					listOverflowX: list.scrollWidth - list.clientWidth,
					valueOverflowX: valueEl.scrollWidth - valueEl.clientWidth,
				};
			});
			const tag = `${locale} ${viewport.width}x${viewport.height} 200%`;
			expect(metrics.nameBoxWidth, `${tag} collapsed fleet number column`).toBeGreaterThan(80);
			expect(metrics.nameLineCount, `${tag} wrapped 5-digit fleet number`).toBe(1);
			expect(metrics.overlaps, `${tag} fleet number overlaps delay`).toBe(false);
			expect(metrics.valueBelowName, `${tag} delay should stack below fleet number`).toBe(true);
			expect(metrics.listOverflowX, `${tag} live list overflows horizontally`).toBeLessThanOrEqual(
				1,
			);
			expect(
				metrics.valueOverflowX,
				`${tag} status text overflows horizontally`,
			).toBeLessThanOrEqual(1);
		}
	});
}
