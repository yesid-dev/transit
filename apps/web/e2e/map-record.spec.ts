import { expect, test, type Page, type Locator } from '@playwright/test';
import { captureFixture, captureUrl, captureVehicle } from './capture-fixture';
import { recordMapFixture, recordMapPeriod } from './map-record-fixture';
import {
	closeMapControls,
	closeMapInView,
	openMapControls,
	openMapInView,
	openMapLegend,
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
		await expect(page.getByTestId('map-progressive')).toHaveAttribute(
			'data-map-progressive-state',
			'ready',
		);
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
			await expect(
				page
					.locator('[data-map-in-view-sheet]')
					.getByRole('tab', { name: fr ? 'Options' : 'Controls' }),
			).toHaveAttribute('aria-selected', 'true');
		}
		await expect(layers.getByRole('radio', { name: fr ? 'Arrêts' : 'Stops' })).toBeChecked();
		await closeMapControls(page);
		const title = fr ? 'Carte du bilan' : 'Record map';
		await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
		await expect(page).toHaveTitle(new RegExp(`^${title}\\b`, 'u'));
		if (phone)
			await expect(page.getByTestId('map-list-button')).toHaveAttribute(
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
		await layers.getByRole('radio', { name: 'Corridors' }).click();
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
			page.getByRole('heading', { name: fr ? 'Corridors en vue' : 'Corridors in view' }),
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
		await page
			.getByRole('button', { name: fr ? 'Choisir d’autres dates' : 'Choose other dates' })
			.click();
		await page.getByRole('radio', { name: fr ? 'Hier' : 'Yesterday', exact: true }).click();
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
			await expect(
				page
					.locator('[data-map-in-view-sheet]')
					.getByRole('tab', { name: fr ? 'Options' : 'Controls' }),
			).toHaveAttribute('aria-selected', 'true');
			await expect(page.getByTestId('map-controls-button')).toBeVisible();
		}
	});

	test(`${locale} Line Record opens corridors for the same line, dates and direction`, async ({
		page,
	}) => {
		const received = await recordMapFixture(page);
		await page.goto(`${prefix}/lines/24?${recordMapPeriod}&direction=0`);
		await page
			.getByRole('link', {
				name: fr ? 'Voir les corridors sur la carte' : 'See corridors on the map',
			})
			.click();
		await expect
			.poll(() => Object.fromEntries(received.at(-1) ?? []))
			.toMatchObject({
				city: 'stm',
				line: '24',
				direction: '0',
				from: '2026-11-18',
				to: '2026-11-21',
			});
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
			page.getByRole('radiogroup', { name: 'Layer' }).getByRole('radio', { name: 'Stops' }),
		).toBeChecked();
	});
}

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
