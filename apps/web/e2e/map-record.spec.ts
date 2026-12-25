import { expect, test, type Page, type Locator } from '@playwright/test';
import { mapEntryCopy } from '../src/lib/features/mapEntry/mapEntry.copy';
import { captureFixture, captureUrl, captureVehicle } from './capture-fixture';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';
import {
	MAP_LOAD_TIMEOUT,
	closeMapControls,
	closeMapInView,
	openMapControls,
	openMapInView,
	openMapLegend,
	waitForMapReady,
} from './map-frame-controls';

async function pickLine(page: Page, input: Locator, code: string) {
	await input.click();
	await page
		.getByRole('listbox')
		.getByRole('option', { name: new RegExp(`^${code}\\b`) })
		.click();
}

test('switches Live and Record in place while the Record answer is pending', async ({ page }) => {
	await recordMapFixture(page);
	const reportTime = Date.parse('2026-11-23T15:59:23Z');
	await page.route(captureUrl, (route) =>
		route.fulfill({
			json: captureFixture(reportTime, { vehicle_positions: [captureVehicle(reportTime)] }),
		}),
	);
	let releaseAnswer = () => {};
	const answerHeld = new Promise<void>((resolve) => (releaseAnswer = resolve));
	await page.route('**/api/map-record?**', async (route) => {
		await answerHeld;
		await route.fallback();
	});
	const livePeriod = new URLSearchParams(recordMapPeriod);
	livePeriod.set('frameMode', 'live');
	await page.goto(`/map?${livePeriod}`);
	await openMapControls(page);
	const stage = page.getByTestId('map-progressive');
	const canvas = await stage.locator('canvas.maplibregl-canvas').elementHandle();
	const surface = stage.locator('[data-slot="map-surface"]');
	const initialBounds = await surface.boundingBox();
	const camera = () =>
		stage.locator('[data-map-runtime]').evaluate((element) => {
			const read = Reflect.get(element, Symbol.for('transit.map.renderReceipt'));
			const { center, pitch } = read();
			return { center, pitch };
		});
	const initialCamera = await camera();
	const pageLoads: string[] = [];
	page.on('request', (request) => {
		if (new URL(request.url()).pathname === '/map/__data.json') pageLoads.push(request.url());
	});

	const view = page.getByRole('radiogroup', { name: 'View', exact: true });
	try {
		await view.getByRole('radio', { name: 'Record', exact: true }).click();
		await expect(page).toHaveURL(/mapLayer=stops/);
		await openMapInView(page);
		await expect(page.locator('[data-slot="record-pending-words"]:visible')).toBeVisible();
		await expect(stage.getByTestId('map-progressive-poster')).toHaveAttribute(
			'data-visible',
			'false',
		);
		expect(await canvas?.evaluate((element) => element.isConnected)).toBe(true);
		expect(await surface.boundingBox()).toEqual(initialBounds);
		expect(await camera()).toEqual(initialCamera);
	} finally {
		releaseAnswer();
	}

	await expect(page.locator('[data-slot="record-pending-words"]:visible')).toHaveCount(0);
	await openMapControls(page);
	await view.getByRole('radio', { name: 'Live now', exact: true }).click();
	await expect(page).toHaveURL(/frameMode=live/);
	await expect(page).toHaveTitle(/^Live map\b/u);
	await page.goBack();
	await expect(page).toHaveURL(/mapLayer=stops/);
	await expect(page).toHaveTitle(/^Record map\b/u);
	await expect(stage).toHaveAttribute('data-map-attempt', '1');
	expect(await canvas?.evaluate((element) => element.isConnected)).toBe(true);
	expect(await camera()).toEqual(initialCamera);
	expect(pageLoads).toEqual([]);
});

for (const locale of ['en', 'fr'] as const) {
	const fr = locale === 'fr';
	const prefix = fr ? '/fr' : '';
	test(`${locale} map layers follow the Record period and announce a selected entity`, async ({
		page,
	}) => {
		const received = await recordMapFixture(page);
		const livePeriod = new URLSearchParams(recordMapPeriod);
		livePeriod.set('frameMode', 'live');
		await page.goto(`${prefix}/map?${livePeriod}`);
		await openMapControls(page);
		const phone = page.viewportSize()!.width < 1024;
		const layers = page.getByRole('radiogroup', { name: fr ? 'Couche' : 'Layer' });
		const views = page.getByRole('radiogroup', { name: fr ? 'Vue' : 'View' });
		const live = views.getByRole('radio', { name: fr ? 'En direct' : 'Live now' });
		await expect(live).toBeChecked();
		if (phone) {
			const pause = page.getByRole('switch', {
				name: fr ? 'Suspendre les mises à jour' : 'Pause live updates',
			});
			await expect(pause).toHaveAttribute('aria-checked', 'false');
			await pause.click();
			await expect(pause).toHaveAttribute('aria-checked', 'true');
			await pause.click();
			await expect(pause).toHaveAttribute('aria-checked', 'false');
		}
		await live.focus();
		await live.press('ArrowRight');
		await expect(page).toHaveURL(/mapLayer=stops/);
		if (phone) {
			const carrier = page.locator('[data-slot="surface-rail-mobile"]');
			await expect(carrier).toHaveAttribute('data-open', 'true');
			await expect(carrier.locator('[data-frame-controls="mobile"]')).toBeVisible();
		}
		await expect(
			layers.getByRole('radio', { name: fr ? 'Arrêts en retard' : 'Late stops' }),
		).toBeChecked();
		await closeMapControls(page);
		const title = fr ? 'Carte du bilan' : 'Record map';
		await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
		await expect(page).toHaveTitle(new RegExp(`^${title}\\b`, 'u'));
		if (phone)
			await expect(page.locator('[data-slot="map-mobile-primary-trigger"]')).toHaveAttribute(
				'aria-label',
				fr ? /Pire arrêt en vue\u00a0: .+ en retard/u : /Worst stop in view: .+ late/u,
			);
		const legend = page.locator(
			phone ? '[data-map-legend="phone"]' : '[data-map-legend="desktop"]',
		);
		if (phone) await openMapLegend(page);
		for (const state of fr
			? ['Trop peu pour juger', 'Non mesuré', 'Aucune donnée en direct']
			: ['Too few to judge', 'Not measured', 'No live data']) {
			await expect(legend.getByText(state, { exact: true })).toBeVisible();
		}
		if (phone) await page.keyboard.press('Escape');
		await openMapInView(page);
		const find = page.getByRole('searchbox', { name: fr ? 'Trouver un arrêt' : 'Find a stop' });
		await find.fill('Mont-Royal');
		const stop = page.getByRole('button', { name: 'Mont-Royal', exact: true }).last();
		await expect(stop).toBeVisible();
		await stop.press('Enter');
		const selected = page.locator('[data-slot="record-map-selection"]');
		await expect(selected).toContainText(fr ? 'Mesuré' : 'Measured');
		await expect(selected).toContainText(/\b0\s*%/u);
		await expect(selected).toContainText('45');
		await expect(
			page.getByRole('link', { name: fr ? 'Bilan de l’arrêt' : 'Stop Record' }),
		).toHaveAttribute('href', /\/stop\/MR1.*recordFrom=2026-11-18/);
		await find.fill('Rosemont');
		await page.getByRole('button', { name: 'Rosemont', exact: true }).last().click();
		await expect(selected).toContainText(fr ? 'Non mesuré' : 'Not measured');
		await expect(selected).toContainText(
			fr ? 'Aucun passage classé' : 'No classified stop arrivals',
		);

		await closeMapInView(page);
		await openMapControls(page);
		await layers.getByRole('radio', { name: fr ? 'Retard à l’horaire' : 'Schedule delay' }).click();
		await closeMapControls(page);
		if (phone) await openMapLegend(page);
		await expect(
			legend.getByText(fr ? 'Non mesuré' : 'Not measured', { exact: true }),
		).toBeVisible();
		await expect(
			legend.getByText(fr ? 'Tracé direct entre les arrêts' : 'Straight between stops', {
				exact: true,
			}),
		).toBeVisible();
		if (phone) await page.keyboard.press('Escape');
		await openMapInView(page);
		const segment = page.getByRole('searchbox', {
			name: fr ? 'Trouver un segment' : 'Find a segment',
		});
		await segment.fill('Mont-Royal');
		await page.getByRole('button', { name: 'Mont-Royal → Laurier' }).last().click();
		await expect(selected).toContainText('34');
		const straight = fr ? 'Tracé direct entre les arrêts' : 'Shown straight between stops';
		await expect(selected.getByText(straight, { exact: true })).toHaveCount(0);
		await expect(
			page
				.getByRole('list', { name: fr ? /Lignes qui desservent/ : /Lines serving/ })
				.getByRole('link'),
		).toHaveAttribute('href', /\/lines\/24.*recordTo=2026-11-21/);
		await segment.fill('Laurier');
		await page.getByRole('button', { name: 'Laurier → Rosemont' }).last().click();
		await expect(selected.getByText(straight, { exact: true })).toBeVisible();
		await openMapControls(page);
		const filterTrigger = page.locator('[data-map-filter-trigger]');
		if ((await filterTrigger.getAttribute('aria-expanded')) === 'false')
			await filterTrigger.click();
		const line = page.getByRole('button', {
			name: fr ? 'Ajouter une ligne au filtre' : 'Add a line filter',
		});
		await pickLine(page, line, '24');
		const direction = page.locator('[data-map-direction-filter] [data-slot="combobox-trigger"]');
		await expect(direction).toBeEnabled();
		await direction.click();
		await page.getByRole('option', { name: /Jean-Talon/u }).click();
		await openMapInView(page);
		await expect.poll(() => received.at(-1)?.get('direction')).toBe('0');
		await expect(
			page.getByRole('heading', {
				name: fr ? 'Retards à l’horaire en vue' : 'Schedule delay in view',
			}),
		).toBeVisible();
		await page
			.getByRole('searchbox', { name: fr ? 'Trouver un segment' : 'Find a segment' })
			.fill('Mont-Royal');
		await page.getByRole('button', { name: 'Mont-Royal → Laurier' }).last().click();
		await expect(selected).toContainText(/0[.,]7\s+min/);
		await expect(selected).toContainText('34');
		await expect(
			page.getByRole('link', { name: fr ? 'Bilan de la ligne' : 'Line Record' }),
		).toHaveAttribute('href', /\/lines\/24.*direction=0.*recordTo=2026-11-21/);
		expect(received.every((params) => params.get('from') === '2026-11-18')).toBe(true);
		expect(received.every((params) => params.get('city') === 'stm')).toBe(true);
		await closeMapInView(page);
		await openMapControls(page);
		// The map's Period card lists the presets as every page does.
		await page
			.getByRole('group', { name: fr ? 'Période' : 'Period', exact: true })
			.getByRole('radio', { name: fr ? 'Hier' : 'Yesterday', exact: true })
			.click();
		await closeMapControls(page);
		await expect.poll(() => received.at(-1)?.get('from')).toBe('2026-11-22');
		expect(received.at(-1)?.get('line')).toBe('24');
		await openMapControls(page);
		if ((await filterTrigger.getAttribute('aria-expanded')) === 'false')
			await filterTrigger.click();
		await page.locator('[data-map-selected-lines] button').filter({ hasText: '24' }).click();
		await openMapInView(page);
		await expect(segment).toBeVisible();
		await expect.poll(() => received.at(-1)?.get('layer')).toBe('corridors');
		await page.reload();
		await openMapInView(page);
		await expect(segment).toBeVisible();
		await expect(page).not.toHaveURL(/[?&]route=/);
		if (phone) {
			await closeMapInView(page);
			await openMapControls(page);
			await live.click();
			await expect(page).toHaveURL(/frameMode=live/);
			await expect(live).toBeChecked();
			const carrier = page.locator('[data-slot="surface-rail-mobile"]');
			await expect(carrier).toHaveAttribute('data-open', 'true');
			await expect(carrier.locator('[data-frame-controls="mobile"]')).toBeVisible();
			await expect(page.locator('[data-slot="map-mobile-controls-trigger"]')).toBeVisible();
		}
	});

	test(`${locale} Line Record opens its late stops, then its corridors, for the same line, dates and direction`, async ({
		page,
	}) => {
		const received = await recordMapFixture(page);
		const controls = { day_type: 'weekday', time_band: 'morning' };
		await page.goto(
			`${prefix}/lines/24?${recordMapPeriod}&direction=0&${new URLSearchParams(controls)}`,
		);
		await page
			.getByRole('link', {
				name: mapEntryCopy[locale].on.record(fr ? 'Ligne 24' : 'Line 24'),
			})
			.click();
		await waitForMapReady(page);
		const address = () => Object.fromEntries(new URL(page.url()).searchParams);
		const kept = {
			...Object.fromEntries(new URLSearchParams(recordMapPeriod)),
			...controls,
			recordLine: '24',
			recordDirection: '0',
		};
		expect(address()).toEqual({ ...kept, mapLayer: 'stops' });
		const asked = {
			city: 'stm',
			direction: '0',
			from: '2026-11-18',
			to: '2026-11-21',
			day_type: 'weekday',
			hour_from: '5',
			hour_to: '9',
		};
		await expect
			.poll(() => Object.fromEntries(received.at(-1) ?? []))
			.toEqual({ ...asked, lines: '["24"]' });
		await openMapInView(page);
		const list = page.getByRole('heading', { name: fr ? /, ligne 24$/u : /, line 24$/u });
		await expect(list).toBeVisible();

		// The line's stretches are one layer away, still for this line and direction.
		await openMapControls(page);
		await page
			.getByRole('radiogroup', { name: fr ? 'Couche' : 'Layer' })
			.getByRole('radio', { name: fr ? 'Retard à l’horaire' : 'Schedule delay' })
			.click();
		await expect
			.poll(() => Object.fromEntries(received.at(-1) ?? []))
			.toEqual({ ...asked, line: '24' });
		await expect.poll(address).toEqual({ ...kept, mapLayer: 'corridors' });
	});
}

for (const [label, params] of [
	['carried Record view', 'frameMode=record'],
	['explicit Stops layer', 'frameMode=live&mapLayer=stops'],
]) {
	test(`the ${label} opens Record stops with its dates without a redirect`, async ({ page }) => {
		const received = await recordMapFixture(page);
		const response = await page.goto(
			`/map?provider=stm&recordFrom=2026-11-18&recordTo=2026-11-21&${params}`,
		);
		expect(response?.request().redirectedFrom()).toBeNull();
		await expect(page.getByRole('heading', { name: 'Record map' })).toBeVisible();
		await expect
			.poll(() => Object.fromEntries(received.at(-1) ?? []))
			.toEqual({ city: 'stm', from: '2026-11-18', to: '2026-11-21' });
		await openMapControls(page);
		await expect(
			page.getByRole('radiogroup', { name: 'View' }).getByRole('radio', { name: 'Record' }),
		).toBeChecked();
		await expect(
			page.getByRole('radiogroup', { name: 'Layer' }).getByRole('radio', { name: 'Late stops' }),
		).toBeChecked();
	});
}

test('a busy Record answer waits for a turn on the map itself, then loads', async ({ page }) => {
	await recordMapFixture(page);
	// Busy until the map says it is waiting; the next ask after that is answered.
	let busy = true;
	const busyAt: number[] = [];
	let answeredAt = 0;
	await page.route('**/api/map-record?**', async (route) => {
		if (busy) {
			busyAt.push(Date.now());
			return route.fulfill({
				status: 503,
				headers: { 'retry-after': '1', 'cache-control': 'no-store' },
				json: { state: 'busy' },
			});
		}
		answeredAt ||= Date.now();
		return route.fallback();
	});
	await page.goto(`/map?${recordMapPeriod}&mapLayer=stops`);
	const waiting = 'Waiting for a turn. The map asks again in a few seconds.';
	const phone = page.viewportSize()!.width < 1024;
	// On a phone the results sit in a closed sheet, so the map itself says it is waiting.
	const notice = phone
		? page.locator('[data-slot="map-record-status"]')
		: page.locator('[data-slot="map-record-waiting"]:visible');
	// The panel asks once the map has loaded, which takes longer on a cold desktop page.
	await expect(notice).toHaveText(waiting, { timeout: MAP_LOAD_TIMEOUT });
	await expect(page.getByText('The record is temporarily unavailable.')).toHaveCount(0);
	busy = false;
	await expect(notice).toHaveCount(0, { timeout: 25_000 });
	// Asked again on the Record pages' first step, never at once.
	expect(answeredAt - busyAt.at(-1)!).toBeGreaterThanOrEqual(4_500);
	await openMapInView(page);
	await expect(page.locator('[data-slot="map-record-unavailable"]')).toHaveCount(0);
	await expect(page.locator('[data-slot="map-record-status"]')).toHaveCount(0);
});

test('the corridor layer still asks for a line when the engine refuses the network', async ({
	page,
}) => {
	await recordMapFixture(page, false);
	await page.goto(`/map?${recordMapPeriod}&mapLayer=corridors`);
	await openMapInView(page);
	await expect(page.getByText('Choose a line to see time lost between its stops.')).toBeVisible();
	await page.getByRole('button', { name: 'Choose a line', exact: true }).click();
	await pickLine(page, page.getByRole('button', { name: 'Add a line filter', exact: true }), '24');
	await openMapInView(page);
	await expect(page.getByRole('searchbox', { name: 'Find a segment' })).toBeVisible();
});

test('October dates reach all three Record layers and explain a missing timetable', async ({
	page,
}) => {
	await recordMapFixture(page, true, 'stm', 'complete');
	const earlyDay = '2026-10-13';
	const measuredDay = '2026-10-16';
	const selections: string[] = [];
	await page.route('**/api/map-record?**', (route) => {
		const params = new URL(route.request().url()).searchParams;
		const layer = params.get('layer');
		const from = params.get('from');
		const measured = from === measuredDay && params.get('to') === measuredDay;
		if (measured) selections.push(layer ?? '');
		const column = <T>(value: T): T[] => (measured ? [value] : []);
		const pair = { from_stop: column('MR1'), to_stop: column('MR2') };
		const evidence = {
			days_measured: column(measuredDay),
			days_not_measured: measured ? [] : [earlyDay],
			days_not_measured_reasons: measured ? {} : { [earlyDay]: 'no_schedule_edition' },
		};
		const common = { evidence, value: column(42), sample: column(24) };
		if (layer === 'corridors') {
			return route.fulfill({
				json: {
					...common,
					...pair,
					measure: 'mean_time_lost',
					lines: column(['24']),
					state: column(3),
				},
			});
		}
		if (layer === 'clear-run' || layer === 'speed') {
			return route.fulfill({
				json: {
					...pair,
					measure: layer === 'speed' ? 'stretch_clear_run_speed' : 'stretch_time_lost',
					minimum_sample: 20,
					pieces: column(1),
					piece: column(1),
					length_m: column(220),
					from_lat: column(45.51),
					from_lon: column(-73.583),
					to_lat: column(45.525),
					to_lon: column(-73.585),
					passes: column(24),
					clear_run_seconds: column(30),
					median_seconds: column(72),
					time_lost_seconds: column(42),
					total_time_lost_seconds: column(1008),
					clear_run_speed_kmh: column(22),
					value: column(layer === 'speed' ? 22 : 42),
					state: column('measured'),
					evidence,
				},
			});
		}
		return route.fulfill({
			json: {
				...common,
				measure: 'excess_wait_time',
				stop: column('MR1'),
				minimum_sample: 20,
				line: column('24'),
				direction: column(0),
				low_coverage: column(false),
				state: column('measured'),
			},
		});
	});
	await page.goto(
		`/map?provider=stm&frameMode=record&mapLayer=corridors&recordFrom=${earlyDay}&recordTo=${earlyDay}`,
	);
	await openMapInView(page);
	await expect(
		page.getByText('transitstats.ca has no archived timetable for 13 October 2026.'),
	).toBeVisible();
	await closeMapInView(page);
	await openMapControls(page);
	await page.getByRole('button', { name: 'Choose other dates', exact: true }).click();
	const picker =
		page.viewportSize()!.width >= 1024
			? page.locator('[data-slot="inline-date-range"]')
			: page.getByRole('dialog', { name: 'Choose dates' });
	await expect(picker.getByLabel('From', { exact: true })).toHaveAttribute('min', earlyDay);
	await picker.getByLabel('From', { exact: true }).fill(measuredDay);
	await picker.getByLabel('To', { exact: true }).fill(measuredDay);
	await picker.getByRole('button', { name: 'Show these dates' }).click();
	for (const [label, reading] of [
		['Schedule delay', 'Schedule delay in view'],
		['Traffic delay', 'Traffic delay in view'],
		['Speed', 'Speed in view'],
		['Extra wait', 'Extra wait in view'],
	] as const) {
		await openMapControls(page);
		await page.getByRole('radio', { name: label, exact: true }).click();
		await closeMapControls(page);
		await openMapInView(page);
		await expect(page.getByRole('region', { name: reading, exact: true })).toBeVisible();
		await closeMapInView(page);
	}
	expect(selections).toEqual(expect.arrayContaining(['corridors', 'clear-run', 'speed', 'waits']));
});

test('an old Reports address preserves the city, period, layer and active line', async ({
	request,
}) => {
	const query =
		'provider=stm&mapLayer=corridors&recordFrom=2026-11-18&recordTo=2026-11-21&route=24';
	const response = await request.get(`/fr/map/reports?${query}&mapView=reports`, {
		maxRedirects: 0,
	});
	expect(response.status()).toBe(308);
	expect(response.headers().location).toBe(`/fr/map?${query}`);
});

test('mobile map shows a calm on-canvas loading indicator while fetching a Record layer and uses a square whole-network icon', async ({
	page,
}) => {
	const phone = page.viewportSize()!.width < 1024;
	await recordMapFixture(page, true);
	let releaseRecord!: () => void;
	const holdRecord = new Promise<void>((resolve) => {
		releaseRecord = resolve;
	});
	await page.route('**/api/map-record*', async (route) => {
		const url = new URL(route.request().url());
		if (url.searchParams.get('layer') === 'speed') {
			await holdRecord;
		}
		return route.fallback();
	});

	await page.goto(`/map?${recordMapPeriod}&mapLayer=corridors`);
	await waitForMapReady(page);
	const resetBtn = page.locator('[data-slot="map-reset-view"]');
	await expect(resetBtn).toBeVisible();
	await expect(resetBtn.locator('svg.lucide-maximize')).toHaveCount(1);
	await expect(resetBtn.locator('svg.lucide-rotate-ccw')).toHaveCount(0);

	await openMapControls(page);
	await page.getByRole('radio', { name: 'Speed', exact: true }).click();
	await closeMapControls(page);

	if (phone) {
		const notice = page.locator('[data-slot="map-record-status"][data-busy="true"]');
		await expect(notice).toBeVisible({ timeout: 10_000 });
		await expect(notice.locator('[data-slot="loading-spinner"]')).toHaveCount(1);
		await expect(notice.getByRole('status')).toContainText(/Loading speed/i);
		const noticeBox = await notice.boundingBox();
		const peekBox = await page.locator('[data-slot="map-mobile-peek"]').boundingBox();
		expect(noticeBox).not.toBeNull();
		expect(peekBox).not.toBeNull();
		expect(noticeBox!.y + noticeBox!.height).toBeLessThanOrEqual(peekBox!.y + 1);
	}

	releaseRecord();
	if (phone) {
		await expect(page.locator('[data-slot="map-record-status"]')).toHaveCount(0, {
			timeout: 15_000,
		});
	}
});
