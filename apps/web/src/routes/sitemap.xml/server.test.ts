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
	engine.getScheduleEdition.mockReset().mockImplementation(async (id: string) => ({
		routes: [{ id: id === 'stm' ? '11' : '5' }],
		stops: [{ id: id === 'stm' ? '10001' : 'OC1' }],
	}));
});

describe('sitemap.xml', () => {
	it('publishes no URLs and performs no catalog reads on the review alias', async () => {
		const response = await GET(event('', 'https://transit1.yesid.dev'));
		expect(response.status).toBe(200);
		expect(await response.text()).not.toContain('<loc>');
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(engine.getCityCatalog).not.toHaveBeenCalled();
	});

	it('lists bilingual addresses from every city’s clean schedule edition', async () => {
		const response = await GET(event());
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/xml');
		const xml = await response.text();
		expect(xml).toContain('<loc>' + origin + '/fr/lines/11</loc>');
		expect(xml).toContain('<loc>' + origin + '/stop/10001</loc>');
		expect(xml).toContain('<loc>' + origin + '/lines/5?provider=octranspo</loc>');
		expect(xml).toContain('hreflang="fr" href="' + origin + '/fr/stop/OC1?provider=octranspo"');
		expect(xml).not.toContain('provider=sto');
	});

	it('keeps another city’s addresses and restores normal caching when the schedule recovers', async () => {
		engine.getScheduleEdition.mockImplementation(async (id) =>
			id === 'stm' ? null : { routes: [{ id: '5' }], stops: [] },
		);
		const degraded = await GET(event());
		expect(degraded.headers.get('cache-control')).toBe('no-store');
		const xml = await degraded.text();
		expect(xml).toContain('/lines/5?provider=octranspo');
		expect(xml).not.toContain('/lines/11');
		engine.getScheduleEdition.mockResolvedValue({ routes: [{ id: '11' }], stops: [] });
		const recovered = await GET(event());
		expect(recovered.headers.get('cache-control')).toContain('s-maxage=14400');
		expect(await recovered.text()).toContain('/lines/11');
	});

	it.each(['unknown', 'sto'])('normalizes %s before requesting a schedule', async (provider) => {
		const response = await GET(event('?provider=' + provider));
		expect(response.status).toBe(307);
		expect(response.headers.get('location')).toBe('/sitemap.xml?provider=stm');
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

	it('falls back to static routes when city discovery is unavailable', async () => {
		engine.getCityCatalog.mockRejectedValue(new Error('catalog unavailable'));
		const response = await GET(event());
		expect(response.headers.get('cache-control')).toBe('no-store');
		const xml = await response.text();
		expect(xml).toContain('<loc>' + origin + '/vehicles</loc>');
		expect(xml).not.toContain('/lines/');
		expect(engine.getScheduleEdition).not.toHaveBeenCalled();
	});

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
		expect(proxyCalls).toBeLessThanOrEqual(sitemapAdmissionCost(catalog.providers.length));
	});
});
