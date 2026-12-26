import type { RequestHandler } from './$types';
import { validCityId } from '#lib/engine/cityId.ts';
import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
import { buildSitemapIndexXml, citySitemapPath } from '#lib/site/seoFiles.ts';
import { getCityCatalog } from '#lib/server/engine.ts';
import {
	sitemapMoved,
	sitemapNotFound,
	sitemapUnavailable,
	sitemapXml,
} from '#lib/server/sitemapResponses.ts';

export const prerender = false;

/** The index of the city files. It reads the list of cities only, never a timetable. */
export const GET: RequestHandler = async ({ url, request }) => {
	const siteConfig = readPublicSiteConfig();
	const config = { ...siteConfig, indexing: canIndexSite(siteConfig, url.origin) };
	if (!config.indexing) return sitemapXml(buildSitemapIndexXml(config), false);

	// This address answered for one city before each city had its own file.
	const asked = url.searchParams.getAll('provider');
	const city = asked.length === 1 ? asked[0] : null;
	if (asked.length > 0 && !validCityId(city)) return sitemapNotFound();

	const catalog = await getCityCatalog(request.headers.get('cf-connecting-ip')).catch(() => null);
	if (!catalog) return sitemapUnavailable();
	if (!city) return sitemapXml(buildSitemapIndexXml(config, catalog.providers), true);
	return catalog.providers.some(({ id }) => id === city)
		? sitemapMoved(citySitemapPath(city))
		: sitemapNotFound();
};
