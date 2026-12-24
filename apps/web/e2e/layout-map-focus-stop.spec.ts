import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { test } from './layout-test';
import { waitForMapReady } from './map-frame-controls';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';

type Probe = {
	project(coord: [number, number]): { x: number; y: number };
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

for (const view of [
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
] as const) {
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

		const settled = (await readFocusedStopGeometry(page, coord))!;
		expect(settled.pointY).toBeLessThan(settled.sheetTop);
		expect(settled.pointY).toBeGreaterThan(settled.topChromeBottom);
		expect(settled.sheetOutlineStyle).toBe('none');
		expect(settled.handleFocused).toBe(false);
		expect(settled.handleFocusVisible).toBe(false);
		expect(settled.handleOutlineStyle).toBe('none');
		expect(settled.handleBoxShadow).toBe('none');

		// A keyboard user who presses Tab still reaches the handle and sees its focus ring.
		await page.keyboard.press('Tab');
		const afterTab = (await readFocusedStopGeometry(page, coord))!;
		expect(afterTab.handleFocused).toBe(true);
		expect(afterTab.handleFocusVisible).toBe(true);
		expect(afterTab.handleBoxShadow).not.toBe('none');
	});
}
