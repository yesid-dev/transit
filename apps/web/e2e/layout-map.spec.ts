import { test } from './layout-test';
import { readFileSync } from 'node:fs';
import { expect, type Page } from '@playwright/test';
import { forwardRoute } from './layout-helpers';
import { captureUrl, layoutCapture } from './capture-fixture';
import { openMapLegend } from './map-frame-controls';
import { defined } from '../src/tests/defined';
const read = (name: string) =>
	JSON.parse(readFileSync(new URL(`./${name}.json`, import.meta.url), 'utf8'));
const epoch = Date.parse(read('departures').generated_utc);
type Probe = {
	project(c: [number, number]): { x: number; y: number };
	moving: boolean;
	loaded: boolean;
};
type Draw = { x: number; y: number; time: number; cameraMoving: boolean };
async function framing(page: Page, bounds: number[]) {
	return page.evaluate((bounds) => {
		const probe = (window as typeof window & { __transitMap: Probe }).__transitMap;
		// MapLibre projects into its runtime container, which extends behind the frame header.
		const map = document.querySelector('[data-map-runtime]')!.getBoundingClientRect();
		const blockers = [
			...document.querySelectorAll(
				'header,.map-head,.map-camera-actions,[data-slot="map-mobile-primary-trigger"],[data-frame-controls="desktop"],[data-slot="surface-rail-mobile"],[data-slot="map-legend-fab"],[data-slot="map-camera-compass"],[data-slot="map-details"],.maplibregl-ctrl',
			),
		]
			.filter((el) => el.checkVisibility())
			.map((el) => el.getBoundingClientRect())
			.filter((r) => r.width > 1 && r.height > 1);
		const [w, s, e, n] = bounds;
		const points = [
			[w, s],
			[w, n],
			[e, s],
			[e, n],
		]
			.map((c) => probe.project(c as [number, number]))
			.map((p) => ({ x: p.x + map.x, y: p.y + map.y }));
		const island = {
			left: Math.min(...points.map((p) => p.x)),
			right: Math.max(...points.map((p) => p.x)),
			top: Math.min(...points.map((p) => p.y)),
			bottom: Math.max(...points.map((p) => p.y)),
		};
		return {
			outside: points.some(
				(p) =>
					p.x < map.left - 1 || p.x > map.right + 1 || p.y < map.top - 1 || p.y > map.bottom + 1,
			),
			covered: blockers
				.filter(
					(r) =>
						Math.min(r.right, island.right) - Math.max(r.left, island.left) > 1 &&
						Math.min(r.bottom, island.bottom) - Math.max(r.top, island.top) > 1,
				)
				.map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height })),
			island,
		};
	}, bounds);
}
for (const provider of read('providers').providers)
	test(`${provider.id} island framing after load and settle @layout`, async ({ page }, info) => {
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
		await page.clock.setFixedTime(epoch + 30_000);
		await page.goto(`/map?provider=${provider.id}`, { waitUntil: 'networkidle' });
		await expect
			.poll(() =>
				page.evaluate(() =>
					Boolean((window as typeof window & { __transitMap?: Probe }).__transitMap?.loaded),
				),
			)
			.toBe(true);
		const loaded = await framing(page, provider.fit_bounds);
		await expect
			.poll(() =>
				page.evaluate(
					() => (window as typeof window & { __transitMap: Probe }).__transitMap.moving,
				),
			)
			.toBe(false);
		const settled = await framing(page, provider.fit_bounds);
		await info.attach('map-framing', {
			body: JSON.stringify({ loaded, settled }),
			contentType: 'application/json',
		});
		expect(loaded.outside || loaded.covered.length > 0).toBe(false);
		expect(settled.outside || settled.covered.length > 0).toBe(false);
	});
test('estimated vehicle draws move before the next feed poll @layout', async ({ page }, info) => {
	await page.emulateMedia({ reducedMotion: 'no-preference' });
	await page.clock.setSystemTime(epoch + 1000);
	await page.addInitScript(() => {
		localStorage.setItem('transit:motion-mode', 'smooth');
		const draws: Draw[] = [];
		Object.assign(window, { layoutDraws: draws });
		let first = true;
		const clear = CanvasRenderingContext2D.prototype.clearRect;
		CanvasRenderingContext2D.prototype.clearRect = function (...args) {
			first = true;
			return Reflect.apply(clear, this, args);
		};
		const draw = CanvasRenderingContext2D.prototype.drawImage;
		CanvasRenderingContext2D.prototype.drawImage = function (
			...args: [CanvasImageSource, number, number, ...number[]]
		) {
			if (this.canvas.dataset.slot === 'vehicle-overlay' && first) {
				first = false;
				draws.push({
					x: Number(args[1]),
					y: Number(args[2]),
					time: performance.now(),
					cameraMoving:
						(window as typeof window & { __transitMap?: Probe }).__transitMap?.moving ?? true,
				});
				if (draws.length > 2000) draws.shift();
			}
			return Reflect.apply(draw, this, args);
		};
	});
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	let vehiclePolls = 0;
	await page.route('**/v1/**', (route) =>
		forwardRoute(page, async () => {
			const url = new URL(route.request().url());
			url.pathname = `/__layout/fresh${url.pathname}`;
			await route.fulfill({ response: await route.fetch({ url: url.href }) });
		}),
	);
	await page.route(captureUrl, (route) => {
		vehiclePolls++;
		// S1 lies behind the eastbound vehicle. This case measures motion without a known next stop.
		return route.fulfill({ json: layoutCapture('stm', { stop_id: null }) });
	});
	await page.route('**/api/schedule-map?city=stm&*', async (route) => {
		const url = new URL(route.request().url());
		if (!JSON.parse(url.searchParams.get('lines') ?? '[]').includes('24')) {
			return route.fallback();
		}
		const [response, editionResponse] = await Promise.all([
			route.fetch(),
			route.fetch({ url: new URL('/api/schedule-edition?city=stm', url).href }),
		]);
		const payload = await response.json();
		const { schedule } = await editionResponse.json();
		const eastbound = schedule.route_directions['24'].find(({ dir }: { dir: number }) => dir === 1);
		expect(eastbound, 'line 24 has an eastbound schedule direction').toBeDefined();
		expect(payload.schedule.date).toBe(schedule.date);
		payload.schedule.route_shapes['24'] = [
			{
				dir: eastbound.dir,
				headsign: eastbound.headsign,
				shape: {
					type: 'LineString',
					coordinates: [
						[-73.61, 45.51],
						[-73.55, 45.51],
					],
				},
			},
		];
		return route.fulfill({ json: payload });
	});
	await page.goto('/map', { waitUntil: 'networkidle' });
	await expect
		.poll(() =>
			page.evaluate(() =>
				Boolean((window as typeof window & { __transitMap?: Probe }).__transitMap?.loaded),
			),
		)
		.toBe(true);
	await expect
		.poll(() =>
			page.evaluate(() => (window as typeof window & { __transitMap: Probe }).__transitMap.moving),
		)
		.toBe(false);
	await page.evaluate(() => {
		(window as typeof window & { layoutDraws: unknown[] }).layoutDraws.length = 0;
	});
	const pollsBeforeSample = vehiclePolls;
	expect(pollsBeforeSample, 'one fresh vehicle response loaded').toBe(1);
	let samples: Draw[] = [];
	await expect
		.poll(
			async () => {
				samples = await page.evaluate(
					() => (window as typeof window & { layoutDraws: Draw[] }).layoutDraws,
				);
				return (
					samples.length > 1 &&
					Math.max(...samples.map((s) => s.x)) - Math.min(...samples.map((s) => s.x)) > 0.01
				);
			},
			{ message: 'vehicle moves between settled camera frames', timeout: 5000 },
		)
		.toBe(true);
	expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(
		false,
	);
	expect(
		await page.evaluate(() => Date.now()),
		'sample remains within the fresh feed TTL',
	).toBeLessThan(epoch + 60_000);
	expect(
		await page.evaluate(
			() => (window as typeof window & { __transitMap: Probe }).__transitMap.moving,
		),
	).toBe(false);
	await info.attach('drawn-positions', {
		body: JSON.stringify(samples),
		contentType: 'application/json',
	});
	expect(vehiclePolls, 'both frames belong to the same feed poll').toBe(pollsBeforeSample);
	expect(samples.length).toBeGreaterThan(1);
	expect(
		samples.every((sample) => !sample.cameraMoving),
		'camera stayed settled during sampling',
	).toBe(true);
	expect(defined(samples.at(-1)).time).toBeGreaterThan(defined(samples[0]).time);
	expect(
		Math.max(...samples.map((s) => s.x)) - Math.min(...samples.map((s) => s.x)),
	).toBeGreaterThan(0.01);
});

// iPhone home-indicator inset. Chromium and WebKit report env(safe-area-inset-bottom) as 0
// here, so the check reserves the worst case explicitly.
const HOME_INDICATOR_PX = 34;
test('mobile detail sheet keeps its header controls above the home indicator at peek @layout', async ({
	page,
}, info) => {
	test.skip(page.viewportSize()!.width >= 1024, 'desktop shows the detail panel, not the sheet');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await page.clock.setFixedTime(epoch + 30_000);
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	await page.route('**/v1/**', (route) =>
		forwardRoute(page, async () => {
			const url = new URL(route.request().url());
			url.pathname = `/__layout/fresh${url.pathname}`;
			await route.fulfill({ response: await route.fetch({ url: url.href }) });
		}),
	);
	await page.goto('/map?vehicle=layout-bus', { waitUntil: 'networkidle' });
	const canvas = page.locator('[data-slot="vehicle-overlay"]');
	await expect
		.poll(() =>
			canvas.evaluate(
				(el) =>
					Reflect.get(el, Symbol.for('transit.map.vehicleOverlayReceipt'))?.paintedBodyCount ?? 0,
			),
		)
		.toBeGreaterThan(0);
	const point = await page.evaluate(() =>
		(window as typeof window & { __transitMap: Probe }).__transitMap.project([-73.59, 45.51]),
	);
	await page.locator('.maplibregl-canvas').click({ position: point });
	const sheet = page.locator('[data-slot="map-mobile-sheet"]');
	await expect(sheet).toBeVisible();
	// The handle can take a key before the opening sheet settles; retry until peek is reached.
	await expect(async () => {
		await sheet.locator('[data-sheet-handle]').press('Home');
		await expect(sheet).toHaveAttribute('data-detent', 'peek', { timeout: 1000 });
	}).toPass();

	const clearance = async () => {
		const limit = await page.evaluate((inset) => innerHeight - inset, HOME_INDICATOR_PX);
		const controls = await Promise.all([
			sheet.locator('[data-sheet-handle]').boundingBox(),
			sheet.getByRole('button', { name: 'Close', exact: true }).boundingBox(),
		]);
		return {
			limit,
			controls: controls.flatMap((box, index) =>
				box ? [{ name: index === 0 ? 'Height' : 'Close', bottom: box.y + box.height }] : [],
			),
		};
	};

	const single = await clearance();
	// Force a two-line identity, the tallest header the sheet budgets for at peek.
	await page
		.locator('[data-slot="map-mobile-sheet"] [data-slot="sheet-title"]')
		.evaluate((title) => {
			title.textContent = 'Route 747 YUL Aéroport–Centre-ville';
		});
	const wrapped = await clearance();
	await info.attach('sheet-peek-clearance', {
		body: JSON.stringify({ single, wrapped }),
		contentType: 'application/json',
	});
	for (const sample of [single, wrapped]) {
		expect(sample.controls.length, 'handle and close are measured').toBeGreaterThanOrEqual(2);
		for (const control of sample.controls)
			expect(control.bottom, `${control.name} clears the home indicator`).toBeLessThanOrEqual(
				sample.limit,
			);
	}
});

for (const provider of read('providers').providers) {
	for (const locale of ['en', 'fr']) {
		test(
			provider.id + ' ' + locale + ' map title and stamp suit the viewport @layout',
			async ({ page }) => {
				await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
				await page.clock.setFixedTime(epoch + 900_000);
				await page.goto((locale === 'fr' ? '/fr' : '') + '/map?provider=' + provider.id);
				await expect(page.getByTestId('map-progressive')).toHaveAttribute(
					'data-map-progressive-state',
					'ready',
				);
				const frame = page.locator('[data-slot="map-frame"]');
				const title = frame.locator('[data-slot="map-title"]');
				const stamp = frame.locator('[data-slot="freshness-stamp"]');
				const phone = page.viewportSize()!.width < 1024;
				if (phone) await expect(title).toHaveCount(0);
				else await expect(title).toBeVisible();
				await expect(page.locator('h1')).toHaveCount(1);
				// The page heading is read before the map; the panel shows the same words with the brand dot.
				const heading = page.getByRole('heading', { level: 1 });
				if (!phone) {
					const expectedName = locale === 'fr' ? 'Carte en direct' : 'Live map';
					await expect(heading).toHaveText(expectedName);
					await expect(page.getByRole('heading', { name: expectedName, exact: true })).toHaveCount(
						1,
					);
					await expect(title).toHaveText(`${expectedName}.`);
					const dot = title.locator('[data-slot="map-title-dot"]');
					await expect(dot).toBeVisible();
					await expect(dot).toHaveAttribute('aria-hidden', 'true');
					await expect(dot).toHaveText('.');
					const colors = await dot.evaluate((el) => {
						const probe = document.createElement('span');
						probe.style.color = 'var(--primary)';
						document.body.append(probe);
						const primary = getComputedStyle(probe).color;
						probe.remove();
						return { actual: getComputedStyle(el).color, primary };
					});
					expect(colors.actual).toBe(colors.primary);
				}
				expect(
					await heading.evaluate(
						(h1, map) => !!(h1.compareDocumentPosition(map!) & Node.DOCUMENT_POSITION_FOLLOWING),
						await frame.elementHandle(),
					),
				).toBe(true);
				await expect(page.getByText(/NETWORK · LIVE|RÉSEAU · EN DIRECT/)).toHaveCount(0);
				await expect(stamp).toBeVisible();
				const panel = frame.locator(
					phone ? '[data-slot="map-live-chip"]' : '[data-slot="map-details"]',
				);
				await expect(panel.locator('[data-slot="map-title"]')).toHaveCount(phone ? 0 : 1);
				await expect(panel.locator('[data-slot="freshness-stamp"]')).toHaveCount(1);
				const time = (await stamp.boundingBox())!;
				const card = (await panel.boundingBox())!;
				if (!phone) {
					const head = (await title.boundingBox())!;
					expect(head.y + head.height).toBeLessThanOrEqual(time.y);
				}
				expect(time.x).toBeGreaterThanOrEqual(card.x);
				expect(time.x + time.width).toBeLessThanOrEqual(card.x + card.width + 1);
				if (phone) await openMapLegend(page);
				const legend = page.locator(
					phone ? '[data-map-legend="phone"]' : '[data-map-legend="desktop"]',
				);
				await expect(legend.getByRole('list').first().getByRole('listitem')).toHaveCount(4);
			},
		);
	}
}

for (const locale of ['en', 'fr'] as const) {
	test(`${locale} Record map renders the primary brand dot without altering the h1 name @layout`, async ({
		page,
	}) => {
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
		await page.clock.setFixedTime(epoch + 900_000);
		await page.goto(
			`${locale === 'fr' ? '/fr' : ''}/map?provider=stm&frameMode=record&mapLayer=stops`,
		);
		await expect(page.getByTestId('map-progressive')).toHaveAttribute(
			'data-map-progressive-state',
			'ready',
		);
		const expectedName = locale === 'fr' ? 'Carte du bilan' : 'Record map';
		await expect(page.getByRole('heading', { name: expectedName, exact: true })).toHaveCount(1);
		const phone = page.viewportSize()!.width < 1024;
		const title = page.locator('[data-slot="map-frame"] [data-slot="map-title"]');
		if (phone) {
			await expect(title).toHaveCount(0);
		} else {
			await expect(title).toBeVisible();
			await expect(title).toHaveText(`${expectedName}.`);
			const dot = title.locator('[data-slot="map-title-dot"]');
			await expect(dot).toBeVisible();
			await expect(dot).toHaveAttribute('aria-hidden', 'true');
			await expect(dot).toHaveText('.');
			const colors = await dot.evaluate((el) => {
				const probe = document.createElement('span');
				probe.style.color = 'var(--primary)';
				document.body.append(probe);
				const primary = getComputedStyle(probe).color;
				probe.remove();
				return { actual: getComputedStyle(el).color, primary };
			});
			expect(colors.actual).toBe(colors.primary);
		}
	});
}
