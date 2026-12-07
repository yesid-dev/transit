import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { openMapControls, openMapInView } from './map-frame-controls';
import { recordMapPeriod } from './map-record-fixture';

const richStops = [
	{ id: 'S1', code: '51000', name: 'Fixture stop', lat: 45.5, lon: -73.6, routes: ['24', '80'] },
	{ id: 'MR1', code: '51001', name: 'Mont-Royal', lat: 45.51, lon: -73.583, routes: ['24', '80'] },
	{ id: 'MR2', code: '51002', name: 'Laurier', lat: 45.522, lon: -73.588, routes: ['24', '80'] },
	{ id: 'MR3', code: '51003', name: 'Rosemont', lat: 45.531, lon: -73.599, routes: ['24', '80'] },
	{ id: 'MR4', code: '51004', name: 'Beaubien', lat: 45.54, lon: -73.608, routes: ['24', '80'] },
	{ id: 'MR5', code: '51005', name: 'Jean-Talon', lat: 45.547, lon: -73.621, routes: ['24', '80'] },
];

const corridorPairs = richStops.slice(1, 5).map((first, index) => ({
	first,
	second: richStops[index + 2]!,
}));

async function richRecordFixture(page: Page) {
	await page.clock.setFixedTime(new Date('2026-11-23T16:00:00Z'));
	await page.route('**/api/stops/slim?provider=stm', (route) =>
		route.fulfill({ json: { generated_utc: '2026-11-21T00:00:00Z', stops: richStops } }),
	);
	await page.route('**/api/corridor-map?city=stm', (route) =>
		route.fulfill({
			json: {
				schedule: {
					date: '2026-11-21',
					paths: corridorPairs.map(({ first, second }) => [
						'24',
						0,
						first.id,
						second.id,
						[
							[first.lon, first.lat],
							[(first.lon + second.lon) / 2, first.lat + 0.002],
							[second.lon, second.lat],
						],
					]),
				},
			},
		}),
	);
	await page.route('**/api/schedule-edition?city=stm', (route) =>
		route.fulfill({
			json: {
				schedule: {
					date: '2026-11-21',
					routes: [
						{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
						{ id: '80', short: '80', long: 'Du Parc', type: 3 },
					],
					route_directions: {
						24: [
							{
								dir: 0,
								headsign: 'Jean-Talon',
								stops: richStops.map(({ id }, seq) => ({ id, seq })),
							},
						],
						80: [
							{
								dir: 0,
								headsign: 'Jean-Talon',
								stops: richStops.map(({ id }, seq) => ({ id, seq })),
							},
						],
					},
					stops: richStops,
				},
			},
		}),
	);
	await page.route('**/api/geocode?**', (route) =>
		route.fulfill({
			json: {
				results: [
					{
						label: 'Jean-Talon Station, Montréal',
						short: 'Jean-Talon Station',
						lat: 45.5468,
						lon: -73.6208,
						source: 'geo_ca',
						precision: 'address',
					},
				],
			},
		}),
	);
	await page.route('**/api/map-record?**', (route) => {
		const params = new URL(route.request().url()).searchParams;
		const layer = params.get('layer');
		const evidence = { days_not_measured: [] };
		if (!layer) {
			return route.fulfill({
				json: {
					measure: 'late',
					stop: ['S1', 'MR1', 'MR2', 'MR3', 'MR4', 'MR5'],
					state: [3, 3, 3, 3, 3, 3],
					value: [180, 80, 160, 240, 420, 620],
					sample: [40, 45, 50, 52, 58, 64],
					evidence,
				},
			});
		}
		if (layer === 'waits') {
			return route.fulfill({
				json: {
					measure: 'excess_wait_time',
					minimum_sample: 20,
					stop: ['MR1', 'MR2', 'MR3', 'MR4', 'MR5'],
					line: ['24', '24', '24', '24', '24'],
					direction: [0, 0, 0, 0, 0],
					state: ['measured', 'measured', 'measured', 'measured', 'measured'],
					low_coverage: [false, false, false, false, false],
					value: [18, 45, 95, 160, 240],
					sample: [32, 34, 38, 41, 46],
					evidence,
				},
			});
		}
		if (layer === 'clear-run' || layer === 'speed') {
			const values = layer === 'speed' ? [32, 22, 14, 9] : [15, 48, 118, 235];
			return route.fulfill({
				json: {
					measure: layer === 'speed' ? 'stretch_clear_run_speed' : 'stretch_time_lost',
					minimum_sample: 20,
					from_stop: corridorPairs.map(({ first }) => first.id),
					to_stop: corridorPairs.map(({ second }) => second.id),
					pieces: [1, 1, 1, 1],
					piece: [1, 1, 1, 1],
					length_m: [1100, 1100, 1100, 1100],
					from_lat: corridorPairs.map(({ first }) => first.lat),
					from_lon: corridorPairs.map(({ first }) => first.lon),
					to_lat: corridorPairs.map(({ second }) => second.lat),
					to_lon: corridorPairs.map(({ second }) => second.lon),
					passes: [42, 44, 46, 51],
					clear_run_seconds: [120, 140, 170, 210],
					median_seconds: [135, 188, 288, 445],
					time_lost_seconds: [15, 48, 118, 235],
					total_time_lost_seconds: [15, 48, 118, 235],
					clear_run_speed_kmh: [32, 22, 14, 9],
					value: values,
					state: ['measured', 'measured', 'measured', 'measured'],
					evidence,
				},
			});
		}
		return route.fulfill({
			json: {
				measure: 'mean_time_lost',
				lines: [
					['24', '80'],
					['24', '80'],
					['24', '80'],
					['24', '80'],
				],
				from_stop: corridorPairs.map(({ first }) => first.id),
				to_stop: corridorPairs.map(({ second }) => second.id),
				state: [3, 3, 3, 3],
				value: [15, 48, 118, 235],
				sample: [42, 44, 46, 51],
				evidence,
			},
		});
	});
}

test('Record map opens detail at top across all 5 layers and preserves active filters in links', async ({
	page,
}, info) => {
	test.skip(info.project.name !== 'desktop');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await richRecordFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });

	const layers = [
		{ layer: 'stops', expectLink: /\/stop\/MR5\?/, expectMetric: '62.0%', multiLine: false },
		{ layer: 'corridors', expectLink: /\/stop\/MR4\?/, expectMetric: '3.9 min', multiLine: true },
		{ layer: 'clear-run', expectLink: /\/stop\/MR4\?/, expectMetric: '3.9 min', multiLine: false },
		{ layer: 'speed', expectLink: /\/stop\/MR4\?/, expectMetric: '9 km/h', multiLine: false },
		{ layer: 'waits', expectLink: /\/stop\/MR5\?/, expectMetric: '4.0 min', multiLine: false },
	] as const;

	for (const { layer, expectLink, expectMetric, multiLine } of layers) {
		await page.goto(`/map?${recordMapPeriod}&mapLayer=${layer}&day_type=weekday&time_band=morning`);
		await openMapInView(page);
		const firstRow = page.locator('[data-slot="map-details"] [data-map-panel-row] a').first();
		await expect(firstRow).toBeVisible();
		await firstRow.click();

		const detail = page.locator('[data-slot="record-map-selection"]');
		await expect(detail).toBeVisible();
		await expect(detail).toContainText(expectMetric);
		// Detail replaces the ranked list at the top of the panel.
		await expect(page.locator('[data-slot="map-details"] h2.map-record-list-title')).toHaveCount(0);
		const detailBox = (await detail.boundingBox())!;
		const panelBox = (await page.locator('[data-slot="map-details"]').boundingBox())!;
		expect(detailBox.y - panelBox.y).toBeLessThan(120);

		const primaryLink = detail.locator('a.record-link').first();
		const href = await primaryLink.getAttribute('href');
		expect(href).toMatch(expectLink);
		expect(href).toContain('day_type=weekday');
		expect(href).toContain('time_band=morning');
		expect(href).toContain('recordFrom=2026-11-18');
		expect(href).toContain('recordTo=2026-11-21');
		if (multiLine) {
			const lineLink = detail.locator('a.record-line-pill').first();
			const lineHref = await lineLink.getAttribute('href');
			expect(lineHref).toMatch(/\/lines\/24\?/);
			expect(lineHref).toContain('day_type=weekday');
			expect(lineHref).toContain('time_band=morning');
		}

		if (layer === 'corridors' && process.env.TRANSIT_RECORD_UX_SHOTS) {
			await page.screenshot({
				path: join(process.env.TRANSIT_RECORD_UX_SHOTS, 'record-detail-corridors-desktop.png'),
				animations: 'disabled',
			});
		}

		await detail.getByRole('button', { name: 'Back' }).click();
		await expect(detail).toHaveCount(0);
		await expect(
			page.locator('[data-slot="map-details"] [data-map-panel-row] a').first(),
		).toBeVisible();
	}
});

test('Near an address works in Record mode without leaving Record and keeps pin across modes', async ({
	page,
}, info) => {
	test.skip(info.project.name !== 'desktop');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await richRecordFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });

	await page.goto(`/map?${recordMapPeriod}&mapLayer=stops&day_type=weekday&time_band=morning`);
	await openMapControls(page);

	const nearAddress = page.getByRole('button', { name: 'Near an address', exact: true });
	await expect(nearAddress).toBeVisible();
	await nearAddress.click();

	const addressInput = page
		.locator('[data-slot="map-details"]')
		.getByRole('combobox', { name: 'Address or postal code' });
	await expect(addressInput).toBeVisible();
	await addressInput.fill('Jean-Talon');
	const suggestion = page.getByRole('option', { name: /Jean-Talon Station/i });
	await expect(suggestion).toBeVisible();
	await suggestion.click();

	await expect(page).toHaveURL(/mapLayer=stops/);
	await expect(page).toHaveURL(/near=/);
	await expect(page.locator('.map-hero')).toHaveAttribute('data-has-near-target', 'true');

	const nearBar = page.locator('[data-slot="record-near-bar"]');
	await expect(nearBar).toContainText('Jean-Talon Station');
	const nearby = page.locator('[data-slot="map-nearby-stops"]');
	await expect(nearby).toBeVisible();
	await expect(nearby).toContainText('Jean-Talon');
	await expect(nearby).toContainText('62.0%');

	const stopLink = nearby.locator('a[href*="/stop/MR5"]').first();
	const stopHref = await stopLink.getAttribute('href');
	expect(stopHref).toContain('day_type=weekday');
	expect(stopHref).toContain('time_band=morning');

	if (process.env.TRANSIT_RECORD_UX_SHOTS) {
		await page.screenshot({
			path: join(process.env.TRANSIT_RECORD_UX_SHOTS, 'record-near-me-desktop.png'),
			animations: 'disabled',
		});
	}

	// Switch to Live now: near target stays active in URL and on map.
	await page.getByRole('radio', { name: 'Live now', exact: true }).click();
	await expect(page).toHaveURL(/frameMode=live/);
	await expect(page).toHaveURL(/near=/);
	await expect(page.locator('.map-hero')).toHaveAttribute('data-has-near-target', 'true');
});

test('Header Search stays in Record for route and stop hits and switches to Live for vehicles', async ({
	page,
}, info) => {
	test.skip(info.project.name !== 'desktop');
	await page.emulateMedia({ reducedMotion: 'reduce' });
	await richRecordFixture(page);
	await page.setViewportSize({ width: 1440, height: 900 });

	await page.goto(`/map?${recordMapPeriod}&mapLayer=stops`);
	await openMapInView(page);

	const search = page.getByTestId('nav-pill').getByRole('combobox', { name: 'Search the network' });
	// 1. Stop hit keeps Record mode and opens Record detail at the top.
	await search.fill('Fixture');
	const stopOption = page.getByRole('option', { name: /Fixture stop/i }).first();
	await expect(stopOption).toBeVisible();
	await stopOption.click();
	await expect(page).toHaveURL(/frameMode=record/);
	await expect(page).toHaveURL(/mapLayer=stops/);
	await expect(page.locator('[data-slot="record-map-selection"]')).toContainText('Fixture stop');

	// 2. Route hit keeps Record mode and filters to route 24.
	await search.fill('24');
	const routeOption = page.getByRole('option', { name: /Sherbrooke/i }).first();
	await expect(routeOption).toBeVisible();
	await routeOption.click();
	await expect(page).toHaveURL(/frameMode=record/);
	await expect(page).toHaveURL(/mapLayer=stops/);
	await expect(page).toHaveURL(/route=24/);

	// 3. Vehicle hit switches cleanly to Live mode.
	await search.fill('40061');
	const vehicleOption = page.getByRole('option', { name: /40061/i }).first();
	await expect(vehicleOption).toBeVisible();
	await vehicleOption.click();
	await expect(page).toHaveURL(/frameMode=live/);
	await expect(page).toHaveURL(/selectedVehicle=40061/);
	await expect(page).not.toHaveURL(/mapLayer=/);
});

for (const theme of ['light', 'dark'] as const) {
	test(`captures 3D relief screenshots in ${theme} theme for stops and corridors @theme`, async ({
		page,
	}, info) => {
		test.skip(info.project.name !== theme || !process.env.TRANSIT_RECORD_UX_SHOTS);
		await page.emulateMedia({ reducedMotion: 'reduce' });
		await richRecordFixture(page);
		await page.setViewportSize({ width: 1440, height: 900 });

		for (const [layer, mapview, tag] of [
			['stops', '-73.602,45.529,12.2,0,0', 'stops-overview'],
			['stops', '-73.612,45.541,14.2,0,0', 'stops-street'],
			['corridors', '-73.602,45.529,12.2,0,0', 'corridors-overview'],
			['corridors', '-73.604,45.535,14.0,0,0', 'corridors-street'],
		] as const) {
			await page.goto(`/map?${recordMapPeriod}&mapLayer=${layer}&mapview=${mapview}`);
			await openMapControls(page);
			const toggle = page.getByRole('switch', { name: '3D view' });
			await toggle.click();
			await expect
				.poll(() =>
					page.locator('[data-map-runtime]').evaluate((element) => {
						const inspect = Reflect.get(element, Symbol.for('transit.map.renderReceipt'));
						const receipt = typeof inspect === 'function' ? inspect(true) : null;
						return Boolean(
							receipt?.pitch === 50 &&
							receipt?.camera?.ready &&
							!receipt.camera.moving &&
							(receipt?.raisedCorridors?.length ?? 0) > 0,
						);
					}),
				)
				.toBe(true);
			await page.screenshot({
				path: join(process.env.TRANSIT_RECORD_UX_SHOTS!, `3d-${tag}-${theme}.png`),
				animations: 'disabled',
			});
		}
	});
}
