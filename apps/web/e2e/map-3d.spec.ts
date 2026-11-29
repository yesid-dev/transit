import { expect, test, type Locator, type Page } from '@playwright/test';
import { join } from 'node:path';
import {
	closeMapControls,
	closeMapInView,
	openMapControls,
	openMapInView,
	openMapLegend,
} from './map-frame-controls';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

interface RecordRender {
	pitch: number;
	raisedCorridors: { height: number; fraction: number }[];
	camera: { zoom: number; moving: boolean; ready: boolean; recordUpdates: number };
}

function readRecordRender(page: Page): Promise<RecordRender | null> {
	return page.locator('[data-map-runtime]').evaluate((element) => {
		const inspect = Reflect.get(element, Symbol.for('transit.map.renderReceipt'));
		return typeof inspect === 'function' ? inspect(true) : null;
	});
}

async function zoomWith(page: Page, button: Locator) {
	const before = (await readRecordRender(page))!.camera.zoom;
	await button.click();
	await expect
		.poll(async () => {
			const camera = (await readRecordRender(page))?.camera;
			return Boolean(camera?.ready && !camera.moving && camera.zoom !== before);
		})
		.toBe(true);
	return (await readRecordRender(page))!.camera;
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
						(await readRecordRender(page))?.raisedCorridors.some(
							({ height, fraction }) => height > 0 && fraction > 0 && fraction < 1,
						),
					)
					.toBe(true);
				const raised = (await readRecordRender(page))!.raisedCorridors;
				for (const { height, fraction } of raised) {
					expect(Number.isFinite(fraction)).toBe(true);
					if (height === 0) expect(fraction).toBe(0);
					// Fixture peak is 42 s (~0.36 fraction); calm readings stay well below full ceiling.
					if (height <= 45) expect(fraction).toBeLessThan(0.5);
				}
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
				await expect(legend.locator('.good-to-bad-ramp')).toHaveCSS(
					'background-image',
					/linear-gradient\(.*in oklab/u,
				);
				if (phone) await closeMapInView(page);
				else {
					const rail = page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
					const [legendBounds, railBounds] = await Promise.all([
						legend.boundingBox(),
						rail.boundingBox(),
					]);
					expect(legendBounds!.y + legendBounds!.height).toBeLessThanOrEqual(
						railBounds!.y + railBounds!.height + 1,
					);
					// Verify 1280x800 laptop height either fits Legend unclipped or shows the scroll cue.
					await page.setViewportSize({ width: 1280, height: 800 });
					const [laptopLegend, laptopRail] = await Promise.all([
						legend.boundingBox(),
						rail.boundingBox(),
					]);
					const clipped =
						laptopLegend!.y + laptopLegend!.height > laptopRail!.y + laptopRail!.height + 1;
					if (clipped) {
						await expect(rail.locator('[data-slot="map-rail-scroll-cue"]')).toBeVisible();
					}
					await page.setViewportSize({ width, height: 900 });
				}

				await expect.poll(async () => (await readRecordRender(page))?.camera.ready).toBe(true);
				const first = (await readRecordRender(page))!.camera;
				const requestCount = requests.length;
				const zoomIn = page.getByRole('button', {
					name: fr ? 'Zoom avant' : 'Zoom in',
					exact: true,
				});
				const zoomOut = page.getByRole('button', {
					name: fr ? 'Zoom arrière' : 'Zoom out',
					exact: true,
				});
				let current = first;
				const detail = (zoom: number) => zoom >= 13;
				const overview = (zoom: number) => zoom <= 12;
				for (const [control, reached] of [
					[zoomIn, detail],
					[zoomOut, overview],
					[zoomIn, detail],
				] as const) {
					for (let i = 0; i < 6 && !reached(current.zoom); i++) {
						current = await zoomWith(page, control);
						expect(current.recordUpdates).toBe(first.recordUpdates);
					}
					expect(reached(current.zoom)).toBe(true);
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

test('3D view raises Late stops columns and hover peek appears near cursor without covering it', async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await recordMapFixture(page, true, 'stm', 'complete');
	await page.setViewportSize({ width: 1440, height: 900 });
	const params = new URLSearchParams(recordMapPeriod);
	params.set('provider', 'stm');
	params.set('mapLayer', 'stops');
	params.set('mapview', '-73.621,45.547,13.5,0,0');
	await page.goto(`/map?${params}`);
	await openMapControls(page);

	const toggle = page.getByRole('switch', { name: '3D view' });
	await expect(toggle).toBeVisible();
	await toggle.click();
	await expect(toggle).toHaveAttribute('aria-checked', 'true');
	await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
	await expect
		.poll(async () => (await readRecordRender(page))?.raisedCorridors.length ?? 0)
		.toBeGreaterThan(0);

	const legend = page.locator('[data-map-legend="desktop"]');
	await expect(legend.locator('[data-corridor-height-note]')).toContainText('higher late share');

	// Hover the centre of the map where MR5 (Jean-Talon, 55% late) sits in 3D and verify cursor-anchored peek.
	const surface = page.locator('.map-surface');
	const box = (await surface.boundingBox())!;
	const cursorX = box.x + box.width / 2;
	const cursorY = box.y + box.height / 2;
	await page.mouse.move(cursorX, cursorY);
	const peek = page.locator('[data-slot="map-hover-peek"]');
	await expect(peek).toBeVisible();
	await expect(peek).toContainText('Jean-Talon');
	await expect(peek).toContainText('55.0%');
	const peekBox = (await peek.boundingBox())!;
	const coversCursor =
		cursorX >= peekBox.x &&
		cursorX <= peekBox.x + peekBox.width &&
		cursorY >= peekBox.y &&
		cursorY <= peekBox.y + peekBox.height;
	expect(coversCursor).toBe(false);
});
