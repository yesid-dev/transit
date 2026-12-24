import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { test } from './layout-test';
import { waitForMapReady } from './map-frame-controls';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

type Probe = {
	project(coord: [number, number]): { x: number; y: number };
	zoom: number;
	moving: boolean;
	loaded: boolean;
};

const liveStop = JSON.parse(readFileSync(new URL('./stops-index.json', import.meta.url), 'utf8'))
	.stops[0] as { id: string; name: string; lat: number; lon: number };

const recordStop = { id: 'MR1', name: 'Mont-Royal', lat: 45.51, lon: -73.583 };

async function readFocusedStopGeometry(page: Page, coord: [number, number]) {
	return page.evaluate((target) => {
		const probe = (window as typeof window & { __transitMap?: Probe }).__transitMap;
		const mapRect = document.querySelector('[data-map-runtime]')?.getBoundingClientRect();
		const sheet = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
		const sheetRect = sheet?.getBoundingClientRect();
		const handle = sheet?.querySelector<HTMLElement>('[data-sheet-handle]') ?? null;
		const topChrome =
			document.querySelector('[data-slot="map-live-chip"]')?.getBoundingClientRect() ??
			document.querySelector('[data-slot="app-frame-chrome"]')?.getBoundingClientRect();
		if (!probe || !mapRect || !sheet || !sheetRect || !handle) return null;
		const projected = probe.project(target);
		const handleStyle = getComputedStyle(handle);
		const sheetStyle = getComputedStyle(sheet);
		return {
			loaded: probe.loaded,
			moving: probe.moving,
			zoom: probe.zoom,
			pointY: projected.y + mapRect.y,
			pointX: projected.x + mapRect.x,
			topChromeBottom: topChrome?.bottom ?? 0,
			sheetTop: sheetRect.top,
			sheetMode: sheet.getAttribute('data-map-sheet-mode'),
			sheetOutlineStyle: sheetStyle.outlineStyle,
			handleFocused: document.activeElement === handle,
			handleFocusVisible: handle.matches(':focus-visible'),
			handleOutlineStyle: handleStyle.outlineStyle,
			handleBoxShadow: handleStyle.boxShadow,
		};
	}, coord);
}

async function requireFocusedStopGeometry(page: Page, coord: [number, number], label: string) {
	const geometry = await readFocusedStopGeometry(page, coord);
	expect(
		geometry,
		`${label}: map camera probe, runtime box, mobile sheet, and handle`,
	).not.toBeNull();
	if (!geometry) throw new Error(`${label}: missing focused stop geometry`);
	return geometry;
}

const views = [
	{
		name: 'Live',
		url: `/map?provider=stm&frameMode=live&focus=stop:${liveStop.id}`,
		stop: liveStop,
		setup: async (page: Page) => {
			await page.clock.setFixedTime(Date.parse('2026-06-15T12:00:30Z'));
		},
	},
	{
		name: 'Record',
		url: `/map?${recordMapPeriod}&mapLayer=stops&focus=stop:${recordStop.id}`,
		stop: recordStop,
		setup: async (page: Page) => {
			await recordMapFixture(page);
		},
	},
] as const;

for (const view of views) {
	test(`phone ${view.name} focused stop sits above the sheet without a focus outline on the handle @layout`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
		await view.setup(page);

		await page.goto(view.url, { waitUntil: 'networkidle' });
		await waitForMapReady(page);

		const sheet = page.locator('[data-slot="map-mobile-sheet"]');
		await expect(sheet).toBeVisible();
		await expect(sheet).toHaveAttribute('data-state', 'open');
		await expect(sheet).toHaveAttribute('data-map-sheet-mode', 'detail');
		await expect(sheet).toContainText(view.stop.name);
		await expect(page).not.toHaveURL(/[?&]focus=/);

		const coord: [number, number] = [view.stop.lon, view.stop.lat];
		await expect
			.poll(async () => {
				const geometry = await readFocusedStopGeometry(page, coord);
				return Boolean(
					geometry &&
					geometry.loaded &&
					!geometry.moving &&
					geometry.pointY < geometry.sheetTop &&
					geometry.pointY > geometry.topChromeBottom,
				);
			})
			.toBe(true);

		const settled = await requireFocusedStopGeometry(page, coord, `${view.name} settled stop`);
		expect(settled.pointY).toBeLessThan(settled.sheetTop);
		expect(settled.pointY).toBeGreaterThan(settled.topChromeBottom);
		expect(settled.sheetOutlineStyle).toBe('none');
		expect(settled.handleFocused).toBe(false);
		expect(settled.handleFocusVisible).toBe(false);
		expect(settled.handleOutlineStyle).toBe('none');
		expect(settled.handleBoxShadow).toBe('none');

		// A keyboard user who presses Tab still reaches the handle and sees its focus ring.
		await page.keyboard.press('Tab');
		const afterTab = await requireFocusedStopGeometry(page, coord, `${view.name} after Tab`);
		expect(afterTab.handleFocused).toBe(true);
		expect(afterTab.handleFocusVisible).toBe(true);
		expect(afterTab.handleBoxShadow).not.toBe('none');
	});
}

test.describe('with motion allowed', () => {
	test.use({ contextOptions: { reducedMotion: 'no-preference' } });

	for (const view of views) {
		for (const delayStops of [false, true] as const) {
			const suffix = delayStops ? ' when stops index arrives last' : '';
			test(`phone ${view.name} focused stop is already at zoom 16 on first paint${suffix} @layout`, async ({
				page,
			}) => {
				await page.setViewportSize({ width: 390, height: 844 });
				await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
				await view.setup(page);
				if (delayStops) {
					await page.route('**/api/stops/slim*', async (route) => {
						await new Promise((resolve) => setTimeout(resolve, 450));
						await route.fallback();
					});
				}

				await page.addInitScript(() => {
					const win = window as typeof window & {
						__transitMap?: Probe;
						__stopFocusZooms?: number[];
					};
					const samples: number[] = [];
					win.__stopFocusZooms = samples;
					let recording = false;
					const record = () => {
						const probe = win.__transitMap;
						if (probe && Number.isFinite(probe.zoom)) samples.push(probe.zoom);
					};
					const loop = () => {
						if (
							!recording &&
							document
								.querySelector('[data-testid="map-progressive"]')
								?.getAttribute('data-map-progressive-state') === 'ready' &&
							win.__transitMap
						) {
							recording = true;
						}
						if (recording) record();
						requestAnimationFrame(loop);
					};
					const observer = new MutationObserver(() => {
						if (
							!recording &&
							document
								.querySelector('[data-testid="map-progressive"]')
								?.getAttribute('data-map-progressive-state') === 'ready' &&
							win.__transitMap
						) {
							recording = true;
							record();
						}
					});
					if (document.documentElement) {
						observer.observe(document.documentElement, {
							subtree: true,
							attributes: true,
							attributeFilter: ['data-map-progressive-state'],
						});
					}
					requestAnimationFrame(loop);
				});

				await page.goto(view.url, { waitUntil: 'networkidle' });
				await waitForMapReady(page);

				const sheet = page.locator('[data-slot="map-mobile-sheet"]');
				await expect(sheet).toBeVisible();
				await expect(sheet).toHaveAttribute('data-state', 'open');
				await expect(sheet).toHaveAttribute('data-map-sheet-mode', 'detail');

				const coord: [number, number] = [view.stop.lon, view.stop.lat];
				await expect
					.poll(async () => {
						const geometry = await readFocusedStopGeometry(page, coord);
						return Boolean(
							geometry &&
							geometry.loaded &&
							!geometry.moving &&
							geometry.zoom >= 15.9 &&
							geometry.pointY < geometry.sheetTop &&
							geometry.pointY > geometry.topChromeBottom,
						);
					})
					.toBe(true);

				const samples = await page.evaluate(
					() => (window as typeof window & { __stopFocusZooms?: number[] }).__stopFocusZooms ?? [],
				);
				expect(samples.length, `${view.name}: zoom samples from first paint`).toBeGreaterThan(0);
				const firstPaintZoom = samples[0];
				expect(firstPaintZoom, `${view.name}: first-paint zoom sample`).toBeDefined();
				if (firstPaintZoom === undefined) throw new Error(`${view.name}: missing first-paint zoom`);
				expect(
					firstPaintZoom,
					`${view.name}${suffix}: first frame after ready must already be at stop focus zoom`,
				).toBeGreaterThanOrEqual(15.9);
				const lowestZoom = Math.min(...samples);
				expect(lowestZoom).toBeGreaterThanOrEqual(firstPaintZoom - 0.01);

				const settled = await requireFocusedStopGeometry(
					page,
					coord,
					`${view.name} settled stop with motion${suffix}`,
				);
				expect(settled.zoom).toBeGreaterThanOrEqual(15.9);
				expect(settled.pointY).toBeLessThan(settled.sheetTop);
				expect(settled.pointY).toBeGreaterThan(settled.topChromeBottom);
				expect(settled.handleFocusVisible).toBe(false);
				expect(settled.handleBoxShadow).toBe('none');
			});
		}
	}
});
