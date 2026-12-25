import { csvText } from '../src/tests/csv';
import { expect, test } from '@playwright/test';

test.use({ bypassCSP: true });

test.beforeEach(({ browserName }, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
});

test('an hourly card with too few stop arrivals settles to its message at both widths', async ({
	page,
}) => {
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		await page.goto(
			'/stop/S1?provider=stm&frameMode=record&recordFrom=2026-11-13&recordTo=2026-11-13',
		);
		const hourly = page.locator('#hourly [data-slot="card"]').first();
		await expect(hourly.getByText(/too few/i).first()).toBeVisible();
		expect((await hourly.boundingBox())?.height).toBeLessThan(300);
	}
});

test('a stop with no eligible days shows the network alone and explains the missing line', async ({
	page,
}) => {
	await page.goto(
		'/stop/S1?provider=stm&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-11',
	);
	const daily = page.locator('#daily');
	await expect(
		daily.getByText('Too few stop arrivals per day to draw this stop’s line (minimum 30 per day).'),
	).toBeVisible();
	await expect(daily.locator('[data-slot="chart-line-series"][data-reference]')).toHaveCount(1);
	await expect(daily.locator('[data-slot="chart-line-series"]:not([data-reference])')).toHaveCount(
		0,
	);
	await expect(daily.getByText('On-time share', { exact: true })).toHaveCount(0);
});

for (const width of [390, 1440]) {
	for (const locale of ['en', 'fr'] as const) {
		const fr = locale === 'fr';
		test(`${locale} at ${width}px shows the Stop record with evidence`, async ({
			page,
			request,
		}) => {
			await page.setViewportSize({ width, height: 900 });
			const path = `${fr ? '/fr' : ''}/stop/S1?provider=${fr ? 'octranspo' : 'stm'}&frameMode=record`;
			await page.goto(`${path}&recordFrom=2026-11-08&recordTo=2026-11-14`);
			await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
			const main = page.getByRole('main');
			const answer = main.locator('[data-slot="screen-answer"]');
			await expect(answer).toContainText(fr ? /80,0\s%/ : '80.0%');
			await expect(answer).toContainText(fr ? 'calcul précédent' : 'older answer');
			await expect(answer).toContainText(fr ? /10 points au-dessus/ : /1.2 points below/);
			await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1);
			const delivery = main.getByRole('article', {
				name: fr ? 'Trajets effectués à cet arrêt' : 'Trips that ran at this stop',
			});
			await expect(delivery).toContainText(fr ? /96,0\s%/u : '96.0%');
			await expect(delivery).toContainText(
				fr ? '96 des 100 trajets à l’état connu' : '96 of the 100 trips with a known status',
			);
			await expect(delivery).toContainText(
				fr ? /entre 87,3\s% et 96,4\s%/u : 'between 87.3% and 96.4%',
			);
			await expect(
				delivery.locator('dl > div').filter({ hasText: fr ? 'Annulés' : 'Cancelled' }),
			).toContainText('3');
			await expect(
				delivery.locator('dl > div').filter({ hasText: fr ? 'Trajets ajoutés' : 'Added trips' }),
			).toContainText('2');
			await expect(delivery).toContainText(
				fr
					? 'Part des trajets prévus à l’issue connue qui ont été effectués.'
					: 'Share of scheduled trips with a known outcome that ran.',
			);
			await expect(delivery).toContainText(
				fr ? 'L’issue s’applique au trajet entier.' : 'An outcome applies to the whole trip.',
			);

			const bands = main.getByRole('article', {
				name: fr ? 'En avance, à l’heure et en retard' : 'Early, on time and late',
			});
			await expect(bands.getByRole('img')).toHaveAccessibleName(
				fr
					? /À l’heure: 80,0\s%, 6[ \u00a0\u202f]628 passages aux arrêts/
					: /On time: 80\.0%, 6,628 stop arrivals/,
			);
			const tableToggle = bands.getByRole('button', {
				name: fr ? 'Tableau' : 'Table',
				exact: true,
			});
			await tableToggle.click();
			await expect(bands.getByRole('table')).toBeVisible();
			await tableToggle.click();
			await expect(bands.getByRole('img')).toBeVisible();

			const grid = main.locator('#hourly');
			const hours = grid.getByRole('columnheader');
			await expect(hours).toHaveCount(20);
			await expect(hours.first()).toHaveText(fr ? '5 h' : '05');
			await expect(hours.last()).toHaveText(fr ? '0 h' : '00');
			await expect(grid).toContainText(fr ? 'Les heures après minuit' : 'Hours after midnight');
			await expect(grid).toContainText(fr ? /moins de 30 passages/ : 'under 30 stop arrivals');
			await expect(grid.getByText(fr ? 'Non mesuré' : 'Not measured', { exact: true })).toHaveCount(
				0,
			);
			if (width === 1440) {
				await page.evaluate(() => document.fonts.ready);
				expect(
					await grid
						.locator('[data-slot="hour-grid"] [role="region"]')
						.evaluate((region) => region.scrollWidth - region.clientWidth),
				).toBe(0);
			}
			await expect(answer).toContainText(
				fr
					? /Ce qui est compté\s:\s8[ \u00a0\u202f]285 passages/u
					: 'Counted: 8,285 stop arrivals, 230 observed trips, 7 days',
			);
			const sixOClock = grid.getByRole('cell', {
				name: fr
					? 'lundi, 6 h : 33,0 % en retard, 106 passages aux arrêts'
					: 'Monday, 06:00: 33.0% late, 106 stop arrivals',
				exact: true,
			});
			await expect(sixOClock).toBeVisible();
			await expect(sixOClock).toHaveText('33');
			await expect(grid.locator('td:has([data-state="few"])').first()).toHaveAccessibleName(
				fr ? /trop peu de données.*23/ : /too few to judge.*23/,
			);
			await expect(grid.locator('td:has([data-state="none"])').first()).toHaveAccessibleName(
				fr ? /aucun service à cette heure/ : /no service at that hour/,
			);
			await expect(
				grid.locator('[data-state="few"][data-level], [data-state="none"][data-level]'),
			).toHaveCount(0);

			await expect(main.locator('#byLine')).toContainText(
				fr ? 'Trop peu de données' : 'Too few to judge',
			);
			await expect(main.locator('#byLine')).toContainText(
				fr ? '33 passages aux arrêts, le minimum est de 60' : '33 stop arrivals, the minimum is 60',
			);
			await expect(
				main.locator('#daily [data-slot="chart-line-series"][data-reference]'),
			).toBeAttached();
			const daily = main.locator('#daily');
			await expect(
				daily.locator('[data-slot="chart-line-series"]:not([data-reference]) polyline'),
			).toHaveCount(2);
			await expect(
				daily.getByText(fr ? /minimum de 30 par jour/ : /minimum 30 per day/),
			).toHaveCount(1);
			await expect(daily.locator('svg text').filter({ hasText: /^(?:0|20)\s?%$/ })).toHaveCount(1);
			await expect(main.locator('#delay')).toContainText(fr ? '0,5 min d’avance' : '0.5 min early');
			await expect(main.locator('#delay')).toContainText(fr ? '6 min de retard' : '6 min late');
			await expect(main.locator('#alerts')).toContainText(fr ? 'Non publié' : '3');
			await expect(main.locator('#accessibility')).toContainText(fr ? 'Non précisé' : 'Accessible');
			const aboutScope =
				width === 1440
					? page.getByRole('complementary', {
							name: fr ? 'À propos de ces chiffres' : 'About these figures',
						})
					: main;
			await expect(
				aboutScope.getByRole('link', {
					name: fr ? 'Vous avez vu une erreur\u00a0?' : 'Seen an error?',
				}),
			).toHaveAttribute('href', /\/metrics\?.*#about-transit$/u);

			const waiting = main.locator('#waiting');
			const waitingLine = waiting.getByRole('row').filter({
				has: page.getByRole('rowheader', { name: /\b80\b/ }),
			});
			if (width === 390) {
				for (const card of [main.locator('#byLine'), waiting]) {
					const frame = card.locator('[data-slot="data-table-frame"]');
					await expect(frame).toHaveAttribute('data-responsive', 'rows');
					expect(
						await frame.evaluate((element) => element.scrollWidth - element.clientWidth),
					).toBeLessThanOrEqual(1);
				}
				for (const label of fr
					? ['Attente excédentaire', 'Intervalles prolongés', 'Véhicules trop rapprochés']
					: ['Excess wait time', 'Long gaps', 'Bunching']) {
					await expect(waitingLine.getByText(label, { exact: true })).toBeVisible();
				}
			}
			await expect(bands.locator('footer')).toContainText(
				fr
					? /8\s285 passages aux arrêts, 230 trajets observés, 7 jours/
					: '8,285 stop arrivals, 230 observed trips, 7 days',
			);
			await expect(waiting.locator('footer').locator('span')).toHaveText([
				fr ? '27 intervalles observés, 7 jours' : '27 observed intervals, 7 days',
			]);
			await expect(main.locator('#daily footer span').first()).toHaveText(
				fr ? '614 passages aux arrêts, 7 jours' : '614 stop arrivals, 7 days',
			);
			// The notices card counts its notices in the card; a foot holding only the days says nothing.
			await expect(main.locator('#alerts footer span')).toHaveCount(0);
			await expect(waitingLine).toContainText(
				fr ? 'Mesuré sur 20 des 48 intervalles prévus' : 'Measured on 20 of the 48 gaps planned',
			);
			await expect(
				waiting.getByRole('row').filter({ has: page.getByRole('rowheader', { name: /\b24\b/ }) }),
			).toContainText(fr ? 'Trop peu pour juger' : 'Too few to judge');
			await expect(waiting.getByRole('rowheader', { name: /999$/ })).toHaveCount(0);
			await waiting.getByRole('button', { name: fr ? 'Définitions' : 'Definitions' }).click();
			await expect(
				waiting.getByText(
					fr ? /Attente observée moins attente prévue/ : /Observed wait minus scheduled wait/,
				),
			).toBeVisible();

			await expect(
				main.getByRole('button', { name: fr ? 'Copier le lien' : 'Copy link' }),
			).toHaveCount(1);
			await answer.getByRole('button', { name: fr ? 'Citer' : 'Cite', exact: true }).click();
			const citation = page.getByRole('dialog', {
				name: fr ? 'Citer ce bilan' : 'Cite this record',
				exact: true,
			});
			await expect(citation.getByText(/#punctuality/)).toBeVisible();
			await expect(citation).not.toContainText(
				/Method v|Méthode v|cleaning v|nettoyage v|capture-live-v/u,
			);
			await expect(citation.getByText(/#accessibility/)).toBeVisible();
			await citation.getByRole('button', { name: fr ? 'Fermer' : 'Close', exact: true }).click();

			await answer
				.getByRole('button', { name: fr ? 'Télécharger' : 'Download', exact: true })
				.click();
			const sheet = page.getByRole('dialog', {
				name: fr ? 'Télécharger les fichiers CSV' : 'Download the CSV files',
				exact: true,
			});
			await expect(sheet.getByRole('link')).toHaveCount(8);
			const accessCsv = await sheet
				.getByRole('link', {
					name: fr ? 'Embarquement en fauteuil roulant' : 'Wheelchair boarding',
				})
				.getAttribute('href');
			const download = await request.get(accessCsv!);
			expect(download.headers()['content-disposition']).toMatch(/-stop-[^"]+-accessibility-/u);
			expect(csvText(await download.body())).toContain(
				fr ? 'accessible_stops,Arrêts accessibles,0' : 'accessible_stops,Accessible stops,1',
			);
			const hourlyCsv = await sheet
				.getByRole('link', { name: fr ? 'Par heure' : 'By hour' })
				.getAttribute('href');
			// French runs on OC Transpo, English on STM; each row names its source.
			expect(csvText(await (await request.get(hourlyCsv!)).body())).toBe(
				fr
					? 'Identifiant de la mesure,Mesure,Valeur,Source des données et licence,Adresse de la licence\r\n' +
							'on_time,Part à l’heure,0.8,"Données ouvertes d’OC Transpo, calculs de transitstats.ca",\r\n'
					: 'Measure ID,Measure,Value,Data source and licence,Licence URL\r\n' +
							'on_time,On-time share,0.8,"STM open data, computed by transitstats.ca",\r\n',
			);
			await expect(page.locator('html')).toHaveJSProperty('scrollWidth', width);
		});
	}
}

test('the Stop answer streams while the per-line breakdown and hour grid are held', async ({
	page,
	request,
}) => {
	const path = '/stop/S1?provider=stm&frameMode=record&recordFrom=2026-11-09&recordTo=2026-11-15';
	const response = await page.goto(path, { waitUntil: 'commit' });
	expect(response?.headers()['cache-control']).toBe('no-store, no-transform');
	await expect(page.locator('[data-slot="screen-answer"]')).toContainText('80.0%');
	await expect(
		page.locator('main :is([data-slot="record-card"], [data-slot="about-figures"])'),
	).toHaveCount(9);
	const delivery = page.locator('#delivery');
	await expect(delivery.locator('[data-waiting-shape="trip-facts"]')).toBeVisible();
	const deliveryHeight = (await delivery.boundingBox())?.height;
	await expect(page.locator('#byLine [data-waiting-shape="rows"]')).toBeVisible();
	await expect(page.locator('#hourly [data-waiting-shape="grid"]')).toBeVisible();
	const pendingHeight = (await page.locator('#hourly [data-slot="card"]').boundingBox())?.height;
	// The held card waits in place, pulsing, and says it is still calculating after 3 s.
	await expect(page.locator('#hourly [data-record-pending][aria-busy="true"]')).toHaveCount(1);
	await expect(page.locator('#hourly')).toContainText('Still calculating…');
	await expect(page.locator('[data-slot="record-patience"]')).toContainText(
		'Still calculating the record',
	);
	const dataPort = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
	for (const fixture of ['stop-by-line', 'stop-hour-grid', 'stop-delivery']) {
		expect(
			(
				await request.post(`http://127.0.0.1:${dataPort}/__overview/release?fixture=${fixture}`)
			).status(),
		).toBe(204);
	}
	await expect(page.locator('#byLine')).toContainText('Too few to judge');
	await expect(page.locator('#hourly [data-slot="hour-grid"]')).toBeVisible();
	await expect(delivery).toContainText('96.0%');
	// Small reserves only close below the screen. Large empty bands can close in view.
	const view = page.viewportSize()!.height;
	for (const [card, held] of [
		[delivery, deliveryHeight],
		[page.locator('#hourly [data-slot="card"]'), pendingHeight],
	] as const) {
		const box = (await card.boundingBox())!;
		if (box.height !== held) {
			expect(box.height).toBeLessThan(held!);
			if (held! - box.height <= 90) expect(box.y + box.height).toBeGreaterThanOrEqual(view - 1);
		}
	}
});

test('Stop delivery distinguishes a measured stop from a stop with too few known trips', async ({
	page,
}) => {
	const range = '?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14';
	await page.goto('/stop/57430' + range);
	const delivery = page.locator('#delivery');
	await expect(delivery).toContainText('98.0%');
	await expect(delivery).toContainText('49 of the 50 trips with a known status');
	await page.goto('/stop/archived-stop' + range);
	await expect(delivery).toContainText('Too few to judge');
	await expect(delivery.locator('dl')).toHaveCount(0);
});

test('changing the Stop record period keeps the reading position', async ({ page }) => {
	// "28 days" counts back from the reader's yesterday. Without a fixed clock, the day the window
	// starts on 2026-11-09 asks the fixture's held and busy answers and the cards never settle.
	await page.clock.setFixedTime(new Date('2026-12-01T17:00:00Z'));
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto('/stop/S1?provider=stm&recordFrom=2026-11-08&recordTo=2026-11-14');
	await expect(page.locator('#daily [data-slot="chart-line-series"]').first()).toBeVisible();
	// The record is drawn on the server; the period controls answer once the page has hydrated.
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	await page.evaluate(() => window.scrollTo(0, 1000));
	await page.getByRole('radio', { name: '28 days', exact: true }).evaluate((radio) => {
		// Activate the rail control without moving the viewport to its hit target first.
		(radio as HTMLElement).click();
	});
	await expect(page).toHaveURL(/(?:\?|&)period=28-days(?:&|$)/u);
	await expect(page.locator('main [data-record-pending]')).toHaveCount(0);
	expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(1000);
});
