import type { RequestHandler } from './$types';
import { validCityId } from '#lib/engine/cityId.ts';
import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
import { buildSitemapXml } from '#lib/site/seoFiles.ts';
import { getCityCatalog, getScheduleEdition } from '#lib/server/engine.ts';
import { sitemapNotFound, sitemapUnavailable, sitemapXml } from '#lib/server/sitemapResponses.ts';

export const prerender = false;

export const GET: RequestHandler = async ({ params: { city }, url, request }) => {
	if (!validCityId(city)) return sitemapNotFound();

	const siteConfig = readPublicSiteConfig();
	const config = { ...siteConfig, indexing: canIndexSite(siteConfig, url.origin) };
	if (!config.indexing) return sitemapXml(buildSitemapXml(config), false);

	const ip = request.headers.get('cf-connecting-ip');
	const catalog = await getCityCatalog(ip).catch(() => null);
	if (!catalog) return sitemapUnavailable();
	if (!catalog.providers.some(({ id }) => id === city)) return sitemapNotFound();

	const edition = await getScheduleEdition(city, ip).catch(() => null);
	if (!edition) return sitemapUnavailable();

	return sitemapXml(
		buildSitemapXml(config, {
			routeIds: edition.routes.map((route) => route.id),
			stopIds: edition.stops.map((stop) => stop.id),
			providerId: city === catalog.default_provider ? undefined : city,
		}),
		true,
	);
};
