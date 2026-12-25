import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

test.use({ bypassCSP: true });
test.beforeEach(async ({ page }, info) => {
	test.skip(!['phone', 'desktop'].includes(info.project.name), 'one phone and one desktop width');
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

const data = `http://127.0.0.1:${process.env.TRANSIT_E2E_DATA_PORT ?? '4318'}`;
const dates = 'recordFrom=2026-11-08&recordTo=2026-11-14';
const errorPage = (page: Page) => page.locator('[data-slot="error-page"]');
/** Where the title and the answer stand: they stay there when the page fills in. */
const places = (page: Page) =>
	page.evaluate(() =>
		['h1', '[data-slot="screen-answer"]'].map((selector) => {
			const { x, y } = document.querySelector(selector)!.getBoundingClientRect();
			return [Math.round(x), Math.round(y)];
		}),
	);
const waitingState = (page: Page) =>
	page.getByRole('main').locator('[data-slot="record-pending-words"]').first();
const noindex = (page: Page) => page.locator('meta[name="robots"][content="noindex"]');

/** A city whose timetable the web server has never read: its first reading is held or refused. */
async function coldCity(page: Page, answer: 'held' | 'refused') {
	const city: string = await (
		await page.request.post(`${data}/__cold-city`, { failOnStatusCode: true })
	).json();
	const fixture = `schedule:${randomUUID()}${answer === 'refused' ? ':refused' : ''}`;
	const hold = new URLSearchParams({ fixture });
	// A refused reading is answered at once, so it leaves nothing held behind.
	if (answer === 'held')
		await page.request.post(`${data}/__overview/hold?${hold}`, { failOnStatusCode: true });
	const headers = {
		'x-transit-fixture-scope': 'cold-city',
		'x-transit-fixture-schedule-hold': fixture,
	};
	await page.setExtraHTTPHeaders(headers);
	return {
		city,
		headers,
		release: () => page.request.post(`${data}/__overview/release?${hold}`),
	};
}

/** What the page asks again, listened to before it opens: its first ask can come at any time. */
function listenToAsks(page: Page) {
	const asked: string[] = [];
	page.on('request', (request) => {
		const url = new URL(request.url());
		if (url.pathname === '/api/record-recovery') asked.push(url.searchParams.get('readings') ?? '');
	});
	return asked;
}
/**
 * Jumps the page's clock until it has asked so many times. The page sets its next timer only once it
 * has read the last answer, so a jump that comes too early is made again.
 */
const jumpToAsk = (page: Page, asked: string[], times: number, step: number) =>
	expect
		.poll(async () => {
			if (asked.length < times) await page.clock.fastForward(step);
			return asked.length;
		})
		.toBeGreaterThanOrEqual(times);
/** The screen's usual steps: about 5 s after the first answer, then 15 s. */
const steps = [5_001, 15_001] as const;

const subjects = [
	{
		path: '/lines/24',
		waiting: ['Line 24', 'Ligne 24'],
		arrived: 'Sherbrooke',
		content: '#punctuality',
	},
	{
		path: '/stop/S1',
		waiting: ['Stop S1', 'Arrêt S1'],
		arrived: null,
		content: '#punctuality',
	},
] as const;

for (const locale of ['en', 'fr'] as const) {
	const fr = locale === 'fr';
	const prefix = fr ? '/fr' : '';
	for (const { path, waiting, arrived, content } of subjects) {
		test(`${locale} ${path} opens before its city's timetable arrives, then fills in`, async ({
			page,
		}) => {
			const pageErrors: Error[] = [];
			page.on('pageerror', (error) => pageErrors.push(error));
			const cold = await coldCity(page, 'held');
			const heading = page.getByRole('heading', { level: 1 });
			let before: number[][];
			try {
				const response = await page.goto(
					`${prefix}${path}?provider=${cold.city}&frameMode=record&${dates}`,
					{ waitUntil: 'commit' },
				);
				expect(response?.status()).toBe(200);
				await expect(heading).toHaveText(waiting[fr ? 1 : 0]);
				await expect(page).toHaveTitle(new RegExp(waiting[fr ? 1 : 0]));
				await expect(waitingState(page)).toBeVisible();
				await expect(noindex(page)).toHaveCount(0);
				await expect(errorPage(page)).toHaveCount(0);
				await expect(page.locator('html[data-hydrated]')).toBeAttached();
				await page.evaluate(() => document.fonts.ready);
				before = await places(page);
			} finally {
				await cold.release();
			}
			await expect(page.locator(content).first()).toBeVisible();
			if (arrived) await expect(heading).toContainText(arrived);
			else await expect(heading).not.toHaveText(waiting[fr ? 1 : 0]);
			expect(await places(page)).toEqual(before);
			await expect(noindex(page)).toHaveCount(0);
			await expect(errorPage(page)).toHaveCount(0);
			expect(pageErrors).toEqual([]);
		});
	}

	const departure = fr ? /^Ligne 24, départ de 7\sh/u : 'Line 24, 07:00 departure';
	const vehicle = fr ? /^Véhicule/ : /^Vehicle/;
	for (const [path, mode, title, card] of [
		['/departure/24-0-0700', 'record', departure, fr ? 'Arrêt par arrêt' : 'Stop by stop'],
		[
			'/departure/24-0-0700',
			'live',
			departure,
			fr ? 'Prévisions communiquées' : 'Reported predictions',
		],
		[
			'/vehicle/40067',
			'record',
			vehicle,
			fr ? 'Interruptions de signalement' : 'Stopped reporting',
		],
		['/vehicle/99999', 'live', vehicle, fr ? 'Au bilan' : 'In the record'],
	] as const) {
		test(`${locale} ${path} (${mode}) opens before the Record says it exists, then fills in`, async ({
			page,
		}) => {
			const pageErrors: Error[] = [];
			page.on('pageerror', (error) => pageErrors.push(error));
			const fixture = `detail:${randomUUID()}:identity`;
			const hold = new URLSearchParams({ fixture });
			await page.request.post(`${data}/__overview/hold?${hold}`, { failOnStatusCode: true });
			await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
			const heading = page.getByRole('heading', { level: 1 });
			let before: number[][];
			try {
				const response = await page.goto(
					`${prefix}${path}?provider=stm&frameMode=${mode}&${dates}`,
					{ waitUntil: 'commit' },
				);
				expect(response?.status()).toBe(200);
				// Nothing between the server and the reader may hold the first byte back.
				expect(response?.headers()['cache-control']).toBe('no-store, no-transform');
				await expect(heading).toHaveText(title);
				await expect(waitingState(page)).toBeVisible();
				await expect(noindex(page)).toHaveCount(0);
				await expect(errorPage(page)).toHaveCount(0);
				await expect(page.locator('html[data-hydrated]')).toBeAttached();
				await page.evaluate(() => document.fonts.ready);
				before = await places(page);
			} finally {
				await page.request.post(`${data}/__overview/release?${hold}`);
			}
			await expect(page.getByRole('article', { name: card })).toBeVisible();
			// A vehicle's subtitle grows when its usual line is known, on a warm server too, so only its
			// title is compared.
			const compared = path.startsWith('/vehicle/') ? 1 : 2;
			expect((await places(page)).slice(0, compared)).toEqual(before.slice(0, compared));
			await expect(noindex(page)).toHaveCount(0);
			await expect(errorPage(page)).toHaveCount(0);
			expect(pageErrors).toEqual([]);
		});
	}

	test(`${locale} a trip waits for late live feeds and says so in place`, async ({ page }) => {
		const asked = listenToAsks(page);
		await page.clock.install();
		const response = await page.goto(`${prefix}/trip/unavailable-trip?provider=stm`);
		expect(response?.status()).toBe(200);
		expect(response?.headers()['cache-control']).toBe('no-store, no-transform');
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		const heading = page.getByRole('heading', { level: 1 });
		const name = fr ? 'Trajet unavailable-trip' : 'Trip unavailable-trip';
		await expect(heading).toHaveText(name);
		await expect(page).toHaveTitle(new RegExp(`^${name}`));
		for (const [index, step] of steps.entries()) await jumpToAsk(page, asked, index + 1, step);
		await expect(
			page.getByText(
				fr
					? 'Ce trajet n’a pas pu être chargé pour le moment.'
					: 'This trip could not be loaded right now.',
			),
		).toBeVisible();
		await expect(page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' })).toHaveCount(1);
		// A Live page never blames the record.
		await expect(
			page.getByText(
				fr
					? 'Les signalements en direct sont temporairement indisponibles.'
					: 'Live reports are temporarily unavailable.',
			),
		).toBeVisible();
		expect(asked).toEqual(['identity', 'identity']);
		await expect(errorPage(page)).toHaveCount(0);
		await expect(page.locator('meta[name="robots"]')).toHaveCount(1);
	});

	test(`${locale} a trip whose live feed is hours late says so without asking again`, async ({
		page,
	}) => {
		const asked = listenToAsks(page);
		await page.goto(`${prefix}/trip/hours-late-trip?provider=stm`);
		await expect(
			page.getByText(
				fr
					? 'Ce trajet n’a pas pu être chargé pour le moment.'
					: 'This trip could not be loaded right now.',
			),
		).toBeVisible();
		await expect(page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' })).toHaveCount(1);
		await expect(errorPage(page)).toHaveCount(0);
		expect(asked).toEqual([]);
	});

	const lost = fr ? 'a 502 page' : 'no connection';
	test(`${locale} a page that cannot be loaded again says so in place: ${lost}`, async ({
		page,
	}) => {
		const cold = await coldCity(page, 'held');
		try {
			await page.goto(`${prefix}/lines/24?provider=${cold.city}&frameMode=record&${dates}`, {
				waitUntil: 'commit',
			});
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			await page.route('**/__data.json*', (route) =>
				fr
					? route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })
					: route.abort('internetdisconnected'),
			);
		} finally {
			await cold.release();
		}
		await expect(
			page.getByText(
				fr
					? 'Cette ligne n’a pas pu être chargée pour le moment.'
					: 'This line could not be loaded right now.',
			),
		).toBeVisible();
		await expect(page.getByRole('heading', { level: 1 })).toHaveText(fr ? 'Ligne 24' : 'Line 24');
		// Nothing is on its way any more, so nothing looks as if it were.
		await expect(
			page.getByRole('main').locator('[data-slot="skeleton"]').filter({ visible: true }),
		).toHaveCount(0);
		await expect(errorPage(page)).toHaveCount(0);
		await expect(noindex(page)).toHaveCount(1);

		await page.unroute('**/__data.json*');
		await page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' }).click();
		await expect(page.locator('#punctuality')).toBeVisible();
		await expect(errorPage(page)).toHaveCount(0);
		await expect(noindex(page)).toHaveCount(0);
	});

	test(`${locale} an old departure address moves only once the new one can be loaded`, async ({
		page,
	}) => {
		const fixture = `detail:${randomUUID()}:identity`;
		const hold = new URLSearchParams({ fixture });
		await page.request.post(`${data}/__overview/hold?${hold}`, { failOnStatusCode: true });
		await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
		const old = `${prefix}/departure/${encodeURIComponent('["24",0,"07:00:00"]')}`;
		const current = `${prefix}/departure/24-0-0700`;
		const at = () => new URL(page.url()).pathname;
		const loads: string[] = [];
		page.on('request', (request) => {
			const { pathname } = new URL(request.url());
			if (pathname.endsWith('/__data.json')) loads.push(decodeURIComponent(pathname));
		});

		try {
			const response = await page.goto(`${old}?provider=stm&frameMode=record&${dates}`, {
				waitUntil: 'commit',
			});
			expect(response?.status()).toBe(200);
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			await page.route(`**${current}/__data.json*`, (route) => route.abort('internetdisconnected'));
		} finally {
			await page.request.post(`${data}/__overview/release?${hold}`);
		}
		await expect(
			page.getByText(
				fr
					? 'Ce départ n’a pas pu être chargé pour le moment.'
					: 'This departure could not be loaded right now.',
			),
		).toBeVisible();
		await expect(errorPage(page)).toHaveCount(0);
		expect(decodeURIComponent(at())).toBe(decodeURIComponent(old));
		loads.length = 0;
		await page.unroute(`**${current}/__data.json*`);
		await page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' }).click();
		await expect(
			page.getByRole('article', { name: fr ? 'Arrêt par arrêt' : 'Stop by stop' }),
		).toBeVisible();
		await expect.poll(at).toBe(current);
		// SvelteKit used the checked answers: nothing was asked a second time without a check.
		expect(loads).toEqual([old, current].map((path) => `${decodeURIComponent(path)}/__data.json`));
		await expect(errorPage(page)).toHaveCount(0);
	});

	for (const refused of [false, true]) {
		const when = refused ? 'once the visitor asks, when it was opened a moment ago' : 'by itself';
		test(`${locale} a newer version opens the page an old address leads to as a document ${when}`, async ({
			page,
		}) => {
			const fixture = `detail:${randomUUID()}:identity`;
			const hold = new URLSearchParams({ fixture });
			await page.request.post(`${data}/__overview/hold?${hold}`, { failOnStatusCode: true });
			await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
			const current = `${prefix}/departure/24-0-0700`;
			const documents: string[] = [];
			let entries: number;
			page.on('request', (request) => {
				if (request.resourceType() === 'document') documents.push(new URL(request.url()).pathname);
			});
			await page.route('**/__data.json*', async (route) => {
				const response = await route.fetch();
				const headers = { ...response.headers(), 'x-sveltekit-version': 'new-deployment' };
				await route.fulfill({ response, headers });
			});
			try {
				const old = encodeURIComponent('["24",0,"07:00:00"]');
				await page.goto(`${prefix}/departure/${old}?provider=stm&frameMode=record&${dates}`, {
					waitUntil: 'commit',
				});
				await expect(page.locator('html[data-hydrated]')).toBeAttached();
				await page.evaluate(() => Object.assign(window, { oldTab: true }));
				if (refused)
					await page.evaluate(
						([path]) =>
							sessionStorage.setItem(
								'transit:version-reload',
								JSON.stringify({
									url: new URL(path + location.search, location.href),
									at: Date.now(),
								}),
							),
						[current],
					);
				entries = await page.evaluate(() => history.length);
				documents.length = 0;
			} finally {
				await page.request.post(`${data}/__overview/release?${hold}`);
			}
			if (refused) {
				const again = page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' });
				await expect(again).toBeVisible();
				await expect(
					page.getByText(
						fr
							? 'Ce départ n’a pas pu être chargé pour le moment.'
							: 'This departure could not be loaded right now.',
					),
				).toBeVisible();
				expect(documents).toEqual([]);
				await again.click();
			}
			await expect.poll(() => documents).toEqual([current]);
			await expect(
				page.getByRole('article', { name: fr ? 'Arrêt par arrêt' : 'Stop by stop' }),
			).toBeVisible();
			expect(new URL(page.url()).pathname).toBe(current);
			expect(await page.evaluate(() => 'oldTab' in window)).toBe(false);
			// The old address is replaced: Back leads where the visitor came from.
			expect(await page.evaluate(() => history.length)).toBe(entries);
			await expect(errorPage(page)).toHaveCount(0);
			expect(documents).toEqual([current]);
		});
	}

	test(`${locale} a trip opens its vehicle only once that page can be loaded`, async ({ page }) => {
		const asked = listenToAsks(page);
		await page.clock.install();
		const vehicle = `${prefix}/vehicle/40067`;
		// The feeds find the trip on a later ask, and its address then leads to the vehicle.
		await page.route('**/api/record-recovery*', (route) =>
			route.fulfill({
				json: { identity: { kind: 'answer', answer: { state: 'available', refresh: true } } },
			}),
		);
		await page.route('**/trip/unavailable-trip/__data.json*', (route) =>
			route.fulfill({
				json: {
					type: 'redirect',
					status: 307,
					location: `${vehicle}?provider=stm&frameMode=record&${dates}`,
				},
			}),
		);
		await page.route(`**${vehicle}/__data.json*`, (route) =>
			route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' }),
		);
		await page.goto(`${prefix}/trip/unavailable-trip?provider=stm`);
		await expect(page.locator('html[data-hydrated]')).toBeAttached();
		await jumpToAsk(page, asked, 1, steps[0]);
		await expect(
			page.getByText(
				fr
					? 'Ce trajet n’a pas pu être chargé pour le moment.'
					: 'This trip could not be loaded right now.',
			),
		).toBeVisible();
		await expect(errorPage(page)).toHaveCount(0);

		await page.unroute(`**${vehicle}/__data.json*`);
		await page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' }).click();
		await expect(page.getByRole('heading', { level: 1 })).toHaveText(fr ? /^Véhicule/ : /^Vehicle/);
		expect(new URL(page.url()).pathname).toBe(vehicle);
		await expect(errorPage(page)).toHaveCount(0);
	});

	test(`${locale} without scripts the page says it could not load, with a way to ask again`, async ({
		page,
	}) => {
		const cold = await coldCity(page, 'refused');
		const address = `${prefix}/lines/unknown-entity?provider=${cold.city}&frameMode=record&${dates}`;
		// Chromium keeps <noscript> closed even with scripts turned off by the test, so read what is sent.
		const response = await page.request.get(address, { headers: cold.headers });
		expect(response.status()).toBe(200);
		const [, plain] = (await response.text()).match(/<noscript>(<p>.*?<\/p>)<\/noscript>/s) ?? [];
		expect(plain).toContain(
			fr
				? 'Cette ligne n’a pas pu être chargée pour le moment.'
				: 'This line could not be loaded right now.',
		);
		expect(plain).toContain(`href="${address.replaceAll('&', '&amp;')}"`);
		expect(plain).toContain(fr ? 'Réessayer' : 'Try again');
	});

	test(`${locale} a line the Record holds is drawn even when its timetable never comes`, async ({
		page,
	}) => {
		const cold = await coldCity(page, 'refused');
		const response = await page.goto(
			`${prefix}/lines/24?provider=${cold.city}&frameMode=record&${dates}`,
		);
		expect(response?.status()).toBe(200);
		await expect(page.locator('#punctuality')).toBeVisible();
		await expect(page.getByRole('heading', { level: 1 })).toHaveText(fr ? 'Ligne 24' : 'Line 24');
		await expect(noindex(page)).toHaveCount(0);
		await expect(errorPage(page)).toHaveCount(0);
	});

	for (const [path, heading, sentence] of [
		[
			'/lines/unknown-entity',
			fr ? 'Ligne unknown-entity' : 'Line unknown-entity',
			fr
				? 'Cette ligne n’a pas pu être chargée pour le moment.'
				: 'This line could not be loaded right now.',
		],
		[
			'/stop/57135',
			fr ? 'Arrêt 57135' : 'Stop 57135',
			fr
				? 'Cet arrêt n’a pas pu être chargé pour le moment.'
				: 'This stop could not be loaded right now.',
		],
	] as const) {
		test(`${locale} ${path} says so in place when no answer comes, with one Try again`, async ({
			page,
		}) => {
			const cold = await coldCity(page, 'refused');
			const asked = listenToAsks(page);
			await page.clock.install();
			const response = await page.goto(
				`${prefix}${path}?provider=${cold.city}&frameMode=record&${dates}`,
			);
			expect(response?.status()).toBe(200);
			await expect(page.locator('html[data-hydrated]')).toBeAttached();
			await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
			await expect(page.getByRole('main').locator('[data-record-busy]')).toBeVisible();

			for (const [index, step] of steps.entries()) {
				await expect(page.getByText(sentence)).toHaveCount(0);
				await jumpToAsk(page, asked, index + 1, step);
			}
			await expect(page.getByText(sentence)).toBeVisible();
			const retry = page.getByRole('button', { name: fr ? 'Réessayer' : 'Try again' });
			await expect(retry).toHaveCount(1);
			await expect(page.getByRole('heading', { level: 1 })).toHaveText(heading);
			await expect(errorPage(page)).toHaveCount(0);
			await expect(noindex(page)).toHaveCount(1);
			expect(asked).toEqual(['identity', 'identity']);

			await retry.click();
			await expect.poll(() => asked.length).toBe(3);
			await expect(errorPage(page)).toHaveCount(0);
		});
	}
}
