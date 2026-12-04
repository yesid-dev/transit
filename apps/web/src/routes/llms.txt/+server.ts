import type { RequestHandler } from './$types';
import { QUESTION_ORIGIN } from '#lib/server/engineQuestion.ts';
import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
import { buildLlmsTxt } from '#lib/site/seoFiles.ts';

export const prerender = false;

export const GET: RequestHandler = ({ url }) => {
	const config = readPublicSiteConfig();
	return new Response(
		buildLlmsTxt({ ...config, indexing: canIndexSite(config, url.origin) }, QUESTION_ORIGIN),
		{
			headers: {
				'content-type': 'text/plain; charset=utf-8',
				'cache-control': 'public, max-age=3600, s-maxage=14400',
			},
		},
	);
};
