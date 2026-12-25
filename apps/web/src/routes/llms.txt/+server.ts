import type { RequestHandler } from './$types';
import { QUESTION_ORIGIN } from '#lib/server/engineQuestion.ts';
import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
import { buildLlmsTxt } from '#lib/site/seoFiles.ts';

export const prerender = false;

export const GET: RequestHandler = ({ url }) => {
	const config = readPublicSiteConfig();
	const indexing = canIndexSite(config, url.origin);
	return new Response(buildLlmsTxt({ ...config, indexing }, QUESTION_ORIGIN), {
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			// As for the sitemap: what a host answers while it must not be indexed is never kept.
			'cache-control': indexing ? 'public, max-age=3600, s-maxage=14400' : 'no-store',
		},
	});
};
