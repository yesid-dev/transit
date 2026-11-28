import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import {
	closeMapControls,
	closeMapInView,
	openMapControls,
	openMapInView,
	openMapLegend,
} from './map-frame-controls';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

interface CorridorCamera {
	zoomTo: (zoom: number) => void;
	moving: boolean;
	loaded: boolean;
	recordUpdates: () => number;
}

interface RecordRender {
	pitch: number;
	raisedCorridors: { height: number }[];
}

function readRecordRender(page: Page): Promise<RecordRender | null> {
	return page.locator('[data-map-runtime]').evaluate((element) => {
		const inspect = Reflect.get(element, Symbol.for('transit.map.renderReceipt'));
		return typeof inspect === 'function' ? inspect() : null;
	});
}

for (const provider of ['stm', 'octranspo']) {
	for (const locale of ['en', 'fr'] as const) {
		test(`${provider} ${locale} raises the same Record readings with a keyboard switch @theme`, async ({
			page,
		}, info) => {
			const fr = locale === 'fr';
			await page.emulateMedia({ reducedMotion: 'reduce' });
			const requests = await recordMapFixture(page, true, provider, 'complete');
			const params = new URLSearchParams(recordMapPeriod);
			params.set('provider', provider);
			params.set('mapLayer', 'corridors');
			const reading = page.getByRole('region', { name: /^0[.,]7\s+min\b/u });
			const switchName = fr ? 'Vue 3D' : '3D view';

			for (const width of [390, 1440]) {
				const phone = width < 1024;
				await page.setViewportSize({ width, height: phone ? 844 : 900 });
				await page.goto(`${fr ? '/fr' : ''}/map?${params}`);
				await openMapInView(page);
				await expect(reading).toBeVisible();
				if (phone) await closeMapInView(page);
				await openMapControls(page);
				const toggle = page.getByRole('switch', { name: switchName });
				await expect(toggle).toHaveAttribute('aria-checked', 'false');
				await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(0);
				await expect
					.poll(async () => (await readRecordRender(page))?.raisedCorridors.length)
					.toBe(0);

				await toggle.press('Space');
				await expect(toggle).toBeFocused();
				await expect(toggle).toHaveAttribute('aria-checked', 'true');
				await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
				await expect
					.poll(async () =>
						(await readRecordRender(page))?.raisedCorridors.some(({ height }) => height > 0),
					)
					.toBe(true);
				if (phone) await closeMapControls(page);

				const evidence = process.env.TRANSIT_K3_PICTURES;
				if (evidence)
					await page.screenshot({
						path: join(evidence, `${provider}-${locale}-${width}-${info.project.name}.png`),
						animations: 'disabled',
					});
				await openMapInView(page);
				await expect(reading).toBeVisible();
				if (phone) {
					await closeMapInView(page);
					await openMapLegend(page);
				}
				const legend = page.locator('[data-map-legend]:visible');
				await expect(legend.locator('[data-corridor-height-note]')).toContainText(
					fr ? 'plus le temps perdu est grand' : 'show more time lost',
				);
				if (phone) await closeMapInView(page);
				else {
					const [legendBounds, railBounds] = await Promise.all([
						legend.boundingBox(),
						page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)').boundingBox(),
					]);
					expect(legendBounds!.y + legendBounds!.height).toBeLessThanOrEqual(
						railBounds!.y + railBounds!.height + 1,
					);
				}

				await page.waitForFunction(() => Reflect.get(window, '__transitMap')?.loaded);
				const before = await page.evaluate(() =>
					(Reflect.get(window, '__transitMap') as CorridorCamera).recordUpdates(),
				);
				const requestCount = requests.length;
				for (const zoom of [13.4, 11.8, 13.4]) {
					await page.evaluate(
						(next) => (Reflect.get(window, '__transitMap') as CorridorCamera).zoomTo(next),
						zoom,
					);
					await page.waitForFunction(() => {
						const map = Reflect.get(window, '__transitMap') as CorridorCamera;
						return !map.moving && map.loaded;
					});
					expect(
						await page.evaluate(() =>
							(Reflect.get(window, '__transitMap') as CorridorCamera).recordUpdates(),
						),
					).toBe(before);
				}
				expect(requests).toHaveLength(requestCount);
				if (!phone) {
					await toggle.press('Enter');
					await expect(toggle).toHaveAttribute('aria-checked', 'false');
					await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(0);
				}
			}
		});
	}
}
