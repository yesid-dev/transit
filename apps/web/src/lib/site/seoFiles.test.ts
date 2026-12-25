import { describe, expect, it } from 'vitest';
import {
	PATHS,
	SITEMAP_URL_CAP,
	_entitySitemapEntries,
	_sitemapEntries,
	buildLlmsTxt,
	buildRobotsTxt,
	buildSitemapIndexXml,
	buildSitemapXml,
	citySitemapPath,
	toW3CDate,
} from './seoFiles';
import { DEFAULT_SITE_ORIGIN } from './address.ts';
import { defined } from '../../tests/defined.ts';

const SURFACES = [
	'/',
	'/map',
	'/lines',
	'/stops',
	'/vehicles',
	'/blocks',
	'/network',
	'/search',
	'/metrics',
	'/download',
	'/status',
	'/rankings',
	'/rankings?kind=stop',
	'/rankings?kind=departure',
	'/rankings?kind=vehicle',
	'/receipt',
	'/schedule-changes',
	'/fleet-supply',
	'/alerts',
	'/privacy',
	'/terms',
	'/accessibility',
	'/roadmap',
] as const;

describe('SEO static files', () => {
	it('allows production indexing and points at the configured sitemap', () => {
		const robots = buildRobotsTxt({
			siteOrigin: DEFAULT_SITE_ORIGIN,
			indexing: true,
		});

		expect(robots).toContain('Allow: /');
		expect(robots).toContain(`Sitemap: ${DEFAULT_SITE_ORIGIN}/sitemap.xml`);
	});

	it('disallows the /_kit gallery and the /api/ endpoints', () => {
		const robots = buildRobotsTxt({
			siteOrigin: DEFAULT_SITE_ORIGIN,
			indexing: true,
		});

		expect(robots).toContain('Disallow: /_kit');
		expect(robots).toContain('Disallow: /fr/_kit');
		expect(robots).toContain('Disallow: /api/');
	});

	it('keeps search and SEO crawlers welcome under the wildcard allow group', () => {
		const robots = buildRobotsTxt({
			siteOrigin: DEFAULT_SITE_ORIGIN,
			indexing: true,
		});

		expect(robots.trim().split('\n').slice(0, 2)).toEqual(['User-agent: *', 'Allow: /']);
		for (const agent of ['AhrefsBot', 'SemrushBot', 'Googlebot', 'Bingbot', 'Applebot']) {
			expect(robots.toLowerCase()).not.toContain(agent.toLowerCase());
		}
	});

	it('lets crawlers see noindex and emits an empty sitemap when indexing is disabled', () => {
		const config = {
			siteOrigin: 'https://preview.example.com',
			indexing: false,
		};

		expect(buildRobotsTxt(config)).toContain('Allow: /\n');
		expect(buildRobotsTxt(config)).not.toContain('Sitemap:');
		expect(buildSitemapXml(config)).not.toContain('<url>');
		expect(buildSitemapXml(config, { routeIds: ['11'], stopIds: ['10001'] })).not.toContain(
			'<url>',
		);
	});

	it('uses the configured origin for localized sitemap entries', () => {
		const sitemap = buildSitemapXml({
			siteOrigin: 'https://preview.example.com',
			indexing: true,
		});

		expect(sitemap).toContain('<loc>https://preview.example.com/</loc>');
		expect(sitemap).toContain('<loc>https://preview.example.com/fr</loc>');
		expect(sitemap).toContain('hreflang="x-default" href="https://preview.example.com/"');
	});

	it('enumerates every static surface', () => {
		expect([...PATHS]).toEqual(SURFACES);
	});

	it('lists a <loc> for all static surfaces in both EN and FR', () => {
		const origin = DEFAULT_SITE_ORIGIN;
		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true });

		for (const path of SURFACES) {
			const en = `${origin}${path === '/' ? '/' : path}`;
			const fr = `${origin}/fr${path === '/' ? '' : path}`;
			expect(sitemap).toContain(`<loc>${en}</loc>`);
			expect(sitemap).toContain(`<loc>${fr}</loc>`);
		}

		const locCount = (sitemap.match(/<loc>/g) ?? []).length;
		expect(locCount).toBe(SURFACES.length * 2);
	});

	it('carries hreflang alternates incl. x-default for every surface', () => {
		const origin = DEFAULT_SITE_ORIGIN;
		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true });

		for (const path of SURFACES) {
			const en = `${origin}${path === '/' ? '/' : path}`;
			const fr = `${origin}/fr${path === '/' ? '' : path}`;
			expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="en" href="${en}"/>`);
			expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="fr" href="${fr}"/>`);
			expect(sitemap).toContain(`<xhtml:link rel="alternate" hreflang="x-default" href="${en}"/>`);
		}
	});

	it('emits one <url> block per surface per locale', () => {
		const entries = _sitemapEntries(DEFAULT_SITE_ORIGIN);
		expect(entries).toHaveLength(SURFACES.length * 2);
		for (const entry of entries) {
			expect(entry).toContain('<loc>');
			expect(entry).toContain('hreflang="x-default"');
		}
	});

	it('generates llms.txt from navigation groups, diagnostic surfaces, and API endpoints', () => {
		const llms = buildLlmsTxt({
			siteOrigin: DEFAULT_SITE_ORIGIN,
			indexing: true,
		});

		expect(llms).toContain('# transitstats.ca');
		expect(llms).toContain(`${DEFAULT_SITE_ORIGIN}/search`);
		expect(llms).toContain(`${DEFAULT_SITE_ORIGIN}/blocks`);
		expect(llms).toContain(`${DEFAULT_SITE_ORIGIN}/schedule-changes`);
		expect(llms).toContain(`${DEFAULT_SITE_ORIGIN}/fleet-supply`);
		expect(llms).toContain('https://yesid.dev');
		expect(llms).toContain('https://data.yesid.dev/v2/cities');
		expect(llms).toContain('https://data.yesid.dev/v2/how-we-measure');
		expect(llms).not.toContain('—');
	});
});

describe('sitemap entity enumeration', () => {
	const origin = DEFAULT_SITE_ORIGIN;

	it('preserves the validated provider in entity and locale destinations', () => {
		const xml = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{ providerId: 'octranspo', routeIds: ['5'], stopIds: ['OC1'] },
		);
		expect(xml).toContain(`<loc>${origin}/lines/5?provider=octranspo</loc>`);
		expect(xml).toContain(`<loc>${origin}/fr/stop/OC1?provider=octranspo</loc>`);
		expect(xml).toContain(`hreflang="fr" href="${origin}/fr/lines/5?provider=octranspo"`);
		expect(xml).not.toContain(`<loc>${origin}/lines/5</loc>`);
	});

	it('emits /lines/<id> and /fr/lines/<id> for every route id, both locales', () => {
		const sitemap = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{ routeIds: ['11', '747'] },
		);

		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/lines/11</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/fr/lines/11</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/lines/747</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/fr/lines/747</loc>`);
	});

	it('emits /stop/<id> and /fr/stop/<id> for every stop id, both locales', () => {
		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true }, { stopIds: ['10001'] });

		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/stop/10001</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/fr/stop/10001</loc>`);
	});

	it('counts static + routes + stops, each ×2 locales', () => {
		const sitemap = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{ routeIds: ['11', '747'], stopIds: ['10001', '10002', '10003'] },
		);

		const locCount = (sitemap.match(/<loc>/g) ?? []).length;
		expect(locCount).toBe((SURFACES.length + 2 + 3) * 2);
	});

	it('carries hreflang alternates incl. x-default on entity urls', () => {
		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true }, { routeIds: ['11'] });

		expect(sitemap).toContain(
			`<xhtml:link rel="alternate" hreflang="en" href="${DEFAULT_SITE_ORIGIN}/lines/11"/>`,
		);
		expect(sitemap).toContain(
			`<xhtml:link rel="alternate" hreflang="fr" href="${DEFAULT_SITE_ORIGIN}/fr/lines/11"/>`,
		);
		expect(sitemap).toContain(
			`<xhtml:link rel="alternate" hreflang="x-default" href="${DEFAULT_SITE_ORIGIN}/lines/11"/>`,
		);
	});

	it('percent-encodes ids (space + slash) then XML-escapes, matching the app link', () => {
		const id = 'A B/C';
		const entries = _entitySitemapEntries(origin, '/lines/', [id]);
		const [en, fr] = entries;

		const encoded = encodeURIComponent(id);
		expect(encoded).toBe('A%20B%2FC');
		expect(en).toContain(`<loc>${origin}/lines/${encoded}</loc>`);
		expect(en).toContain(`hreflang="en" href="${origin}/lines/${encoded}"`);
		expect(en).toContain(`hreflang="x-default" href="${origin}/lines/${encoded}"`);
		expect(fr).toContain(`<loc>${origin}/fr/lines/${encoded}</loc>`);

		expect(en).not.toContain('/lines/A B/C');
	});

	it('percent-encodes then XML-escapes ids with reserved chars in <loc> and hrefs', () => {
		const nasty = `a&b<c>d'e"f`;
		const encoded = encodeURIComponent(nasty);
		const escaped = encoded.replace(/'/g, '&apos;');
		const entries = _entitySitemapEntries(origin, '/lines/', [nasty]);
		const en = defined(entries[0], 'the English entry');

		expect(en).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/lines/${escaped}</loc>`);
		expect(en).toContain(`hreflang="en" href="${DEFAULT_SITE_ORIGIN}/lines/${escaped}"`);
		expect(en).toContain(`hreflang="x-default" href="${DEFAULT_SITE_ORIGIN}/lines/${escaped}"`);
		const fr = entries[1];
		expect(fr).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/fr/lines/${escaped}</loc>`);

		expect(en.replace(/&(amp|lt|gt|apos|quot);/g, '')).not.toContain('&');
	});

	it('fails soft to static-only when no entity ids are supplied', () => {
		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true });
		const locCount = (sitemap.match(/<loc>/g) ?? []).length;
		expect(locCount).toBe(SURFACES.length * 2);
		expect(sitemap).not.toContain('/lines/');
		expect(sitemap).not.toContain('/stop/');
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/</loc>`);
	});
});

describe('sitemap lastmod', () => {
	const origin = DEFAULT_SITE_ORIGIN;

	it('stamps entity and static urls with a W3C lastmod when supplied', () => {
		const sitemap = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{
				routeIds: ['11'],
				entityLastmod: '2026-06-20T07:00:00Z',
				staticLastmod: '2026-06-20T07:00:00Z',
			},
		);

		const w3c = new Date('2026-06-20T07:00:00Z').toISOString();
		expect(sitemap).toContain(`<lastmod>${w3c}</lastmod>`);
	});

	it('omits <lastmod> entirely when no stamp is available (never fabricated)', () => {
		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true }, { routeIds: ['11'] });
		expect(sitemap).not.toContain('<lastmod>');
	});

	it('omits <lastmod> when the stamp is unparseable (honesty)', () => {
		const sitemap = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{ routeIds: ['11'], entityLastmod: 'not-a-date', staticLastmod: 'not-a-date' },
		);
		expect(sitemap).not.toContain('<lastmod>');
	});

	it('toW3CDate normalizes valid stamps and rejects empty/invalid ones', () => {
		expect(toW3CDate('2026-06-20T07:00:00Z')).toBe(new Date('2026-06-20T07:00:00Z').toISOString());
		expect(toW3CDate('')).toBeNull();
		expect(toW3CDate('   ')).toBeNull();
		expect(toW3CDate(null)).toBeNull();
		expect(toW3CDate(undefined)).toBeNull();
		expect(toW3CDate('garbage')).toBeNull();
	});
});

describe('sitemap 50k guard', () => {
	const origin = DEFAULT_SITE_ORIGIN;

	it('keeps a single file under the 50k url cap', () => {
		const overByStops = SITEMAP_URL_CAP / 2 + 100;
		const stopIds = Array.from({ length: overByStops }, (_, i) => `s${i}`);
		const routeIds = ['11', '747'];

		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true }, { routeIds, stopIds });

		const locCount = (sitemap.match(/<loc>/g) ?? []).length;
		expect(locCount).toBeLessThanOrEqual(SITEMAP_URL_CAP);
	});

	it('preserves all static + route urls and only truncates the stop tail when over cap', () => {
		const overByStops = SITEMAP_URL_CAP / 2 + 100;
		const stopIds = Array.from({ length: overByStops }, (_, i) => `s${i}`);
		const routeIds = ['11', '747'];

		const sitemap = buildSitemapXml({ siteOrigin: origin, indexing: true }, { routeIds, stopIds });

		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/lines/11</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/lines/747</loc>`);
		expect(sitemap).toContain(`<loc>${DEFAULT_SITE_ORIGIN}/stop/s0</loc>`);
		expect(sitemap).not.toContain(`<loc>${DEFAULT_SITE_ORIGIN}/stop/s${overByStops - 1}</loc>`);
	});
});

describe('sitemap index', () => {
	const origin = DEFAULT_SITE_ORIGIN;

	it('lists each public city once with escaped XML addresses and no invented lastmod', () => {
		const xml = buildSitemapIndexXml({ siteOrigin: `${origin}/`, indexing: true }, [
			{ id: 'stm' },
			{ id: 'octranspo' },
			{ id: 'stm' },
		]);

		expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
		expect(xml).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
		expect(xml).toContain(`<loc>${origin}${citySitemapPath('stm')}</loc>`);
		expect(xml).toContain(`<loc>${origin}${citySitemapPath('octranspo')}</loc>`);
		expect(xml.match(/<sitemap>/g)).toHaveLength(2);
		expect(xml).not.toContain('<lastmod>');
	});

	it('emits an empty sitemapindex when indexing is disabled', () => {
		const xml = buildSitemapIndexXml({ siteOrigin: origin, indexing: false }, [{ id: 'stm' }]);

		expect(xml).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
		expect(xml).not.toContain('<sitemap>');
		expect(xml).not.toContain('<loc>');
	});

	it('escapes special characters in addresses and honors valid lastmod only', () => {
		const xml = buildSitemapIndexXml({ siteOrigin: `${origin}?a=1&b=2`, indexing: true }, [
			{ id: "a'b", lastmod: '2026-06-20T07:00:00Z' },
			{ id: 'stm', lastmod: 'not-a-date' },
		]);

		expect(xml).toContain(`<loc>${origin}?a=1&amp;b=2/sitemaps/a&apos;b.xml</loc>`);
		expect(xml).toContain('<lastmod>2026-06-20T07:00:00.000Z</lastmod>');
		expect(xml.match(/<lastmod>/g)).toHaveLength(1);
		expect(xml.replace(/&(amp|lt|gt|apos|quot);/g, '')).not.toContain('&');
	});
});

describe('llms.txt open data and live API index', () => {
	it('documents Frozen DuckLake, Range Parquet files, missing-data, gps-integrity, and live-arrivals', () => {
		const text = buildLlmsTxt({
			siteOrigin: DEFAULT_SITE_ORIGIN,
			indexing: true,
		});
		expect(text).toContain('https://data.yesid.dev/v2/open-data/catalog.json');
		expect(text).toContain(
			"ATTACH 'ducklake:https://data.yesid.dev/v2/open-data/catalog.ducklake' AS transit (READ_ONLY);",
		);
		expect(text).toContain('/missing-data');
		expect(text).toContain('/gps-integrity');
		expect(text).toContain('/live-arrivals');
		expect(text).toContain(`${DEFAULT_SITE_ORIGIN}/download#sql-explorer`);
	});
});
