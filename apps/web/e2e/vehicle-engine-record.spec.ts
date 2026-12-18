import { csvText } from '../src/tests/csv';
import { expect, test } from '@playwright/test';
import { join } from 'node:path';
import { textDefects } from './layout-helpers';
import {
	captureFixture,
	captureTrip,
	captureTripReport,
	captureUrl,
	captureVehicle,
	liveTripsUrl,
} from './capture-fixture';
import { defined } from '../src/tests/defined';

test.use({ bypassCSP: true });
test.beforeEach(({ browserName }, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
});

const dates = 'recordFrom=2026-11-08&recordTo=2026-11-14';

for (const mode of ['record', 'live'] as const) {
	for (const cpuRate of [1, 4]) {
		test(`opens a ${mode} vehicle from the hydrated fleet at ${cpuRate}× CPU slowdown`, async ({
			page,
		}) => {
			const cdp = await page.context().newCDPSession(page);
			await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			if (mode === 'live') {
				await page.route(captureUrl, (route) => {
					const now = Date.now();
					return route.fulfill({
						json: captureFixture(now, { vehicle_positions: [captureVehicle(now)] }),
					});
				});
			}
			await page.goto(`/vehicles?provider=stm&frameMode=${mode}&${dates}`, { waitUntil: 'commit' });
			await page.locator('html[data-hydrated]').waitFor({ state: 'attached' });
			const rowLink = page.getByRole('main').getByRole('link', { name: '40061', exact: true });
			await rowLink.evaluate((link: HTMLAnchorElement) => {
				document.documentElement.dataset.fleetNavigation = 'client';
				const watchFrame = () => {
					if (!document.querySelector('main h1')) {
						document.documentElement.dataset.fleetNavigation = 'blank';
						return;
					}
					if (!document.querySelector('main h1')?.textContent?.includes('40061')) {
						requestAnimationFrame(watchFrame);
					}
				};
				requestAnimationFrame(watchFrame);
				link.click();
			});
			await expect(page).toHaveURL(new RegExp(`/vehicle/40061\\?.*frameMode=${mode}`));
			await expect(page.getByRole('heading', { level: 1, name: 'Vehicle 40061' })).toBeVisible();
			await expect(page.locator('html')).toHaveAttribute('data-fleet-navigation', 'client');
			expect(errors).toEqual([]);
		});
	}
}

test('fleet and vehicle keep a published capture past one minute and retain late reports', async ({
	page,
}) => {
	await page.setViewportSize({ width: 1366, height: 900 });
	const query = 'provider=stm&frameMode=live';
	let age = 67_000;
	await page.route(captureUrl, (route) => {
		const capturedAt = Date.now() - age;
		const capture = captureFixture(capturedAt, {
			vehicle_positions: [captureVehicle(capturedAt, { bearing: 80 })],
		});
		const tripCapturedAt = new Date(Date.now() - 30_000).toISOString();
		return route.fulfill({
			json: {
				...capture,
				published_at: new Date(capturedAt + 45_000).toISOString(),
				feeds: {
					...capture.feeds,
					vehicle_positions: {
						...capture.feeds.vehicle_positions,
						expected_every_seconds: 20,
					},
					trip_updates: {
						...capture.feeds.trip_updates,
						captured_at: tripCapturedAt,
						source_at: tripCapturedAt,
					},
				},
			},
		});
	});

	const main = page.getByRole('main');
	const answer = main.locator('[data-slot="screen-answer"]');
	const position = main.locator('[data-slot="last-vehicle-position"]');
	const preview = main.locator('[data-slot="vehicle-map-preview"]');
	const art = process.env.TRANSIT_A2_FLEET_ARTWORK;
	for (const phase of ['current', 'late'] as const) {
		if (phase === 'late') age = 160_000;
		const fleetCapture = page.waitForResponse((response) => captureUrl.test(response.url()));
		await page.goto('/vehicles?' + query);
		expect((await fleetCapture).ok()).toBe(true);
		await expect(main.getByRole('link', { name: '40061', exact: true })).toBeVisible();
		const table = main.getByRole('table');
		const id = await table
			.getByRole('columnheader', { name: 'Vehicle', exact: true })
			.boundingBox();
		expect(id?.width).toBeLessThan(140);
		const status = await table.getByText('On time', { exact: true }).boundingBox();
		const offset = await table.getByText('(4 min behind)', { exact: true }).boundingBox();
		expect(Math.abs(status!.y - offset!.y)).toBeLessThan(4);
		if (phase === 'late')
			await expect(answer).toContainText('in the last report. Live data is late.');
		else await expect(answer).not.toContainText('in the last report');
		if (art) await page.screenshot({ path: join(art, `fleet-${phase}-1366.png`) });

		const vehicleCapture = page.waitForResponse((response) => captureUrl.test(response.url()));
		await page.goto('/vehicle/40061?' + query);
		expect((await vehicleCapture).ok()).toBe(true);
		await expect(answer).toContainText('On time');
		await expect(preview).toBeVisible();
		if (phase === 'late') {
			await expect(position).toContainText('Live data is late.');
			await expect(position).toContainText('This is the last position received.');
		} else {
			await expect(position).toHaveCount(0);
		}
		if (art && phase === 'late') {
			await page.screenshot({ path: join(art, 'vehicle-late-1366.png') });
		}
	}
});

test('late notice names the agency for a recent unreadable source and blames nobody without attempt fields', async ({
	page,
}) => {
	const query = 'provider=stm&frameMode=live';
	let unreadable = true;
	await page.route(captureUrl, (route) => {
		const now = Date.now();
		const capturedAt = now - 180_000;
		const capture = captureFixture(capturedAt, {
			vehicle_positions: [captureVehicle(capturedAt, { bearing: 80 })],
		});
		return route.fulfill({
			json: {
				...capture,
				published_at: new Date(now - 5_000).toISOString(),
				feeds: {
					...capture.feeds,
					vehicle_positions: {
						...capture.feeds.vehicle_positions,
						expected_every_seconds: 20,
						...(unreadable
							? {
									attempted_at: new Date(now - 10_000).toISOString(),
									attempt_failure: 'source_unreadable' as const,
								}
							: {}),
					},
				},
			},
		});
	});

	const answer = page.getByRole('main').locator('[data-slot="screen-answer"]');
	const firstCapture = page.waitForResponse((response) => captureUrl.test(response.url()));
	await page.goto('/vehicles?' + query);
	expect((await firstCapture).ok()).toBe(true);
	await expect(answer).toContainText('STM published a live file that could not be read.');

	unreadable = false;
	const secondCapture = page.waitForResponse((response) => captureUrl.test(response.url()));
	await page.goto('/vehicles?' + query);
	expect((await secondCapture).ok()).toBe(true);
	await expect(answer).toContainText('Live data is late.');
	await expect(answer).not.toContainText('STM');
});

for (const locale of ['en', 'fr'] as const) {
	test(`Vehicle service starts with a short line list in ${locale}`, async ({ page }) => {
		const fr = locale === 'fr';
		await page.goto(
			`${fr ? '/fr' : ''}/vehicle/40061?provider=stm&frameMode=record&recordFrom=2026-11-07&recordTo=2026-11-13`,
		);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		const lines = page.getByRole('region', {
			name: fr ? 'Lignes et trajets effectués' : 'Lines and trips run',
		});
		const links = lines.getByRole('link');
		await expect(links).toHaveCount(3);
		await expect(lines).toContainText(fr ? '3 sur 5' : 'Showing 3 of 5');
		await lines.getByRole('button', { name: fr ? 'Afficher 2 de plus' : 'Show 2 more' }).click();
		await expect(links).toHaveCount(5);
		await expect(lines.locator('tbody tr').nth(3)).toBeFocused();
	});
}

test('vehicle live links its scheduled departure and keeps predictions in their sheet', async ({
	page,
}) => {
	const now = Date.now();
	let hasTime = true;
	await page.route(captureUrl, (route) =>
		route.fulfill({ json: captureFixture(now, { vehicle_positions: [captureVehicle(now)] }) }),
	);
	await page.route(liveTripsUrl, (route) =>
		route.fulfill({
			json: captureTripReport('stm', new Date(now).toISOString(), [
				{
					...captureTrip(
						'T1',
						'24',
						['S1', 'S2', 'S3', 'S4'].map((stop, index) => ({
							stop,
							eta_utc: new Date(now + (index + 1) * 60_000).toISOString(),
							delay_min: 4,
						})),
					),
					direction_id: 1,
					start_time: hasTime ? '07:38:00' : null,
					trip_headsign: 'Station Laurier',
				},
			]),
		}),
	);
	const path = `/vehicle/40061?provider=stm&frameMode=live&${dates}`;
	await page.goto(path);
	// Content is drawn on the server; controls answer once the page has hydrated.
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	const service = page.getByRole('article', { name: 'What it is running' });
	await expect(service.locator('[data-slot="fact-list"]')).toHaveCount(1);
	await expect(service.locator('dt')).toHaveText([
		'Line',
		'Scheduled departure',
		'Status',
		'Next stop',
		'Room on board',
		'Last report',
	]);
	// One line: the time, then the first stop in the body font.
	await expect(service.locator('[data-slot="departure-time"]')).toHaveText(/^07:38( from .+)?$/);
	await expect(service.getByRole('link', { name: /^07:38/ })).toHaveAttribute(
		'href',
		/\/departure\/[^?]+\?.*trip=T1/,
	);
	await expect(service.locator('table')).toHaveCount(0);
	await service.getByRole('button', { name: 'Predictions at its next stops' }).click();
	await expect(page.getByRole('dialog').locator('table tbody tr')).toHaveCount(4);

	hasTime = false;
	await page.goto(path);
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	// A missing time is a state, not a link.
	await expect(service.locator('[data-slot="departure-time-missing"]')).toHaveText(
		'Not in the timetable',
	);
	await expect(service.getByRole('link', { name: 'Not in the timetable' })).toHaveCount(0);
	await page.goto('/departure/trip?provider=stm&frameMode=live&trip=T1');
	await expect(page.getByRole('heading', { level: 1, name: 'Departure' })).toBeVisible();
	await expect(page.getByRole('main').locator('table tbody tr')).toHaveCount(4);
});

const fleetDates = 'recordFrom=2026-11-04&recordTo=2026-11-10';

test('the vehicle fleet sends only the first page and marks an absent report', async ({
	page,
	request,
}) => {
	const path = `/vehicles?provider=stm&frameMode=record&${fleetDates}`;
	const response = await request.get(path);
	expect(response.ok()).toBe(true);
	const html = await response.text();
	expect(new Set(html.match(/49-3\d\d/g)).size).toBe(20);
	expect(html).not.toContain('49-346');
	await page.goto(path);
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await expect(page.locator('[data-slot="screen-answer"]')).toContainText(
		/46\s+vehicles reported on a trip on these dates\./,
	);
	const rows = page.locator('#fleet tbody tr');
	const summary = page.locator('[data-slot="fleet-summary"] [data-slot="filter-summary-count"]');
	await expect(summary).toHaveText('47 vehicles listed: 46 reported on a trip, 1 did not report.');
	await expect(page.getByRole('searchbox', { name: 'Vehicle number' })).toHaveAccessibleDescription(
		'The number painted on the vehicle.',
	);
	await expect(rows).toHaveCount(20);
	// Vehicles with a reading come first; the one that did not report is listed last.
	await expect(rows.first().locator('[data-column="days"]')).toContainText('2 of 7');
	await expect(page.locator('[data-slot="fleet-silent-line"]')).toHaveCount(0);
	await page.getByRole('button', { name: 'Show 20 more', exact: true }).click();
	await expect(rows).toHaveCount(40);
	await expect(summary).toHaveText('47 vehicles listed: 46 reported on a trip, 1 did not report.');
	await expect(rows.nth(20).getByRole('link')).toBeFocused();
	await page.getByRole('button', { name: 'Show 7 more', exact: true }).click();
	await expect(rows).toHaveCount(47);
	await expect(page.locator('[data-slot="fleet-silent-line"]')).toHaveText(
		'1 vehicle known to the feed did not report on these dates. That is not the same as out of service.',
	);
	const silent = page.getByRole('table', { name: 'Did not report on these dates' });
	await expect(silent.getByRole('link', { name: '49-300', exact: true })).toBeVisible();
	await expect(silent.locator('[data-column="days"]')).toHaveCount(0);
	await expect(silent.getByText('0', { exact: true })).toHaveCount(0);
});

for (const locale of ['en', 'fr'] as const)
	test(`${locale} fleet download keeps the vehicle ID and adds the fleet number`, async ({
		request,
	}, info) => {
		// A request check: one browser project is enough.
		test.skip(info.project.name !== 'desktop');
		const fr = locale === 'fr';
		const response = await request.get(
			`${fr ? '/fr' : ''}/vehicles/record.csv?section=fleet&provider=stm&${fleetDates}`,
		);
		expect(response.ok()).toBe(true);
		const [header, ...rows] = csvText(await response.body())
			.trimEnd()
			.split('\r\n')
			.map((line) => line.split(','));
		expect(header!.slice(0, 2)).toEqual(
			fr ? ['Identifiant du véhicule', 'Numéro de véhicule'] : ['Vehicle ID', 'Vehicle number'],
		);
		// No fleet number reads as an empty cell, never as the vehicle ID.
		expect(rows.map((row) => row.slice(0, 2))).toEqual([
			['02155a60-ef99-420b-a797-6217f8c979cf', '2204'],
			['40062', ''],
		]);
	});

test('the live fleet pages the reporting vehicles and names delay unknown', async ({ page }) => {
	const now = Date.now();
	await page.route(captureUrl, (route) =>
		route.fulfill({
			json: captureFixture(now, {
				vehicle_positions: Array.from({ length: 25 }, (_, index) =>
					captureVehicle(now, {
						id: `fleet-${index}`,
						vehicle_id: `56-${350 + index}`,
						delay: index ? 240 : null,
					}),
				),
			}),
		}),
	);
	await page.goto('/vehicles?provider=stm&frameMode=live');
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	await expect(page.locator('[data-slot="screen-answer"]')).toContainText(
		/25\s*vehicles are reporting now/,
	);
	const rows = page.locator('#vehicles-live tbody tr');
	const summary = page.locator('[data-slot="fleet-summary"] [data-slot="filter-summary-count"]');
	await expect(summary).toHaveText('25 vehicles listed: delay known for 24, unknown for 1.');
	await expect(rows).toHaveCount(20);
	await expect(rows.first().locator('[data-column="status"]')).toContainText('Delay unknown');
	await page.getByRole('button', { name: 'Show 5 more', exact: true }).click();
	await expect(rows).toHaveCount(25);
	await expect(summary).toHaveText('25 vehicles listed: delay known for 24, unknown for 1.');
});
for (const width of [390, 1440]) {
	for (const locale of ['en', 'fr']) {
		const fr = locale === 'fr';
		const prefix = fr ? '/fr' : '';
		const search = fr ? 'Numéro de véhicule' : 'Vehicle number';
		test(`${locale} at ${width}px searches the fleet and opens a citable vehicle record`, async ({
			page,
			request,
		}) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto(`${prefix}/vehicles?provider=stm&frameMode=record&${dates}`);
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			const main = page.getByRole('main');
			const table = main.getByRole('table');
			await expect(table.getByRole('rowheader')).toHaveCount(2, { timeout: 15_000 });
			await expect(main.locator('[data-slot="screen-answer"]')).toContainText(
				fr
					? /2\s+véhicules ont signalé une position pendant un trajet à ces dates\./
					: /2\s+vehicles reported on a trip on these dates\./,
			);
			await main.getByRole('searchbox', { name: search }).fill('0061');
			await expect(table.getByRole('rowheader')).toHaveCount(1);
			await expect(
				main.locator('[data-slot="fleet-summary"] [data-slot="filter-summary-count"]'),
			).toHaveText(
				fr
					? '1 véhicule dans la liste : 1 avec signalement en trajet.'
					: '1 vehicle listed: 1 reported on a trip.',
			);
			const first = table
				.getByRole('row')
				.filter({ has: page.getByRole('link', { name: '40061', exact: true }) });
			if (width === 390) {
				// The phone row: days in service as its value, the rest as one sentence.
				await expect(first).toContainText(fr ? /5 sur \d+ jours/u : /5 of \d+ days/u);
				await expect(first).toContainText(fr ? '22 trajets' : '22 trips');
			} else {
				await expect(first.locator('[data-column="days"]')).toContainText('5');
				await expect(first.locator('[data-column="trips"]')).toContainText('22');
			}
			await main.getByRole('link', { name: '40061' }).click();
			await expect(page).toHaveURL(/vehicle\/40061\?.*recordFrom=2026-11-08/);
			await expect(
				main.getByRole('heading', { name: fr ? 'Véhicule 40061' : 'Vehicle 40061' }),
			).toBeVisible();
			await expect(
				main.getByRole('article', {
					name: fr ? 'Jours et heures en service' : 'Days and hours in service',
				}),
			).toContainText(fr ? '12,5' : '12.5');
			await expect(
				main.getByRole('region', {
					name: fr ? 'Lignes et trajets effectués' : 'Lines and trips run',
				}),
			).toContainText('12');
			await expect(
				main.getByRole('article', {
					name: fr ? 'Interruptions de signalement' : 'Stopped reporting',
				}),
			).toContainText(
				fr
					? 'interruptions des signalements, environ 0,2 par heure'
					: 'times it stopped reporting, about 0.2 an hour',
			);
			const gaps = main.getByRole('article', {
				name: fr ? 'Interruptions de signalement' : 'Stopped reporting',
			});
			await expect(gaps).toContainText(
				fr ? /Plus longue\s+: 7,5\s+min le 8 nov/u : /Longest: 7.5\s+min on 8 Nov/u,
			);
			await expect(gaps).toContainText(
				fr ? '16 par 100 heures de service' : '16 per 100 hours in service',
			);
			// The same for every vehicle, so it is said once under About these figures.
			await expect(
				main.getByRole('article', { name: fr ? 'Trajets non terminés' : 'Unfinished trips' }),
			).toHaveCount(0);
			const aboutScope =
				width === 1440
					? page.getByRole('complementary', {
							name: fr ? 'À propos de ces chiffres' : 'About these figures',
						})
					: main;
			await expect(aboutScope).toContainText(
				fr
					? 'les flux en direct n’indiquent pas de façon fiable qu’un trajet se termine plus tôt'
					: 'Not tracked: the live feeds do not show reliably when a trip ends early.',
			);
			const timing = main.getByRole('article', {
				name: fr ? 'Bilan de ponctualité' : 'On-time record',
			});
			await expect(timing).toContainText(
				fr
					? /Aux mêmes dates, les lignes qu’il a assurées étaient à l’heure 71,8\s+% du temps\./u
					: 'Over the same dates, the lines it ran were on time 71.8% of the time.',
			);
			await expect(timing).toContainText(
				fr ? 'les lignes et les heures qu’on lui confie' : 'the lines and hours it is assigned to',
			);
			await expect(timing).toContainText(
				fr ? 'Trop peu de données pour conclure' : 'Too few to judge',
			);
			if (width === 390) {
				// A phone reads the week as one row per day, the bars on one scale.
				const week = main.getByRole('list', {
					name: fr ? 'Heures en service par jour' : 'Hours in service by day',
				});
				await expect(week).toContainText(fr ? '2,5' : '2.5');
				await expect(week.getByRole('listitem')).toHaveCount(7);
				await expect(week.locator('[style*="inline-size: 100%"]')).toHaveCount(5);
			} else {
				await expect(
					main.getByRole('list', { name: fr ? 'Jours en service' : 'Days in service' }),
				).toContainText(fr ? '2,5' : '2.5');
				await expect(
					main.locator(
						'[data-slot="day-strip-cell"][data-reported="true"] [style*="block-size: 100%"]',
					),
				).toHaveCount(5);
			}
			await expect(main.locator('[data-slot="screen-answer"]')).toContainText(
				fr ? '22 trajets, 5 jours en service' : '22 trips, 5 days in service',
			);
			await main.getByRole('button', { name: fr ? 'Citer' : 'Cite', exact: true }).click();
			const citation = page.getByRole('dialog', {
				name: fr ? 'Citer ce bilan' : 'Cite this record',
				exact: true,
			});
			await expect(citation).toContainText(/#punctuality/);
			await expect(citation).not.toContainText(
				/Method v|Méthode v|cleaning v|nettoyage v|capture-live-v/u,
			);
			await citation.getByRole('button', { name: fr ? 'Fermer' : 'Close', exact: true }).click();
			await main
				.getByRole('button', { name: fr ? 'Télécharger' : 'Download', exact: true })
				.click();
			const href = await page
				.getByRole('dialog')
				.getByRole('link', { name: fr ? 'Bilan de ponctualité' : 'On-time record' })
				.getAttribute('href');

			const csv = await request.get(href!);
			expect(csv.ok()).toBeTruthy();
			expect(csvText(await csv.body())).toMatch(
				fr ? /^Identifiant de la mesure,Mesure,Valeur/u : /^Measure ID,Measure,Value/u,
			);
			expect(await main.evaluate((node) => node.scrollWidth)).toBeLessThanOrEqual(width);
		});
		test(`${locale} at ${width}px keeps the live status and handles a missing report`, async ({
			page,
		}) => {
			await page.setViewportSize({ width, height: 900 });
			const now = Date.now();
			let editionDate = '';
			await page.route(/\/api\/schedule-map\?/, (route) =>
				route.fulfill({
					json: {
						schedule: {
							date: editionDate,
							route_shapes: {
								80: [
									{
										dir: 1,
										headsign: 'Parc',
										shape: {
											type: 'LineString',
											coordinates: [
												[-73.601, 45.499],
												[-73.6, 45.5],
												[-73.599, 45.501],
											],
										},
									},
								],
							},
						},
					},
				}),
			);
			await page.route(/\/api\/schedule-edition\?city=stm$/, async (route) => {
				const response = await route.fetch();
				const { schedule } = await response.json();
				editionDate = schedule.date;
				const routes = schedule.routes.filter(({ id }: { id: string }) => id !== '80');
				routes.push({ id: '80', short: '80', type: 3 });
				await route.fulfill({
					response,
					json: {
						schedule: {
							...schedule,
							routes,
							route_directions: {
								...schedule.route_directions,
								80: [{ dir: 1, headsign: 'Parc', stops: [{ id: 'S1', seq: 1 }] }],
							},
						},
					},
				});
			});
			await page.route(captureUrl, (route) =>
				route.fulfill({
					json: captureFixture(now, {
						vehicle_positions: [captureVehicle(now, { route_id: '80' })],
					}),
				}),
			);
			await page.goto(`${prefix}/vehicles?provider=stm&frameMode=live&${dates}`);
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			const main = page.getByRole('main');
			await main.getByRole('searchbox', { name: search }).fill('0061');
			await expect(main.getByRole('row', { name: /40061.*Parc/ })).toBeVisible();
			await main.getByRole('link', { name: '40061' }).click();
			const answer = main.locator('[data-slot="screen-answer"]');
			await expect(answer).toContainText(fr ? 'À l’heure' : 'On time');
			await expect(answer).toContainText(
				fr
					? '4 min après l’horaire, sur la ligne 80 vers Parc'
					: '4 min behind the timetable, on line 80 toward Parc',
			);
			await expect(main.locator('[data-slot="vehicle-map-preview"]')).toBeVisible();

			await expect(
				main.getByRole('button', {
					name: fr ? 'Prévisions à ses prochains arrêts' : 'Predictions at its next stops',
				}),
			).toBeVisible();
			if (width === 1440) {
				await page.evaluate(() => document.fonts.ready);
				const service = main.getByRole('article', {
					name: fr ? 'Son service en cours' : 'What it is running',
				});
				const rows = service
					.locator('[data-slot="fact-list"]')
					.first()
					.locator('[data-slot="fact-row"]');
				const heights = await rows.evaluateAll((items) =>
					items.map((item) => Math.round(item.getBoundingClientRect().height)),
				);
				expect(heights).toHaveLength(6);
				expect(heights.every((height) => height >= 44)).toBe(true);
				const line = rows.first();
				const rowBox = (await line.boundingBox())!;
				const linkBox = (await line.getByRole('link').boundingBox())!;
				expect(linkBox.x + linkBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);
			}
			await expect(
				main.getByRole('link', {
					name: fr ? 'Voir sur la carte' : 'Show on the map',
				}),
			).toHaveAttribute('href', /\/map\?.*\bselectedVehicle=40061\b/);
			await expect(main.getByText(fr ? 'Peu de places' : 'Few seats')).toBeVisible();
			await expect(
				main.getByRole('link', {
					name: fr
						? 'Bilan de ce véhicule pour les dates choisies'
						: 'This vehicle’s record for the chosen dates',
				}),
			).toHaveAttribute('href', /frameMode=record.*recordFrom=2026-11-08.*recordTo=2026-11-14/);
			await page.goto(`${prefix}/vehicle/40062?provider=stm&frameMode=live&${dates}`);
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			await expect(
				main.getByText(fr ? 'Ne se signale pas en ce moment.' : 'Not reporting now.'),
			).toBeVisible();
			// One card says when the record last saw it, and on which line.
			const lastSeen = main.getByRole('article', { name: fr ? 'Au bilan' : 'In the record' });
			await expect(lastSeen).toContainText(
				fr
					? /Vu pour la dernière fois au bilan le 12 nov\.? 2026, sur la ligne 80\./u
					: /Last seen in the record on 12 Nov 2026, on line 80\./u,
			);
			await expect(
				lastSeen.getByRole('link', {
					name: fr ? 'Le bilan de ce véhicule' : 'This vehicle’s record',
				}),
			).toHaveAttribute('href', /frameMode=record/);
			if (width === 1440) {
				await expect(main.getByRole('article')).toHaveCount(1);
				await expect(
					page
						.getByRole('complementary', {
							name: fr ? 'À propos des chiffres en direct' : 'About live figures',
						})
						.getByRole('article'),
				).toHaveCount(1);
			} else {
				await expect(main.getByRole('article')).toHaveCount(2);
			}
		});
	}
}

test('the fleet names untracked data and vehicle sections stream independently', async ({
	page,
	request,
}) => {
	await page.goto('/vehicles?provider=stm&recordFrom=2026-11-10&recordTo=2026-11-16');
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	await expect(
		page.getByText(/’s feed does not give stable vehicle numbers, so vehicles are not tracked\./u),
	).toBeVisible();
	const response = await page.goto(
		'/vehicle/40061?provider=stm&recordFrom=2026-11-09&recordTo=2026-11-15',
		{ waitUntil: 'commit' },
	);
	expect(response?.headers()['cache-control']).toBe('no-store, no-transform');
	await expect(page.getByRole('article', { name: 'Days and hours in service' })).toContainText(
		'12.5',
	);
	const lines = page.getByRole('region', { name: 'Lines and trips run' });
	await expect(page.locator('[data-slot="record-patience"]')).toContainText(
		'Still calculating the record',
	);
	const port = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
	expect((await request.post(`http://127.0.0.1:${port}/__overview/release`)).status()).toBe(204);
	await expect(lines).toContainText('12');
});

test('vehicle Record renders five cards before any reading completes', async ({
	page,
	request,
}) => {
	const port = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
	const fixture = 'steady:stm:2026-11-06:2026-11-12';
	const endpoint = (action: string) =>
		`http://127.0.0.1:${port}/__overview/${action}?fixture=${encodeURIComponent(fixture)}`;
	await request.post(endpoint('hold'));
	// The page's Record questions carry this test's hold, so none of them answers yet.
	await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
	try {
		await page.goto('/vehicle/40061?provider=stm&recordFrom=2026-11-06&recordTo=2026-11-12', {
			waitUntil: 'commit',
		});
		const main = page.getByRole('main');
		await expect(
			main.locator(':is([data-slot="record-card"], [data-slot="about-figures"])'),
		).toHaveCount(5);
		await expect(
			main.getByRole('article', { name: 'On-time record' }).locator('[data-waiting-shape="bands"]'),
		).toBeVisible();
	} finally {
		await request.post(endpoint('release'));
	}
	await expect(
		page.getByRole('article', { name: 'Day by day' }).locator('[data-slot="day-strip-cell"]'),
	).toHaveCount(7);
});

test('a vehicle without reports has a state in both languages', async ({ page }) => {
	for (const lang of ['en', 'fr']) {
		await page.goto(
			`${lang === 'fr' ? '/fr' : ''}/vehicle/1?provider=octranspo&frameMode=record&${dates}`,
		);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		const answer = page.locator('[data-slot="screen-answer"]');
		await expect(answer).toContainText(
			lang === 'fr' ? 'Aucun signalement à ces dates.' : 'Did not report on these dates.',
		);
		await expect(answer.locator('[data-record-state="not_reporting"]')).toBeVisible();
		await expect(answer).not.toContainText(/\b0\b/);
	}
});

for (const locale of ['en', 'fr'] as const) {
	const fr = locale === 'fr';
	const prefix = fr ? '/fr' : '';
	test(`${locale} Vehicle says the days with no report as its day strip counts them`, async ({
		page,
	}) => {
		// Fable final review MUST 4: "5 of 7" and two measured days with no row.
		await page.goto(`${prefix}/vehicle/2101?provider=octranspo&frameMode=record&${dates}`);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		const answer = page.locator('[data-slot="screen-answer"]');
		await expect(answer).toContainText(fr ? '5 sur 7' : '5 of 7');
		await expect(answer).toContainText(
			fr
				? 'Les 2 autres jours, il n’a transmis aucun signalement.'
				: 'On the other 2 days it did not report.',
		);
		await expect(answer).not.toContainText(fr ? 'Le jour restant' : 'On the other day ');
		const days = page.getByRole('article', { name: fr ? 'Jour par jour' : 'Day by day' });
		// Two days with no report in the strip, and the strip's own note about them.
		await expect(days.getByText('◇', { exact: true }).filter({ visible: true })).toHaveCount(3);
	});
	test(`${locale} Vehicle distinguishes an unpublished day from a measured day without a report`, async ({
		page,
	}) => {
		await page.goto(`${prefix}/vehicle/40064?provider=stm&frameMode=record&${dates}`);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		const answer = page.locator('[data-slot="screen-answer"]');
		await expect(answer).toContainText(fr ? '6 sur 6' : '6 of 6');
		await expect(answer).toContainText(fr ? 'jours mesurés' : 'measured days');
		await expect(answer).not.toContainText(fr ? 'Le jour restant' : 'On the other day');
		await expect(
			page.getByRole('article', { name: fr ? 'Jour par jour' : 'Day by day' }),
		).toContainText(fr ? '6 sur 6 jours mesurés en service' : '6 of 6 measured days in service');
		await expect(
			page.getByRole('article', {
				name: fr ? 'Interruptions de signalement' : 'Stopped reporting',
			}),
		).toContainText(fr ? 'environ 1,3 par heure' : 'about 1.3 an hour');
		await page.goto(`${prefix}/vehicle/40065?provider=stm&frameMode=record&${dates}`);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await expect(answer).toContainText(fr ? '5 sur 6' : '5 of 6');
		await expect(answer).toContainText(fr ? 'Le jour restant' : 'On the other day');
		const days = page.getByRole('article', { name: fr ? 'Jour par jour' : 'Day by day' });
		await expect(days.locator('[data-slot="day-strip-cell"][data-reported="false"]')).toContainText(
			fr ? 'Non mesuré' : 'Not measured',
		);
		await expect(days.getByText('◇', { exact: true }).filter({ visible: true })).toHaveCount(2);
		await page.goto(`${prefix}/vehicle/40067?provider=stm&frameMode=record&${dates}`);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await expect(answer).toContainText(
			fr ? 'Aucun signalement les jours mesurés.' : 'Did not report on the measured days.',
		);
	});

	test(`${locale} Vehicle busy answer shows the shared pending line`, async ({ page }) => {
		await page.goto(`${prefix}/vehicle/40066?provider=stm&frameMode=record&${dates}`);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await expect(page.locator('[data-slot="screen-answer"]')).toHaveText(
			fr
				? 'En attente. Cette carte redemande dans quelques secondes.'
				: 'Waiting for a turn. This card asks again in a few seconds.',
		);
		await expect(page.locator('[data-slot="record-patience"]')).toHaveCount(1);
		await expect(page.locator('[data-slot="record-patience"]')).toContainText(
			fr ? 'Le calcul du bilan' : 'Still calculating the record',
		);
	});

	test(`${locale} narrow vehicle fleet tables keep name, value and 44px links clear at 320 and 390px`, async ({
		page,
	}) => {
		const now = Date.now();
		await page.route(captureUrl, (route) =>
			route.fulfill({
				json: captureFixture(now, {
					vehicle_positions: [
						captureVehicle(now, { id: 'narrow-1', vehicle_id: '56-350', delay: null }),
						captureVehicle(now, { id: 'narrow-2', vehicle_id: '56-351', delay: 240 }),
					],
				}),
			}),
		);
		const modes = [
			{
				label: 'record',
				url: `${prefix}/vehicles?provider=stm&frameMode=record&${fleetDates}`,
				table: '#fleet table',
			},
			{
				label: 'live',
				url: `${prefix}/vehicles?provider=stm&frameMode=live`,
				table: '#vehicles-live table',
			},
		] as const;

		for (const item of modes) {
			for (const width of [320, 390]) {
				await page.setViewportSize({ width, height: 900 });
				await page.goto(item.url);
				await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
				const table = page.locator(item.table);
				await expect(table.locator('tbody tr').first()).toBeVisible();
				await page.evaluate(() => document.fonts.ready);

				const check = await table.evaluate((tableEl) => {
					const rows = [...tableEl.querySelectorAll('tbody tr')].slice(0, 6);
					let minPrimaryWidth = Infinity;
					let minLinkHeight = Infinity;
					let labelOverlapsValue = false;
					for (const row of rows) {
						const primary = row.querySelector<HTMLElement>('[data-row-position="primary"]');
						const value = row.querySelector<HTMLElement>('[data-row-position="value"]');
						const link = row.querySelector<HTMLElement>('a.name-cell');
						const name = row.querySelector<HTMLElement>('.name-label');
						if (primary)
							minPrimaryWidth = Math.min(minPrimaryWidth, primary.getBoundingClientRect().width);
						if (link) minLinkHeight = Math.min(minLinkHeight, link.getBoundingClientRect().height);
						if (name && value) {
							const nr = name.getBoundingClientRect();
							const vr = value.getBoundingClientRect();
							if (nr.right > vr.left + 1 && nr.top < vr.bottom - 1 && nr.bottom > vr.top + 1) {
								labelOverlapsValue = true;
							}
						}
					}
					return {
						rowCount: rows.length,
						pageOverflow:
							document.documentElement.scrollWidth - document.documentElement.clientWidth,
						minPrimaryWidth: Math.round(minPrimaryWidth),
						minLinkHeight: Math.round(minLinkHeight),
						labelOverlapsValue,
					};
				});
				expect(check.rowCount, `${locale} ${item.label} ${width}px rows`).toBeGreaterThan(0);
				expect(
					check.pageOverflow,
					`${locale} ${item.label} ${width}px overflow`,
				).toBeLessThanOrEqual(0);
				expect(
					check.minPrimaryWidth,
					`${locale} ${item.label} ${width}px name track`,
				).toBeGreaterThanOrEqual(100);
				expect(
					check.minLinkHeight,
					`${locale} ${item.label} ${width}px link height`,
				).toBeGreaterThanOrEqual(44);
				expect(
					check.labelOverlapsValue,
					`${locale} ${item.label} ${width}px label/value overlap`,
				).toBe(false);
				const tablePrefix = defined(item.table.split(' ')[0], 'the table name');
				const defects = (await textDefects(page)).filter(
					({ kind, selector }) => kind === 'broken-word' && selector.startsWith(tablePrefix),
				);
				expect(defects, `${locale} ${item.label} ${width}px broken words`).toEqual([]);
			}
		}
	});
}
