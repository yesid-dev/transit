import { expect, test } from '@playwright/test';
import { waitForMapReady } from './map-frame-controls';

const PROTO_KEYS = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'] as const;

test('addresses naming Object.prototype properties never return 500', async ({ request }) => {
	// Warm the Worker isolate's timetable cache before testing route_directions lookups.
	const warm = await request.get('/lines?provider=stm');
	expect(warm.status()).toBe(200);

	for (const key of PROTO_KEYS) {
		// The line fixture answers any non-"unknown-entity" id as an archived line (200);
		// before the Object.hasOwn guard, scheduleSlice threw in the root layout (bare 500).
		const lineRes = await request.get(`/lines/${key}?provider=stm`);
		expect([200, 404], `/lines/${key}`).toContain(lineRes.status());
		const lineHtml = await lineRes.text();
		expect(lineHtml, `/lines/${key}`).not.toContain('Internal Error');
		if (lineRes.status() === 200) {
			expect(lineHtml, `/lines/${key}`).not.toContain('data-slot="error-page"');
		}

		const departureRes = await request.get(`/departure/${key}-0-0815?provider=stm`);
		expect(departureRes.status(), `/departure/${key}-0-0815`).toBe(404);

		const scheduleChangesRes = await request.get(`/schedule-changes?provider=stm&line=${key}`);
		expect(scheduleChangesRes.status(), `/schedule-changes?line=${key}`).toBe(200);

		const stopsRes = await request.get(`/stops?provider=stm&route=${key}`);
		expect(stopsRes.status(), `/stops?route=${key}`).toBe(200);
	}

	for (const [param, key] of [
		['time_band', 'constructor'],
		['time', 'toString'],
		['hour', '__proto__'],
		['route', 'constructor'],
	] as const) {
		const mapRes = await request.get(`/map?provider=stm&${param}=${key}`);
		expect(mapRes.status(), `/map?${param}=${key}`).toBe(200);
	}

	const recordMapRes = await request.get('/map?provider=stm&frameMode=record&route=constructor');
	expect(recordMapRes.status()).toBe(200);
});

test('schedule-changes and map hydrate cleanly with prototype-named query values', async ({
	page,
}) => {
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
	const pageErrors: Error[] = [];
	page.on('pageerror', (err) => pageErrors.push(err));

	for (const path of [
		'/schedule-changes?provider=stm&line=constructor',
		'/stops?provider=stm&route=constructor',
	]) {
		const response = await page.goto(path);
		expect(response?.status(), path).toBe(200);
		await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
		await expect(page.locator('[data-slot="error-page"]'), path).toHaveCount(0);
	}

	// Wait for the map to boot and load /api/schedule-edition so MapHero's client-side
	// route_directions lookups run for both Live and Record views.
	for (const path of [
		'/map?provider=stm&time_band=constructor&route=constructor',
		'/map?provider=stm&frameMode=record&route=constructor',
	]) {
		const scheduleResponse = page.waitForResponse(
			(response) => response.url().includes('/api/schedule-edition') && response.status() === 200,
		);
		const response = await page.goto(path);
		expect(response?.status(), path).toBe(200);
		await waitForMapReady(page);
		await scheduleResponse;
		await expect(page.locator('[data-slot="error-page"]'), path).toHaveCount(0);
	}

	expect(pageErrors).toEqual([]);
});
