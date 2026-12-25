import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import catalog from '../../../e2e/providers.json';
import { DEFAULT_SITE_ORIGIN } from '#lib/site/address.ts';
import { GET } from './+server';

const engine = vi.hoisted(() => ({ getCityCatalog: vi.fn(), getScheduleEdition: vi.fn() }));
vi.mock('#lib/server/engine.ts', () => engine);
vi.mock('#lib/site/config.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/config.ts')>()),
	readPublicSiteConfig: () => ({ siteOrigin: DEFAULT_SITE_ORIGIN, indexing: true }),
}));

const origin = DEFAULT_SITE_ORIGIN;

function event(search = '', requestOrigin = origin) {
	const url = new URL(requestOrigin + '/sitemap.xml' + search);
	const request = new Request(url);
	return { url, request } as Parameters<typeof GET>[0];
}

beforeEach(() => {
	engine.getCityCatalog.mockReset().mockResolvedValue(catalog);
	engine.getScheduleEdition.mockReset();
});

describe('sitemap.xml', () => {
	it('publishes an empty index and performs no catalog reads on the review alias', async () => {
		const response = await GET(event('', 'https://transit1.yesid.dev'));
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/xml');
		const xml = await response.text();
		expect(xml).toContain('<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
		expect(xml).not.toContain('<loc>');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(engine.getCityCatalog).not.toHaveBeenCalled();
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it('lists each public city once in a valid sitemapindex without asking for any timetable', async () => {
		const response = await GET(event());
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/xml');
		expect(response.headers.get('cache-control')).toContain('s-maxage=14400');
		const xml = await response.text();
		expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex ')).toBe(true);
		expect(xml.trimEnd().endsWith('</sitemapindex>')).toBe(true);
		const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, loc]) => loc);
		expect(locs).toEqual(catalog.providers.map(({ id }) => `${origin}/sitemaps/${id}.xml`));
		expect(new Set(locs).size).toBe(catalog.providers.length);
		expect(xml).not.toContain('<lastmod>');
		expect(engine.getCityCatalog).toHaveBeenCalledTimes(1);
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it('returns 503 with Retry-After and no-store when city discovery is unavailable', async () => {
		engine.getCityCatalog.mockRejectedValue(new Error('catalog unavailable'));
		const response = await GET(event());
		expect(response.status).toBe(503);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('retry-after')).toBe('60');
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it.each(['stm', 'octranspo'])(
		'permanently redirects legacy ?provider=%s links to the city sitemap',
		async (provider) => {
			const response = await GET(event('?provider=' + provider));
			expect(response.status).toBe(301);
			expect(response.headers.get('location')).toBe(`/sitemaps/${provider}.xml`);
			expect(response.headers.get('cache-control')).toContain('s-maxage=14400');
			expect(engine.getCityCatalog).toHaveBeenCalledTimes(1);
			expect(engine.getScheduleEdition).not.toHaveBeenCalled();
		},
	);

	it.each(['unknown', 'sto'])('returns 404 for unknown or non-public ?provider=%s', async (id) => {
		const response = await GET(event('?provider=' + id));
		expect(response.status).toBe(404);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it.each(['?provider=BAD!', '?provider=', '?provider=stm&provider=octranspo'])(
		'returns 404 for invalid legacy query %s without calling the data service',
		async (search) => {
			const response = await GET(event(search));
			expect(response.status).toBe(404);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(engine.getCityCatalog).not.toHaveBeenCalled();
			expect(engine.getScheduleEdition).not.toHaveBeenCalled();
		},
	);

	it('keeps full-catalog proxy calls within sitemapAdmissionCost', async () => {
		const probeUrl = pathToFileURL(
			resolve(process.cwd(), '../data-proxy/scripts/probe-v2.mjs'),
		).href;
		const { sitemapAdmissionCost } = (await import(/* @vite-ignore */ probeUrl)) as {
			sitemapAdmissionCost: (cityCount: number) => number;
		};
		const response = await GET(event());
		expect(response.status).toBe(200);
		const proxyCalls =
			engine.getCityCatalog.mock.calls.length + engine.getScheduleEdition.mock.calls.length;
		expect(proxyCalls).toBe(1);
		expect(proxyCalls).toBeLessThanOrEqual(sitemapAdmissionCost(catalog.providers.length));
	});
});
