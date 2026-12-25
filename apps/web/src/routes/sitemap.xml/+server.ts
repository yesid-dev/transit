import type { RequestHandler } from './$types';
import { validCityId } from '#lib/engine/cityId.ts';
import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
import {
	SITEMAP_CACHE_CONTROL,
	buildSitemapIndexXml,
	citySitemapPath,
} from '#lib/site/seoFiles.ts';
import { getCityCatalog } from '#lib/server/engine.ts';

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
	const siteConfig = readPublicSiteConfig();
	const config = { ...siteConfig, indexing: canIndexSite(siteConfig, event.url.origin) };
	if (!config.indexing) {
		return new Response(buildSitemapIndexXml(config), {
			headers: {
				'content-type': 'application/xml; charset=utf-8',
				// The empty sitemap of a host that must not be indexed is never kept: the host may change role.
				'cache-control': 'no-store',
			},
		});
	}

	const requestedProviders = event.url.searchParams.getAll('provider');
	if (requestedProviders.length > 0) {
		const requested = requestedProviders.length === 1 ? requestedProviders[0] : null;
		if (!validCityId(requested)) {
			return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
		}
		try {
			const catalog = await getCityCatalog(event.request.headers.get('cf-connecting-ip'));
			if (!catalog.providers.some(({ id }) => id === requested)) {
				return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
			}
			// Keep old ?provider= links working by pointing permanently at the city file.
			return new Response(null, {
				status: 301,
				headers: {
					location: citySitemapPath(requested),
					'cache-control': SITEMAP_CACHE_CONTROL,
				},
			});
		} catch {
			return unavailable();
		}
	}

	try {
		const catalog = await getCityCatalog(event.request.headers.get('cf-connecting-ip'));
		const xml = buildSitemapIndexXml(
			config,
			catalog.providers.map(({ id }) => ({ id })),
		);
		return new Response(xml, {
			headers: {
				'content-type': 'application/xml; charset=utf-8',
				'cache-control': SITEMAP_CACHE_CONTROL,
			},
		});
	} catch {
		return unavailable();
	}
};
