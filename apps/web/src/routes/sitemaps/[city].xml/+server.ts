import type { RequestHandler } from './$types';
import { validCityId } from '#lib/engine/cityId.ts';
import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
import { SITEMAP_CACHE_CONTROL, buildSitemapXml } from '#lib/site/seoFiles.ts';
import { getCityCatalog, getScheduleEdition } from '#lib/server/engine.ts';

export const prerender = false;

const RETRY_AFTER_SECONDS = '60';

function unavailable(): Response {
	return new Response('Sitemap temporarily unavailable\n', {
		status: 503,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
			'retry-after': RETRY_AFTER_SECONDS,
		},
	});
}

export const GET: RequestHandler = async (event) => {
	const city = event.params.city;
	if (!validCityId(city)) {
		return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
	}

	const siteConfig = readPublicSiteConfig();
	const config = { ...siteConfig, indexing: canIndexSite(siteConfig, event.url.origin) };
	if (!config.indexing) {
		return new Response(buildSitemapXml(config), {
			headers: {
				'content-type': 'application/xml; charset=utf-8',
				// The empty sitemap of a host that must not be indexed is never kept: the host may change role.
				'cache-control': 'no-store',
			},
		});
	}

	const ip = event.request.headers.get('cf-connecting-ip');
	let catalog;
	try {
		catalog = await getCityCatalog(ip);
	} catch {
		return unavailable();
	}

	if (!catalog.providers.some(({ id }) => id === city)) {
		return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
	}

	const edition = await getScheduleEdition(city, ip).catch(() => null);
	if (!edition) {
		// A 200 without routes or stops would tell crawlers this city's pages vanished.
		return unavailable();
	}

	const xml = buildSitemapXml(config, {
		routeIds: edition.routes.map((route) => route.id),
		stopIds: edition.stops.map((stop) => stop.id),
		providerId: city === catalog.default_provider ? undefined : city,
	});
	return new Response(xml, {
		headers: {
			'content-type': 'application/xml; charset=utf-8',
			'cache-control': SITEMAP_CACHE_CONTROL,
		},
	});
};
