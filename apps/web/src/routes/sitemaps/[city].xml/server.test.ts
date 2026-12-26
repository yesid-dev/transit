import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import catalog from '../../../../e2e/providers.json';
import { DEFAULT_SITE_ORIGIN } from '#lib/site/address.ts';
import { SITEMAP_URL_CAP, buildSitemapXml } from '#lib/site/seoFiles.ts';
import { GET } from './+server';

const engine = vi.hoisted(() => ({ getCityCatalog: vi.fn(), getScheduleEdition: vi.fn() }));
vi.mock('#lib/server/engine.ts', () => engine);
vi.mock('#lib/site/config.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/config.ts')>()),
	readPublicSiteConfig: () => ({ siteOrigin: DEFAULT_SITE_ORIGIN, indexing: true }),
}));

const origin = DEFAULT_SITE_ORIGIN;

function event(city: string, requestOrigin = origin) {
	const url = new URL(`${requestOrigin}/sitemaps/${city}.xml`);
	const request = new Request(url);
	return { params: { city }, url, request } as Parameters<typeof GET>[0];
}

beforeEach(() => {
	engine.getCityCatalog.mockReset().mockResolvedValue(catalog);
	engine.getScheduleEdition.mockReset().mockImplementation(async (id: string) => ({
		routes: [{ id: id === 'stm' ? '11' : '5' }],
		stops: [{ id: id === 'stm' ? '10001' : 'OC1' }],
	}));
});

describe('sitemaps/[city].xml', () => {
	it('publishes an empty urlset and performs no backend reads on a non-indexable host', async () => {
		const response = await GET(event('stm', 'https://transit1.yesid.dev'));
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/xml');
		expect(response.headers.get('cache-control')).toBe('no-store');
		const xml = await response.text();
		expect(xml).toContain('<urlset ');
		expect(xml).not.toContain('<loc>');
		expect(engine.getCityCatalog).not.toHaveBeenCalled();
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it('emits the exact current urlset without ?provider= for the default city', async () => {
		const response = await GET(event('stm'));
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/xml');
		expect(response.headers.get('cache-control')).toContain('s-maxage=14400');
		const xml = await response.text();
		const expected = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{ routeIds: ['11'], stopIds: ['10001'] },
		);
		expect(xml).toBe(expected);
		expect(xml).toContain(`<loc>${origin}/</loc>`);
		expect(xml).toContain(`<loc>${origin}/fr</loc>`);
		expect(xml).toContain(`<loc>${origin}/lines/11</loc>`);
		expect(xml).toContain(`<loc>${origin}/fr/stop/10001</loc>`);
		expect(xml).toContain(`hreflang="x-default" href="${origin}/lines/11"`);
		expect(xml).not.toContain('provider=');
		expect(engine.getScheduleEdition).toHaveBeenCalledTimes(1);
		expect(engine.getScheduleEdition).toHaveBeenCalledWith('stm', null);
	});

	it('emits the exact current urlset with ?provider=<id> for another public city', async () => {
		const response = await GET(event('octranspo'));
		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toContain('s-maxage=14400');
		const xml = await response.text();
		const expected = buildSitemapXml(
			{ siteOrigin: origin, indexing: true },
			{ routeIds: ['5'], stopIds: ['OC1'], providerId: 'octranspo' },
		);
		expect(xml).toBe(expected);
		expect(xml).toContain(`<loc>${origin}/?provider=octranspo</loc>`);
		expect(xml).toContain(`<loc>${origin}/fr?provider=octranspo</loc>`);
		expect(xml).toContain(`<loc>${origin}/lines/5?provider=octranspo</loc>`);
		expect(xml).toContain(`hreflang="fr" href="${origin}/fr/stop/OC1?provider=octranspo"`);
		expect(xml).toContain(`hreflang="x-default" href="${origin}/stop/OC1?provider=octranspo"`);
		expect(engine.getScheduleEdition).toHaveBeenCalledTimes(1);
		expect(engine.getScheduleEdition).toHaveBeenCalledWith('octranspo', null);
	});

	it.each(['unknown', 'sto'])(
		'returns 404 for unknown or non-public city %s without requesting a timetable',
		async (city) => {
			const response = await GET(event(city));
			expect(response.status).toBe(404);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(engine.getScheduleEdition).not.toHaveBeenCalled();
		},
	);

	it.each(['BAD!', '../stm', 'stm.xml', ''])(
		'returns 404 for invalid city name %j without calling the data service',
		async (city) => {
			const response = await GET(event(city));
			expect(response.status).toBe(404);
			expect(response.headers.get('cache-control')).toBe('no-store');
			expect(engine.getCityCatalog).not.toHaveBeenCalled();
			expect(engine.getScheduleEdition).not.toHaveBeenCalled();
		},
	);

	it('returns 503 with Retry-After and no-store when the city timetable cannot be read, then caches on recovery', async () => {
		engine.getScheduleEdition.mockResolvedValueOnce(null);
		const failed = await GET(event('stm'));
		expect(failed.status).toBe(503);
		expect(failed.headers.get('cache-control')).toBe('no-store');
		expect(failed.headers.get('retry-after')).toBe('60');

		engine.getScheduleEdition.mockRejectedValueOnce(new Error('timeout'));
		const errored = await GET(event('stm'));
		expect(errored.status).toBe(503);
		expect(errored.headers.get('cache-control')).toBe('no-store');
		expect(errored.headers.get('retry-after')).toBe('60');

		const recovered = await GET(event('stm'));
		expect(recovered.status).toBe(200);
		expect(recovered.headers.get('cache-control')).toContain('s-maxage=14400');
		expect(await recovered.text()).toContain(`<loc>${origin}/lines/11</loc>`);
	});

	it('returns 503 with Retry-After and no-store when city discovery fails', async () => {
		engine.getCityCatalog.mockRejectedValue(new Error('catalog unavailable'));
		const response = await GET(event('stm'));
		expect(response.status).toBe(503);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('retry-after')).toBe('60');
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it('keeps a single huge city within the 50,000 URL cap while keeping static pages and lines', async () => {
		const overByStops = SITEMAP_URL_CAP / 2 + 100;
		engine.getScheduleEdition.mockResolvedValue({
			routes: [{ id: '11' }, { id: '747' }],
			stops: Array.from({ length: overByStops }, (_, i) => ({ id: `s${i}` })),
		});
		const response = await GET(event('stm'));
		expect(response.status).toBe(200);
		const xml = await response.text();
		const locCount = (xml.match(/<loc>/g) ?? []).length;
		expect(locCount).toBeLessThanOrEqual(SITEMAP_URL_CAP);
		expect(locCount % 2).toBe(0);
		expect(xml).toContain(`<loc>${origin}/</loc>`);
		expect(xml).toContain(`<loc>${origin}/lines/11</loc>`);
		expect(xml).toContain(`<loc>${origin}/lines/747</loc>`);
		expect(xml).toContain(`<loc>${origin}/stop/s0</loc>`);
		expect(xml).not.toContain(`<loc>${origin}/stop/s${overByStops - 1}</loc>`);
	});

	it('stays within CITY_SITEMAP_ADMISSION_COST proxy calls', async () => {
		const probeUrl = pathToFileURL(
			resolve(process.cwd(), '../data-proxy/scripts/probe-v2.mjs'),
		).href;
		const { CITY_SITEMAP_ADMISSION_COST } = (await import(/* @vite-ignore */ probeUrl)) as {
			CITY_SITEMAP_ADMISSION_COST: number;
		};
		const response = await GET(event('stm'));
		expect(response.status).toBe(200);
		const proxyCalls =
			engine.getCityCatalog.mock.calls.length + engine.getScheduleEdition.mock.calls.length;
		expect(proxyCalls).toBeLessThanOrEqual(CITY_SITEMAP_ADMISSION_COST);
	});
});
