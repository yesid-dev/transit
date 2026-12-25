import { createLineDirectory } from '../src/lib/site/lineDirectory';
import { routeNameFallback } from '../src/lib/site/nameFallback';
import { DEFAULT_SITE_ORIGIN } from '../src/lib/site/address';
import { announcement } from '../src/lib/site/announcement';
import { linePageTitle, stopPageTitle } from '../src/lib/seo/riderPageTitle';
import { stopDisplayName } from '../src/lib/site/transitDisplay';
import type { ScheduleEdition } from '../src/lib/search/searchIndex';
import { expect, test } from '@playwright/test';
import { startStopSearchFixture } from './stop-search-fixture';
import { createHash } from 'node:crypto';

// Request HTML directly: crawler metadata must be correct before any browser JavaScript runs.
test('links to the app description in the reader’s language', async ({ request }) => {
	for (const [prefix, lang, description] of [
		[
			'',
			'en',
			'An independent public record of the transit service delivered. Not a trip planner.',
		],
		[
			'/fr',
			'fr',
			'Un bilan public et indépendant du service de transport effectué. Pas un planificateur de trajets.',
		],
	] as const) {
		const href = `${prefix}/manifest.webmanifest`;
		const response = await request.get(href);
		expect(response.ok()).toBe(true);
		expect(await response.json()).toMatchObject({
			lang,
			description,
			categories: ['travel', 'utilities'],
		});
		const page = await (await request.get(`${prefix}/lines?provider=stm`)).text();
		expect(page).toContain(`rel="manifest" href="${href}"`);
		expect(page).toContain('<meta name="apple-mobile-web-app-title" content="transitstats" />');
	}
});

test('the canonical rankings route serves the selected bilingual title', async ({ request }) => {
	for (const [path, title] of [
		['/rankings?provider=stm', 'Worst lines'],
		['/fr/rankings?provider=stm&kind=departure', 'Départs les moins fiables'],
	] as const) {
		const response = await request.get(path);
		expect(response.ok()).toBe(true);
		const head = (await response.text()).split('</head>')[0];
		expect(head).toContain(`<title>${title}`);
		expect(head).toMatch(/\/og\/pages\/rankings\.(?:en|fr)\.png\?v=/u);
	}
});

for (const locale of ['en', 'fr'] as const) {
	test(`${locale}: only a validated home query brands the server-rendered head`, async ({
		request,
	}) => {
		const home = locale === 'en' ? '/' : '/fr';
		const checkedImages = new Set<string>();
		const invalid = await request.get(`${home}?provider=unknown`, { maxRedirects: 0 });
		expect(invalid.status()).toBe(307);
		expect(invalid.headers().location).toBe(`${home}?provider=stm`);
		for (const [path, provider] of [
			[home, null],
			[`${home}?provider=stm`, 'STM'],
			[`${home}?provider=octranspo`, 'OC Transpo'],
			[`${locale === 'en' ? '' : '/fr'}/map?provider=octranspo`, null],
			[`${locale === 'en' ? '' : '/fr'}/status?provider=stm`, null],
		] as const) {
			const response = await request.get(path);
			expect(response.ok(), path).toBe(true);
			const html = await response.text();
			const head = html.slice(0, html.indexOf('</head>'));
			const title = head.match(/<title>(.*?)<\/title>/s)?.[1];
			expect(title, path).toBeTruthy();
			if (provider) expect(title, path).toContain(provider);
			else expect(head, path).not.toMatch(/\bSTM\b|OC Transpo|Montréal|Ottawa/);
			for (const field of ['og:title', 'twitter:title']) {
				const value = head.match(
					new RegExp(`<meta (?:property|name)="${field}" content="([^"]*)"`),
				)?.[1];
				expect(value, `${path}: ${field}`).toBe(title);
			}
			const robots = [...head.matchAll(/<meta name="robots" content="([^"]*)"/g)];
			expect(robots).toHaveLength(1);
			expect(robots[0]![1]).toBe(
				new URL(response.url()).origin === DEFAULT_SITE_ORIGIN
					? 'max-image-preview:large'
					: 'noindex,nofollow',
			);
			const description =
				head.match(/<meta property="og:description" content="([^"]*)"/)?.[1] ?? '';
			expect(description.length).toBeGreaterThanOrEqual(50);
			expect(description.length).toBeLessThanOrEqual(110);
			const image = head.match(/<meta property="og:image" content="([^"]*)"/)?.[1];
			expect(image, path).toMatch(
				new RegExp(
					`/og/${provider ? `home/${provider === 'STM' ? 'stm' : 'octranspo'}.` : path.includes('/map') ? 'pages/map.' : path.includes('/status') ? 'pages/status.' : ''}${locale}\\.png\\?v=[a-f0-9]{16}$`,
				),
			);
			if (image && !checkedImages.has(image)) {
				checkedImages.add(image);
				const url = new URL(image);
				const asset = await request.get(url.pathname + url.search);
				expect(asset.ok()).toBe(true);
				expect(asset.headers()['content-type']).toContain('image/png');
				const bytes = await asset.body();
				expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)]).toEqual([1200, 630]);
				expect(createHash('sha256').update(bytes).digest('hex').slice(0, 16)).toBe(
					url.searchParams.get('v'),
				);
			}
			expect(head, path).toContain(`rel="canonical" href="${DEFAULT_SITE_ORIGIN}${path}"`);
			const graph = JSON.parse(
				head.match(/<script type="application\/ld\+json">(.*?)<\/script>/s)?.[1] ?? '{}',
			)['@graph'];
			expect(graph.find((node: { '@type': string }) => node['@type'] === 'Organization').name).toBe(
				'transitstats.ca',
			);
			const website = graph.find((node: { '@type': string }) => node['@type'] === 'WebSite');
			expect(website.name).toBe('transitstats.ca');
			const search = new URL(website.potentialAction.target.urlTemplate.replace('{query}', 'bus'));
			expect(search.pathname).toBe(`${locale === 'en' ? '' : '/fr'}/search`);
			expect(search.searchParams.get('provider')).toBe(
				new URL(path, DEFAULT_SITE_ORIGIN).searchParams.get('provider'),
			);
		}
	});

	test(`${locale}: Roadmap has server-rendered headings and a share card`, async ({
		page,
		request,
	}) => {
		const path = locale === 'en' ? '/roadmap' : '/fr/roadmap';
		const title = locale === 'en' ? 'Roadmap' : 'Feuille de route';
		const introduction = locale === 'en' ? 'Available now' : 'Disponible maintenant';
		const response = await request.get(path);
		expect(response.ok()).toBe(true);
		const html = await response.text();
		const head = html.slice(0, html.indexOf('</head>'));
		expect(head).toContain(`<title>${title} · transitstats.ca</title>`);
		expect(head).toContain(`rel="canonical" href="${DEFAULT_SITE_ORIGIN}${path}"`);
		expect(head.includes('<script data-announcement-id=')).toBe(announcement.enabled);
		expect(html.includes('data-slot="announcement-banner"')).toBe(announcement.enabled);
		const headings = await page.evaluate((html) => {
			const parsed = new DOMParser().parseFromString(html, 'text/html');
			const article = parsed.querySelector('article[aria-labelledby="roadmap-title"]');
			return Array.from(article?.querySelectorAll('h1, h2') ?? [])
				.slice(0, 2)
				.map((heading) => [heading.tagName, heading.textContent?.trim()]);
		}, html);
		expect(headings).toEqual([
			['H1', title],
			['H2', introduction],
		]);
		const image = head.match(/<meta property="og:image" content="([^"]*)"/)?.[1];
		expect(image).toMatch(new RegExp(`/og/pages/roadmap\\.${locale}\\.png\\?v=[a-f0-9]{16}$`));
		const url = new URL(image!);
		expect(url.origin).toBe(DEFAULT_SITE_ORIGIN);
		const asset = await request.get(url.pathname + url.search);
		expect(asset.ok()).toBe(true);
		expect(
			createHash('sha256')
				.update(await asset.body())
				.digest('hex')
				.slice(0, 16),
		).toBe(url.searchParams.get('v'));
	});
}

test('starts a slow Stop document without noindex and with its canonical link', async ({
	request,
	baseURL,
}) => {
	const fixture = await startStopSearchFixture(request);
	try {
		await fixture.hold();
		const response = fetch(new URL('/stop/unknown-entity?provider=stm&frameMode=live', baseURL), {
			headers: fixture.headers,
		});
		await expect.poll(fixture.questions).toBe(1);
		const document = await response;
		expect(document.status).toBe(200);
		await fixture.release();
		const html = await document.text();
		const head = html.split('</head>')[0];
		// Nothing is known yet, so the page itself tells no crawler to drop it. (This host is never
		// indexable, so the layout's own "noindex,nofollow" is always here.)
		expect(head).not.toContain('content="noindex"');
		expect(head).toContain(`rel="canonical" href="${DEFAULT_SITE_ORIGIN}/stop/unknown-entity`);
	} finally {
		await fixture.dispose();
	}
});

test('missing detail identities return localized 404 pages and plain 404 CSV responses', async ({
	request,
}) => {
	const departure = '24-0-0333';
	for (const [provider, prefix] of [
		['stm', ''],
		['octranspo', '/fr'],
	] as const) {
		const fr = prefix === '/fr';
		const dates = `provider=${provider}&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14`;
		for (const [path, section, message] of [
			[
				'/lines/unknown-entity',
				'punctuality',
				fr ? 'Cette ligne est introuvable' : 'This line could not be found',
			],
			[
				'/vehicle/unknown-entity',
				'service',
				fr ? 'Ce véhicule est introuvable' : 'This vehicle could not be found',
			],
			[
				`/departure/${departure}`,
				'observed',
				fr ? 'Ce départ est introuvable' : 'This departure could not be found',
			],
		]) {
			const page = await request.get(`${prefix}${path}?${dates}`);
			expect(page.status(), path).toBe(404);
			const html = await page.text();
			expect(html).toContain(message);
			expect(html).toContain('name="robots" content="noindex,nofollow"');
			expect(html).not.toContain('data-slot="record-actions"');
			expect(html).not.toContain('published no notice');
			const csv = await request.get(`${prefix}${path}/record.csv?${dates}&section=${section}`);
			expect(csv.status(), path).toBe(404);
			expect(csv.headers()['content-type']).toMatch(/^text\/plain/u);
			expect(csv.headers()['content-disposition']).toBeUndefined();
			expect(await csv.text()).toBe(`${message}.\n`);
		}
	}
});

test('opaque live departure links require a current matching trip', async ({ request }) => {
	const url = '/departure/trip?provider=stm&frameMode=live&trip=';
	const known = await request.get(url + 'T1');
	expect(known.status()).toBe(200);
	const missing = await request.get(url + 'unknown-entity');
	expect(missing.status()).toBe(404);
	expect(await missing.text()).toContain('name="robots" content="noindex,nofollow"');
});

test('ephemeral and error documents keep a single noindex tag', async ({ request }) => {
	for (const path of ['/trip/example', '/fr/trip/example', '/missing-share-page']) {
		const response = await request.get(path);
		const html = await response.text();
		const head = html.slice(0, html.indexOf('</head>'));
		expect([...head.matchAll(/<meta name="robots"/g)], path).toHaveLength(1);
		expect(head, path).toContain('content="noindex,nofollow"');
		expect(head, path).not.toContain('max-image-preview:large');
	}
});

test('returns 404 and noindex for unknown entities and serves archived detail pages', async ({
	request,
}) => {
	for (const [provider, prefix] of [
		['stm', ''],
		['octranspo', '/fr'],
	] as const) {
		for (const [route, archived] of [
			['lines', 'archived-line'],
			['stop', 'archived-stop'],
			['vehicle', '40067'],
		]) {
			const query = `provider=${provider}&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14`;
			const missing = await request.get(`${prefix}/${route}/unknown-entity?${query}`);
			expect(missing.status(), route).toBe(404);
			expect(await missing.text(), route).toContain('name="robots" content="noindex,nofollow"');
			const found = await request.get(`${prefix}/${route}/${archived}?${query}`);
			expect(found.status(), route).toBe(200);
		}
	}
});

for (const locale of ['en', 'fr'] as const) {
	test(`${locale}: legacy trip URLs resolve to a current vehicle or its departure`, async ({
		request,
	}) => {
		const prefix = locale === 'fr' ? '/fr' : '';
		const query = 'provider=octranspo&recordFrom=2026-11-08&recordTo=2026-11-14';
		const departureKey = '24-0-0700';
		for (const [id, destination, selected] of [
			['T1', '/vehicle/40061', null],
			['departure-without-vehicle', `/departure/${departureKey}`, 'departure-without-vehicle'],
		] as const) {
			const response = await request.get(`${prefix}/trip/${id}?${query}`, { maxRedirects: 0 });
			expect(response.status()).toBe(307);
			const location = new URL(response.headers().location!, response.url());
			expect(location.pathname).toBe(prefix + destination);
			expect(location.searchParams.get('provider')).toBe('octranspo');
			expect(location.searchParams.get('frameMode')).toBe('live');
			expect(location.searchParams.get('recordFrom')).toBe('2026-11-08');
			expect(location.searchParams.get('recordTo')).toBe('2026-11-14');
			expect(location.searchParams.get('trip')).toBe(selected);
		}
		const missing = await request.get(`${prefix}/trip/retired-trip?${query}`);
		expect(missing.status()).toBe(404);
		// A trip ID the feed never held may be a typo: no claim that it ended, and a way to its line.
		const ended = await missing.text();
		expect(ended).toContain(
			locale === 'fr'
				? 'Ce trajet n’est pas accessible dans la vue En direct'
				: 'This trip is unavailable in Live',
		);
		expect(ended).not.toContain(
			locale === 'fr' ? 'Ce trajet ne circule plus' : 'This trip is no longer running',
		);
		expect(ended).not.toContain(
			locale === 'fr' ? 'Cette page n’existe pas' : 'This page does not exist',
		);
		expect(ended).toContain(`href="${prefix}/lines`);
	});
}

for (const locale of ['en', 'fr'] as const) {
	test(
		locale + ': a line page and a stop page name themselves in the title',
		async ({ request }) => {
			const port = process.env.TRANSIT_E2E_DATA_PORT ?? '4318';
			const edition = await request.get(`http://127.0.0.1:${port}/v2/stm/schedule-index`);
			expect(edition.ok()).toBe(true);
			const { schedule }: { schedule: ScheduleEdition } = await edition.json();
			const { routes } = schedule;
			const directory = createLineDirectory(routes, {
				line: (id) => routeNameFallback(id, locale),
			});
			const stops = schedule.stops.filter(({ id }) => id === '52095' || id === 'S1');
			expect(stops).toHaveLength(2);
			const cases: [string, string][] = [
				...routes.map(
					(r: { id: string }) =>
						['/lines/' + r.id, linePageTitle(directory.name(r.id))] as [string, string],
				),
				...stops.map(
					(s) =>
						['/stop/' + s.id, stopPageTitle(stopDisplayName(s.name), s.code, locale)] as [
							string,
							string,
						],
				),
			];
			for (const [path, title] of cases) {
				const response = await request.get((locale === 'fr' ? '/fr' : '') + path);
				expect(response.ok()).toBe(true);
				const html = await response.text();
				const head = html.slice(0, html.indexOf('</head>'));
				expect(head.match(/<title>(.*?)<\/title>/s)?.[1]).toBe(title + ' · transitstats.ca');
				expect(head.match(/<meta property="og:title" content="([^"]*)"/)?.[1]).toBe(
					title + ' · transitstats.ca',
				);
			}
		},
	);
}
