const SITEMAP_CACHE_CONTROL = 'public, max-age=3600, s-maxage=14400';

export function sitemapXml(xml: string, indexing: boolean): Response {
	return new Response(xml, {
		headers: {
			'content-type': 'application/xml; charset=utf-8',
			// The empty sitemap of a host that must not be indexed is never kept: the host may change role.
			'cache-control': indexing ? SITEMAP_CACHE_CONTROL : 'no-store',
		},
	});
}

export function sitemapMoved(location: string): Response {
	return new Response(null, {
		status: 301,
		headers: { location, 'cache-control': SITEMAP_CACHE_CONTROL },
	});
}

export function sitemapNotFound(): Response {
	return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
}

/** A crawler comes back after this. A short list with a 200 would tell it that the pages are gone. */
export function sitemapUnavailable(): Response {
	return new Response('Sitemap temporarily unavailable\n', {
		status: 503,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
			'retry-after': '60',
		},
	});
}
