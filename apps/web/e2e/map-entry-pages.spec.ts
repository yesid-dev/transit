import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { mapEntryCopy } from '../src/lib/features/mapEntry/mapEntry.copy';
import { PUBLISHED_LOCALES } from '../src/lib/i18n/config';
import { localizeHref } from '../src/lib/i18n/routing';
import { captureFixture, captureUrl, captureVehicle, installStopCapture } from './capture-fixture';

test.use({ bypassCSP: true });
test.beforeEach(async ({ browserName, page }, info) => {
	test.skip(browserName !== 'chromium' || info.project.name !== 'desktop');
	await page.route(/^https?:\/\/(?!127\.0\.0\.1[:/])/, (route) => route.abort());
});

const at = Date.parse('2026-11-25T13:12:00Z');
const controls = {
	recordFrom: '2026-11-08',
	recordTo: '2026-11-14',
	day_type: 'weekday',
	time_band: 'morning',
};
const line24 = { number: '24', label: '24' };
const nothing = { rings: 0, dots: 0, routes: 0, late: 0 };
/** Each page with a card: what it says once it has a reading, what it opens, and what it draws. */
const cards = [
	{
		path: '/stop/S1',
		view: 'record',
		fact: ['15.0% of arrivals here were late', '15,0 % des passages ici étaient en retard'],
		opens: { mapLayer: 'stops', focus: 'stop:S1' },
		draws: { ...nothing, rings: 1 },
	},
	{
		path: '/stop/S1',
		view: 'live',
		fact: ['Next: line 24 in 5 min', 'Prochain véhicule : ligne 24 dans 5 min'],
		opens: { focus: 'stop:S1' },
		draws: { ...nothing, rings: 1 },
	},
	{
		path: '/lines/24',
		view: 'record',
		fact: ['Most late arrivals: 12.0% at B9 Atwater', 'Le plus de retards : 12,0 % à B9 Atwater'],
		opens: { mapLayer: 'stops', recordLine: '24' },
		// Its stops as dots, outlined, and the latest one ringed.
		draws: { ...nothing, rings: 1, dots: 2 },
	},
	{
		path: '/lines/24',
		view: 'live',
		fact: [
			'Furthest behind: 8.5 min, next stop B9 Atwater',
			'Plus en retard : 8,5 min, prochain arrêt B9 Atwater',
		],
		opens: { line: '24' },
		draws: { ...nothing, routes: 2, late: 1 },
	},
	{
		path: '/departure/24-0-0700',
		view: 'live',
		fact: null,
		opens: { line: '24' },
		draws: { ...nothing, routes: 2 },
	},
] as const;

/** Every capture has one late vehicle of line 24. The returned call brings the next capture. */
async function installLateVehicle(page: Page) {
	const refresh = await installStopCapture(page, 'stm', 'S1', at);
	await page.route(captureUrl, async (route) => {
		const now = await page.evaluate(() => Date.now());
		const vehicle_positions = [captureVehicle(now, { delay: 510, stop_id: '52095' })];
		await route.fulfill({ json: captureFixture(now, { vehicle_positions }) });
	});
	return refresh;
}

async function settled(page: Page) {
	await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
	await expect(page.locator('[data-slot="screen-answer"] [data-slot="answer-lead"]')).toBeVisible();
}

/**
 * The box of the one node a selector matches, found and measured in one step. `boundingBox()` takes
 * two, so a page that draws in between can take away the node it found.
 */
async function boxOf(page: Page, selector = '[data-slot="map-entry"]') {
	const [found, ...others] = await page.evaluate(
		(selector) =>
			[...document.querySelectorAll(selector)].map((node) => {
				const { x, y, width, height } = node.getBoundingClientRect();
				const drawn =
					node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible';
				return { box: { x, y, width, height }, drawn };
			}),
		selector,
	);
	if (!found || others.length)
		throw new Error(`${selector} matches ${found ? others.length + 1 : 0} nodes, not 1`);
	const { box, drawn } = found;
	if (!drawn || !(box.width > 0) || !(box.height > 0)) throw new Error(`${selector} has no box`);
	return box;
}

for (const locale of PUBLISHED_LOCALES)
	for (const { path, view, fact, opens, draws } of cards)
		test(`${locale}: ${path} opens the ${view} map from one card`, async ({ page }) => {
			const t = mapEntryCopy[locale];
			const stop = path.startsWith('/stop');
			const staticLine = stop ? t.stop[view] : t.line[view];
			const refresh = await installLateVehicle(page);
			await page.route('**/api/schedule-map?*', (route) => {
				const coordinates = [
					[-73.62, 45.48],
					[-73.58, 45.53],
				];
				const route_shapes = { 24: [{ dir: 0, shape: { type: 'LineString', coordinates } }] };
				return route.fulfill({ json: { schedule: { date: '2026-11-21', route_shapes } } });
			});
			const query = new URLSearchParams({ frameMode: view, ...controls }).toString();
			await page.goto(localizeHref(`${path}?${query}`, locale, 'stm'));
			const card = page.locator('[data-slot="map-entry"]');
			const link = card.getByRole('link');
			await expect(link).toHaveAccessibleName(
				t.on[view](stop ? t.stop.name(null) : t.line.name(line24)),
			);
			await expect(card.locator('img')).toHaveCount(2);
			await settled(page);
			if (view === 'live' && fact) {
				await expect(link).toHaveAccessibleDescription(staticLine);
				await refresh();
			}
			await expect(link).toHaveAccessibleDescription(fact?.[locale === 'fr' ? 1 : 0] ?? staticLine);

			await expect(card.locator('.ring')).toHaveCount(draws.rings);
			await expect(card.locator('path[d*="h0"]')).toHaveCount(draws.dots);
			await expect(card.locator('path[d*="L"]')).toHaveCount(draws.routes);
			await expect(card.locator('[data-status="late"]')).toHaveCount(draws.late);

			await expect(page.getByRole('main').locator('a[href*="/map?"]')).toHaveCount(1);
			const target = new URL((await link.getAttribute('href'))!, page.url());
			expect(target.pathname).toBe(locale === 'fr' ? '/fr/map' : '/map');
			expect(Object.fromEntries(target.searchParams)).toEqual({
				provider: 'stm',
				frameMode: view,
				...controls,
				...opens,
			});

			// The whole sentence shows at every width, and nothing pushes the page sideways.
			const sentence = page.locator(`[id="${await link.getAttribute('aria-describedby')}"]`);
			for (const [width, text] of [
				[360, 100],
				[390, 100],
				[390, 200],
				[1440, 100],
			]) {
				await page.setViewportSize({ width: width!, height: 900 });
				await page.evaluate((text) => (document.documentElement.style.fontSize = `${text}%`), text);
				const cut = await sentence.evaluate((node) => ({
					sentence: node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth,
					page: document.documentElement.scrollWidth > document.documentElement.clientWidth,
				}));
				expect(cut, `${width}px at ${text}%`).toEqual({ sentence: false, page: false });
			}
		});

test('a card keeps its height whatever its title, its sentence and its picture', async ({
	page,
}) => {
	const sizeWith = (title: string, sentence: string) =>
		card.evaluate(
			(card, [title, sentence]) => {
				const link = card.querySelector('a')!;
				link.textContent = title!;
				document.getElementById(link.getAttribute('aria-describedby')!)!.textContent = sentence!;
				const { width, height } = card.getBoundingClientRect();
				return { width, height };
			},
			[title, sentence],
		);
	const t = mapEntryCopy.fr;
	const named = { number: null, label: 'Montmorency / Côte-Vertu / Bois-Franc par Snowdon' };
	const late = `${t.furthestBehind} 12,5 min${t.nextStop('Édouard-Montpetit / Vincent-d’Indy')}`;

	const card = page.locator('[data-slot="map-entry"]');
	const sizes: Record<string, { width: number; height: number }[]> = {};
	for (const state of ['pictured', 'failed', 'words only']) {
		// A picture that fails keeps its room. A card that never had one is words alone.
		if (state === 'failed') await page.route('**/map/*.avif', (route) => route.abort());
		await page.goto('/fr/lines/24?provider=stm&frameMode=live');
		await settled(page);
		await card.scrollIntoViewIfNeeded();
		await expect(card.locator('img')).toHaveCount(state === 'pictured' ? 2 : 0);
		if (state === 'words only')
			await card.evaluate((node) => {
				node.querySelector('.credit')!.remove();
				node.querySelector('.pictured')!.classList.remove('pictured');
			});
		const measured: { width: number; height: number }[] = (sizes[state] = []);
		for (const density of ['compact', 'default'])
			for (const [width, text] of [
				[360, 100],
				[390, 100],
				[390, 200],
				[768, 100],
				[1440, 100],
				[1920, 100],
			]) {
				await page.setViewportSize({ width: width!, height: 900 });
				await page.locator('html').evaluate(
					(html, [density, text]) => {
						html.dataset.density = `${density}`;
						html.style.fontSize = `${text}%`;
					},
					[density, text],
				);
				// Its text wraps by its own width, which can follow the window a moment later.
				await card.evaluate(
					(card) =>
						new Promise<void>((settled) => {
							let last = '';
							const compare = () => {
								const { width, height } = card.getBoundingClientRect();
								if (last === `${width} ${height}`) return settled();
								last = `${width} ${height}`;
								requestAnimationFrame(compare);
							};
							requestAnimationFrame(compare);
						}),
				);
				for (const line of [line24, named]) {
					const title = t.on.live(t.line.name(line));
					const plain = await sizeWith(title, t.line.live);
					measured.push(plain);
					const where = [width, text, density, state, title].join(', ');
					expect(await sizeWith(title, late), where).toEqual(plain);
					expect(await sizeWith(title, `${late} ${late}`), where).toEqual(plain);
				}
			}
	}
	expect(sizes.failed).toEqual(sizes.pictured);
});

test('a long stop name is cut before the card grows, never its figure', async ({ page }) => {
	const refresh = await installLateVehicle(page);
	await page.goto('/fr/lines/24?provider=stm&frameMode=live');
	await settled(page);
	await refresh();
	const card = page.locator('[data-slot="map-entry"]');
	const sentence = card.locator('.fact');
	await expect(sentence).toHaveText('Plus en retard : 8,5 min, prochain arrêt B9 Atwater');
	const heights = async () => {
		const measured = [];
		for (const width of [360, 390, 1440]) {
			await page.setViewportSize({ width, height: 900 });
			measured.push((await boxOf(page)).height);
		}
		return measured;
	};
	const before = await heights();
	await sentence.evaluate((node) => {
		const words = [...node.childNodes].filter((child) => child instanceof Text).at(-1)!;
		words.data = ', prochain arrêt Édouard-Montpetit / Vincent-d’Indy';
	});
	await expect(sentence).toHaveText(
		'Plus en retard : 8,5 min, prochain arrêt Édouard-Montpetit / Vincent-d’Indy',
	);
	expect(await heights()).toEqual(before);
	for (const width of [360, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const shown = await sentence.evaluate((node) => {
			const box = node.getBoundingClientRect();
			const lines = [...node.querySelector('strong')!.getClientRects()];
			return {
				nameCut: node.scrollHeight > node.clientHeight,
				figureLines: lines.length,
				figureInside: lines.every(
					({ right, bottom }) => right <= box.right && bottom <= box.bottom,
				),
			};
		});
		expect(shown, `${width}px`).toEqual({ nameCut: true, figureLines: 1, figureInside: true });
	}
});

test('a picture that fails after the first paint moves nothing', async ({ page }) => {
	let fail = () => {};
	const failing = new Promise<void>((resolve) => (fail = resolve));
	await page.route('**/map/*.avif', async (route) => {
		await failing;
		await route.abort();
	});
	await page.goto('/lines/24?provider=stm&frameMode=live');
	await settled(page);
	const card = page.locator('[data-slot="map-entry"]');
	const boxes = async () => [await boxOf(page), await boxOf(page, '[data-slot="map-entry"] a')];
	await expect(card.locator('img')).toHaveCount(2);
	const before = await boxes();
	fail();
	await expect(card.locator('img')).toHaveCount(0);
	expect(await boxes()).toEqual(before);
});

test('a line’s card is in the first HTML of a cold visit, and stays for every direction', async ({
	page,
	request,
}) => {
	const host = `http://127.0.0.1:${process.env.TRANSIT_E2E_DATA_PORT ?? '4318'}/__overview`;
	/** Keeps the page's readings waiting until the returned release. */
	const hold = async () => {
		const fixture = `map-entry:${randomUUID()}`;
		expect((await request.post(`${host}/hold?fixture=${fixture}`)).status()).toBe(204);
		await page.setExtraHTTPHeaders({ 'x-transit-fixture-hold': fixture });
		return () => request.post(`${host}/release?fixture=${fixture}`);
	};
	const card = page.locator('[data-slot="map-entry"]');
	const height = async () => (await boxOf(page)).height;
	const waiting = page.locator('#punctuality [data-record-pending]');
	const t = mapEntryCopy.en.line;

	for (const [path, view, reading] of [
		['/lines/9003', 'live', t.live],
		['/lines/24', 'record', 'Most late arrivals: 12.0% at B9 Atwater'],
	] as const) {
		// The page's readings and its entry scripts both wait, so the first card is the server's own.
		const release = await hold();
		let wake = () => {};
		const awake = new Promise<void>((resolve) => (wake = resolve));
		const entry = '**/_app/immutable/entry/*.js';
		await page.route(entry, (route) => awake.then(() => route.fallback()));
		let first: Awaited<ReturnType<typeof card.elementHandle>>;
		let before: number;
		try {
			await page.goto(`${path}?provider=stm&frameMode=${view}`, { waitUntil: 'commit' });
			await expect(card.locator('.line')).toHaveText(t[view]);
			// Its styles are in by the first paint.
			await page.waitForFunction(
				() => performance.getEntriesByName('first-contentful-paint').length,
			);
			await expect(page.locator('html')).not.toHaveAttribute('data-hydrated');
			first = await card.elementHandle();
			before = await height();
			wake();
			await expect(page.locator('html')).toHaveAttribute('data-hydrated', '');
			expect(await height()).toBe(before);
		} finally {
			wake();
			await page.unroute(entry);
			await release();
		}
		await settled(page);
		await expect(card.locator('.line')).toHaveText(reading);
		expect(await height()).toBe(before);
		expect(await first!.evaluate((node) => node.isConnected)).toBe(true);
		if (view === 'live') continue;

		const direction = await hold();
		const choice = page.getByRole('radiogroup', { name: 'Filter by direction' });
		await choice.getByRole('radio').nth(1).click();
		await expect(waiting).toBeVisible();
		expect(await first!.evaluate((node) => node.isConnected)).toBe(true);
		expect(await height()).toBe(before);
		await direction();
		await expect(waiting).toHaveCount(0);
		await expect(card).toHaveCount(1);
		expect(await first!.evaluate((node) => node.isConnected)).toBe(true);
	}
});

// 600 is under 40rem, where an answer's figure still stands above its sentence.
for (const width of [390, 600, 768, 1024, 1440])
	test(`a Live page keeps the card it was sent, in its place, on every frame at ${width}px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width, height: 900 });
		await page.addInitScript(() => {
			const cards = new Set<Element>();
			const watch = { cards: 0, frames: 0, without: 0, tops: [] as number[] };
			Object.assign(window, { watch });
			const look = () => {
				const found = [...document.querySelectorAll('[data-slot="map-entry"]')];
				for (const card of found) cards.add(card);
				watch.cards = cards.size;
				return found;
			};
			new MutationObserver(() => {
				if (!look().length && cards.size) watch.without += 1;
			}).observe(document, { childList: true, subtree: true });
			requestAnimationFrame(function frame() {
				const boxes = look().map((card) => card.getBoundingClientRect());
				const drawn = boxes.find(({ width, height }) => width > 0 && height > 0);
				if (cards.size) watch.frames += 1;
				if (cards.size && !drawn) watch.without += 1;
				const top = drawn && Math.round(drawn.top + scrollY);
				if (top !== undefined && top !== watch.tops.at(-1)) watch.tops.push(top);
				requestAnimationFrame(frame);
			});
		});
		for (const path of ['/lines/9003', '/lines/24', '/stop/S1', '/departure/24-0-0700']) {
			await page.goto(`${path}?provider=stm&frameMode=live`, { waitUntil: 'commit' });
			await settled(page);
			await expect(page.getByRole('main').locator('[data-record-pending]')).toHaveCount(0);
			const { frames, tops, ...watch } = await page.evaluate(async () => {
				await new Promise(requestAnimationFrame);
				return Reflect.get(window, 'watch');
			});
			expect(watch, path).toEqual({ cards: 1, without: 0 });
			expect(frames, path).toBeGreaterThan(0);
			expect(tops, `${path}: every place the card was in`).toHaveLength(1);
		}
	});

test('a departure opens the same live map as its line, without the dates of its record', async ({
	page,
}) => {
	const door = page.locator('[data-slot="map-entry"] a');
	const opened = [];
	for (const path of ['/lines/24', '/departure/24-0-0700']) {
		await page.goto(`${path}?provider=stm&frameMode=live`);
		await settled(page);
		opened.push(await door.getAttribute('href'));
	}
	expect(opened).toEqual(Array(2).fill('/map?provider=stm&frameMode=live&line=24'));
});

test('a page without a card never asks for a route', async ({ page }) => {
	const asked: string[] = [];
	page.on('request', (request) => {
		if (new URL(request.url()).pathname === '/api/schedule-map') asked.push(request.url());
	});
	const cardsOn = async (path: string) => {
		await page.goto(`${path}&provider=stm`);
		await settled(page);
		await page.waitForLoadState('networkidle');
		return page.locator('[data-slot="map-entry"]').count();
	};
	// A schedule-only line, then a departure in Record view.
	expect(await cardsOn('/lines/9004?frameMode=live')).toBe(0);
	expect(await cardsOn('/departure/24-0-0700?frameMode=record')).toBe(0);
	expect(asked).toEqual([]);
	expect(await cardsOn('/lines/24?frameMode=live')).toBe(1);
	expect(asked).toHaveLength(1);
});
