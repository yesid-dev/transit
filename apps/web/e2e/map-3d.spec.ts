import { expect, test, type Locator, type Page } from '@playwright/test';
import { join } from 'node:path';
import {
	closeMapControls,
	closeMapInView,
	openMapControls,
	openMapInView,
	openMapLegend,
	waitForMapReady,
} from './map-frame-controls';
import { captureFixture, captureUrl, captureVehicle } from './capture-fixture';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

interface RecordRender {
	pitch: number;
	flatMeasuredStops: number;
	flatMeasuredLines: number;
	raisedCorridors: { height: number; fraction: number }[];
	liveVehicles3d: {
		ready: boolean;
		unavailable: boolean;
		active: boolean;
		drawnCount: number;
		pitchFactor: number;
	} | null;
	camera: { zoom: number; moving: boolean; ready: boolean; recordUpdates: number };
}

interface OverlayRenderReceipt {
	projectedCount: number;
	paintedBodyCount: number;
	bodyRenderer?: '2d' | '3d';
	threeDReady?: boolean;
}

function readOverlayReceipt(page: Page): Promise<OverlayRenderReceipt | null> {
	return page.locator('[data-slot="vehicle-overlay"]').evaluate((element) => {
		const value = Reflect.get(element, Symbol.for('transit.map.vehicleOverlayReceipt'));
		return value && typeof value === 'object' ? (value as OverlayRenderReceipt) : null;
	});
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
				expect((await readRecordRender(page))?.flatMeasuredLines).toBe(0);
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
				await expect(legend.locator('.severity-ramp')).toHaveCSS(
					'background-image',
					/linear-gradient\(.*in oklab/u,
				);
				if (phone) await closeMapInView(page);
				else {
					const rail = page.locator('.app-frame-controls-rail:not(.surface-rail--mobile)');
					for (const size of [
						{ width, height: 900 },
						{ width: 1280, height: 800 },
					]) {
						await page.setViewportSize(size);
						await rail.evaluate((node) => {
							node.scrollTop = 0;
						});
						const [legendBounds, railBounds] = await Promise.all([
							legend.boundingBox(),
							rail.boundingBox(),
						]);
						const clipped =
							legendBounds!.y + legendBounds!.height > railBounds!.y + railBounds!.height + 1;
						if (clipped) {
							await expect(rail.locator('[data-slot="map-rail-scroll-cue"]')).toBeVisible();
						}
						await legend.scrollIntoViewIfNeeded();
						const scrolledLegend = (await legend.boundingBox())!;
						expect(scrolledLegend.x).toBeGreaterThanOrEqual(railBounds!.x - 1);
						expect(scrolledLegend.x + scrolledLegend.width).toBeLessThanOrEqual(
							railBounds!.x + railBounds!.width + 1,
						);
						expect(scrolledLegend.y + scrolledLegend.height).toBeLessThanOrEqual(
							railBounds!.y + railBounds!.height + 1,
						);
					}
					await page.setViewportSize({ width, height: 900 });
					await rail.evaluate((node) => {
						node.scrollTop = 0;
					});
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

test('unified 3D Late stops column layer draws once in 2D and 3D with hover and click in both', async ({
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

	// In flat 2D (pitch = 0), measured stops come solely from the unified column layer (0 duplicate 2D circles)
	// and raisedCorridors stays empty while hover and click work cleanly.
	await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(0);
	await expect.poll(async () => (await readRecordRender(page))?.flatMeasuredStops).toBe(0);
	await expect.poll(async () => (await readRecordRender(page))?.raisedCorridors.length).toBe(0);

	const surface = page.locator('.map-surface');
	const box = (await surface.boundingBox())!;
	const cursorX = box.x + box.width / 2;
	const cursorY = box.y + box.height / 2;
	await page.mouse.move(cursorX, cursorY);
	const peek = page.locator('[data-slot="map-hover-card"]');
	await expect(peek).toBeVisible();
	await expect(peek).toContainText('Jean-Talon');
	await expect(peek).toContainText('55.0%');
	await page.mouse.click(cursorX, cursorY);
	const selection = page.locator('[data-slot="record-map-selection"]');
	await expect(selection).toContainText('Jean-Talon');
	await selection.getByRole('button', { name: 'Back' }).click();

	// Toggle 3D view: the exact same dots rise into 3D columns with 0 duplicate 2D circles.
	const toggle = page.getByRole('switch', { name: '3D view' });
	await expect(toggle).toBeVisible();
	await toggle.click();
	await expect(toggle).toHaveAttribute('aria-checked', 'true');
	await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
	await expect.poll(async () => (await readRecordRender(page))?.flatMeasuredStops).toBe(0);
	await expect
		.poll(async () => (await readRecordRender(page))?.raisedCorridors.length ?? 0)
		.toBeGreaterThan(0);

	const legend = page.locator('[data-map-legend="desktop"]');
	await expect(legend.locator('[data-corridor-height-note]')).toContainText('higher late share');

	// Hover and click the raised column in 3D and verify cursor-anchored peek never covers the cursor.
	await page.mouse.move(cursorX + 4, cursorY);
	await page.mouse.move(cursorX, cursorY);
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

	await page.mouse.click(cursorX, cursorY);
	await expect(selection).toContainText('Jean-Talon');
});

test('renders all >300 Traffic delay stretches at far overview zoom in both 2D and 3D', async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: 'reduce' });
	// Phone viewport keeps STM minZoom below 9 so mapview zoom 9.2 is genuinely honored.
	await page.setViewportSize({ width: 390, height: 844 });
	const count = 306;
	const stops = Array.from({ length: count + 1 }, (_, i) => ({
		id: `F-${i}`,
		name: `Stop ${i}`,
		lat: 45.51 + (Math.floor(i / 25) - 6) * 0.004,
		lon: -73.59 + ((i % 25) - 12) * 0.004,
	}));
	const paths = Array.from({ length: count }, (_, i) => [
		'24',
		0,
		stops[i]!.id,
		stops[i + 1]!.id,
		[
			[stops[i]!.lon, stops[i]!.lat],
			[stops[i + 1]!.lon, stops[i + 1]!.lat],
		],
	]);
	await page.route('**/api/stops/slim?provider=stm', (route) =>
		route.fulfill({ json: { generated_utc: '2026-11-21T00:00:00Z', stops } }),
	);
	await page.route('**/api/corridor-map?city=stm', (route) =>
		route.fulfill({ json: { schedule: { date: '2026-11-21', paths } } }),
	);
	await page.route('**/api/map-record?*', (route) =>
		route.fulfill({
			json: {
				measure: 'stretch_time_lost',
				minimum_sample: 20,
				from_stop: Array.from({ length: count }, (_, i) => stops[i]!.id),
				to_stop: Array.from({ length: count }, (_, i) => stops[i + 1]!.id),
				pieces: Array.from({ length: count }, () => 1),
				piece: Array.from({ length: count }, () => 1),
				length_m: Array.from({ length: count }, () => 250),
				from_lat: Array.from({ length: count }, (_, i) => stops[i]!.lat),
				from_lon: Array.from({ length: count }, (_, i) => stops[i]!.lon),
				to_lat: Array.from({ length: count }, (_, i) => stops[i + 1]!.lat),
				to_lon: Array.from({ length: count }, (_, i) => stops[i + 1]!.lon),
				passes: Array.from({ length: count }, () => 30),
				clear_run_seconds: Array.from({ length: count }, () => 30),
				median_seconds: Array.from({ length: count }, (_, i) => 30 + i),
				time_lost_seconds: Array.from({ length: count }, (_, i) => i),
				total_time_lost_seconds: Array.from({ length: count }, (_, i) => i * 30),
				clear_run_speed_kmh: Array.from({ length: count }, () => 24),
				value: Array.from({ length: count }, (_, i) => i),
				state: Array.from({ length: count }, () => 'measured'),
				evidence: { days_not_measured: [] },
			},
		}),
	);
	const params = new URLSearchParams(recordMapPeriod);
	params.set('provider', 'stm');
	params.set('mapLayer', 'clear-run');
	params.set('mapview', '-73.59,45.51,9.2,0,0');
	await page.goto(`/map?${params}`);
	await openMapControls(page);

	// At genuine sub-10 far zoom (~9.2) in 2D: all 306 measured stretches render (beyond the former 300 cap).
	await expect(page.locator('[data-record-cap-note]')).toHaveCount(0);
	await expect
		.poll(async () => (await readRecordRender(page))?.camera.zoom ?? Number.POSITIVE_INFINITY)
		.toBeLessThanOrEqual(9.5);
	await expect
		.poll(async () => (await readRecordRender(page))?.flatMeasuredLines ?? 0)
		.toBeGreaterThan(300);

	// Toggle 3D at far zoom ~9.2: all 306 corridor profiles render in 3D with zero duplicate 2D lines.
	await page.getByRole('switch', { name: '3D view' }).click();
	await closeMapControls(page);
	await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
	await expect
		.poll(async () => (await readRecordRender(page))?.camera.zoom ?? Number.POSITIVE_INFINITY)
		.toBeLessThanOrEqual(9.5);
	await expect.poll(async () => (await readRecordRender(page))?.flatMeasuredLines).toBe(0);
	await expect
		.poll(async () => (await readRecordRender(page))?.raisedCorridors.length ?? 0)
		.toBe(count);
});

for (const locale of ['en', 'fr'] as const) {
	test(`Live 3D ${locale} renders generic 3D vehicles, picks them, preserves pitch across Live and Record, and keeps mobile selection when closing the sheet @theme`, async ({
		page,
	}) => {
		const fr = locale === 'fr';
		await page.emulateMedia({ reducedMotion: 'reduce' });
		const at = Date.parse('2026-11-23T15:59:55Z');
		await recordMapFixture(page, true, 'stm', 'complete');
		await page.route(captureUrl, (route) =>
			route.fulfill({
				json: captureFixture(at, {
					city: 'stm',
					vehicle_positions: [
						captureVehicle(at, {
							id: 'r-ontime',
							vehicle_id: '40101',
							route_id: '24',
							latitude: 45.51,
							longitude: -73.57,
							delay: 0,
							bearing: 90,
							occupancy: 2,
						}),
						captureVehicle(at, {
							id: 'r-late',
							vehicle_id: '40102',
							route_id: '24',
							latitude: 45.513,
							longitude: -73.566,
							delay: 420,
							bearing: 180,
							occupancy: 4,
						}),
						captureVehicle(at, {
							id: 'r-puck',
							vehicle_id: '40103',
							route_id: '55',
							latitude: 45.507,
							longitude: -73.574,
							delay: -180,
							bearing: null,
							occupancy: null,
						}),
					],
				}),
			}),
		);

		const switchName = fr ? 'Vue 3D' : '3D view';
		const recordTabName = fr ? 'Bilan' : 'Record';
		const liveTabName = fr ? 'En direct' : 'Live now';

		for (const width of [390, 1440]) {
			const phone = width < 1024;
			await page.setViewportSize({ width, height: phone ? 844 : 900 });
			const params = new URLSearchParams({
				provider: 'stm',
				recordFrom: '2026-11-18',
				recordTo: '2026-11-21',
				mapview: '-73.57,45.51,14,0,0',
			});
			await page.goto(`${fr ? '/fr' : ''}/map?${params}`);
			await waitForMapReady(page);

			// Flat 2D baseline.
			await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(0);
			await expect
				.poll(async () => (await readOverlayReceipt(page))?.paintedBodyCount ?? 0)
				.toBe(3);
			expect((await readOverlayReceipt(page))?.bodyRenderer).toBe('2d');

			// Toggle 3D view on in Live mode via keyboard Space.
			await openMapControls(page);
			const toggle = page.getByRole('switch', { name: switchName });
			await expect(toggle).toHaveAttribute('aria-checked', 'false');
			await toggle.press('Space');
			await expect(toggle).toHaveAttribute('aria-checked', 'true');
			if (phone) await closeMapControls(page);

			await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
			await expect
				.poll(async () => (await readRecordRender(page))?.liveVehicles3d?.active)
				.toBe(true);
			await expect
				.poll(async () => (await readRecordRender(page))?.liveVehicles3d?.drawnCount ?? 0)
				.toBe(3);
			await expect.poll(async () => (await readOverlayReceipt(page))?.bodyRenderer).toBe('3d');
			expect((await readOverlayReceipt(page))?.paintedBodyCount).toBe(3);

			// Live legend has no delay-height encoding note.
			if (phone) {
				await openMapLegend(page);
			}
			const legend = page.locator('[data-map-legend]:visible');
			await expect(legend.locator('[data-corridor-height-note]')).toHaveCount(0);
			if (phone) await closeMapInView(page);

			// Pick the centre 3D vehicle on the map canvas.
			const surface = page.locator('.map-surface');
			const box = (await surface.boundingBox())!;
			await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
			await expect(page).toHaveURL(/selectedVehicle=40101/);

			if (phone) {
				// Closing the mobile bottom sheet keeps the vehicle selected.
				const sheet = page.locator('[data-slot="map-mobile-sheet"]');
				await expect(sheet).toBeVisible();
				await sheet.getByRole('button', { name: fr ? 'Fermer' : 'Close' }).click();
				await expect(sheet).toBeHidden();
				await expect(page).toHaveURL(/selectedVehicle=40101/);

				// Tapping empty map area outside marks clears the selection.
				await page.mouse.click(box.x + 28, box.y + box.height * 0.3);
				await expect(page).not.toHaveURL(/selectedVehicle=/);
			} else {
				await page
					.getByRole('button', { name: fr ? 'Effacer la sélection' : 'Clear selection' })
					.click();
				await expect(page).not.toHaveURL(/selectedVehicle=/);
			}

			// Switch Live -> Record while pitched: camera stays at 50 deg and Record 3D raises cleanly.
			await openMapControls(page);
			await page.getByRole('radio', { name: recordTabName, exact: true }).click();
			await expect(page.getByRole('switch', { name: switchName })).toHaveAttribute(
				'aria-checked',
				'true',
			);
			if (phone) await closeMapControls(page);
			await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
			await expect
				.poll(async () => (await readRecordRender(page))?.liveVehicles3d?.drawnCount ?? 0)
				.toBe(0);

			// Switch Record -> Live while pitched: camera stays at 50 deg and Live 3D vehicles restore.
			await openMapControls(page);
			await page.getByRole('radio', { name: liveTabName, exact: true }).click();
			await expect(page.getByRole('switch', { name: switchName })).toHaveAttribute(
				'aria-checked',
				'true',
			);
			if (phone) await closeMapControls(page);
			await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(50);
			await expect
				.poll(async () => (await readRecordRender(page))?.liveVehicles3d?.drawnCount ?? 0)
				.toBe(3);

			// Return to flat 2D.
			await openMapControls(page);
			await page.getByRole('switch', { name: switchName }).click();
			await expect.poll(async () => (await readRecordRender(page))?.pitch).toBe(0);
			await expect.poll(async () => (await readOverlayReceipt(page))?.bodyRenderer).toBe('2d');
			if (phone) await closeMapControls(page);
		}
	});
}
