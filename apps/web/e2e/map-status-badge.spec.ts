import { expect, test } from '@playwright/test';
import { captureFixture, captureUrl, captureVehicle } from './capture-fixture';
import { MAP_LOAD_TIMEOUT, waitForMapReady } from './map-frame-controls';
import { defined } from '../src/tests/defined';

test.use({ bypassCSP: true });

type Draw = { x: number; y: number; size: number };
type DrawProbe = Window & { vehicleDraws?: Draw[]; vehicleClears?: number };

// At overview zoom, status badges stay hidden in each theme.
for (const [scheme, forcedColors, heldReading] of [
	['light', 'none', false],
	['dark', 'none', false],
	['dark', 'active', false],
	['dark', 'active', true],
] as const) {
	const name = heldReading
		? 'vehicle bodies painted once, from a reading that arrives after the first idle frame, are counted'
		: `vehicle bodies render without status badges at zoom 12 (${scheme}, forced colours ${forcedColors})`;
	test(name, async ({ page, browserName }, { project }) => {
		test.skip(project.name !== 'desktop', 'one canvas renderer check per scheme');
		test.skip(
			forcedColors === 'active' && browserName !== 'chromium',
			'forced colours emulation is available in Chromium',
		);
		const published = '2026-06-15T12:00:00Z';
		const [lon, lat] = [-73.65, 45.53];
		await page.clock.setFixedTime(Date.parse(published) + 30_000);
		await page.emulateMedia({
			colorScheme: scheme,
			forcedColors: forcedColors === 'active' ? forcedColors : undefined,
		});
		await page.addInitScript((theme) => {
			localStorage.setItem('theme', theme);
			const state = window as DrawProbe;
			// The overlay clears only a canvas with content, so its first paint comes without a clear.
			state.vehicleDraws = [];
			state.vehicleClears = 0;
			const clear = CanvasRenderingContext2D.prototype.clearRect;
			CanvasRenderingContext2D.prototype.clearRect = function (...args) {
				if (this.canvas.dataset.slot === 'vehicle-overlay') {
					state.vehicleDraws = [];
					state.vehicleClears = (state.vehicleClears ?? 0) + 1;
				}
				return Reflect.apply(clear, this, args);
			};
			const draw = CanvasRenderingContext2D.prototype.drawImage;
			CanvasRenderingContext2D.prototype.drawImage = function (
				...args: [CanvasImageSource, number, number, ...number[]]
			) {
				const [source, x, y, size] = args;
				if (this.canvas.dataset.slot === 'vehicle-overlay' && source instanceof HTMLCanvasElement)
					// A draw without a size records NaN, which no expected position or size matches.
					state.vehicleDraws?.push(
						size === undefined
							? { x: Number.NaN, y: Number.NaN, size: Number.NaN }
							: { x: x + size / 2, y: y + size / 2, size },
					);
				return Reflect.apply(draw, this, args);
			};
		}, scheme);
		const at = Date.parse(published);
		const vehicle = (id: string, offset: number, delay: number) =>
			captureVehicle(at, {
				id,
				vehicle_id: id,
				trip_id: id,
				longitude: lon + offset,
				latitude: lat,
				delay,
				occupancy: null,
				observed_at: '2026-06-15T11:59:30Z',
			});
		let releaseReading!: () => void;
		const readingGate = new Promise<void>((resolve) => (releaseReading = resolve));
		if (!heldReading) releaseReading();
		await page.route(captureUrl, async (route) => {
			await readingGate;
			await route.fulfill({
				json: captureFixture(at, {
					vehicle_positions: [
						vehicle('on-time-vehicle', -0.01, 180),
						vehicle('late-vehicle', 0.01, 540),
					],
				}),
			});
		});
		await page.goto(`/map?provider=stm&mapview=${lon},${lat},12,0,0`);
		if (heldReading) {
			// A reading that reaches a map already settled at the link's camera is painted once.
			try {
				await expect(page.locator('[data-map-idle-time]')).toBeAttached({
					timeout: MAP_LOAD_TIMEOUT,
				});
			} finally {
				releaseReading();
			}
		}
		await waitForMapReady(page);
		const draws = () => page.evaluate(() => (window as DrawProbe).vehicleDraws ?? []);
		await expect.poll(async () => (await draws()).length).toBe(2);
		const drawn = await draws();
		const first = defined(drawn[0], 'the first vehicle draw');
		const second = defined(drawn[1], 'the second vehicle draw');
		expect(first.size).toBeCloseTo(second.size, 3);
		expect(Math.abs(first.x - second.x)).toBeGreaterThan(first.size);
		// A clear would mean a second paint, and this case would no longer cover the single one.
		if (heldReading) expect(await page.evaluate(() => (window as DrawProbe).vehicleClears)).toBe(0);
	});
}
