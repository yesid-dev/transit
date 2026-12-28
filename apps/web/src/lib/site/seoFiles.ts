import type { PublicSiteConfig } from './config';
import { localizeHref } from '#lib/i18n/index.ts';
import {
	FOOTER_INFO_NAV,
	NAV_GROUPS,
	NAV_ITEMS,
	SEARCH_LABEL,
	YESID_HOUSE_LINK,
} from '#lib/content/nav.ts';
import { resolveRouteSeo } from '#lib/seo/routeSeo.ts';
import { rankingKinds, rankingPathForKind } from '#lib/features/rankings/rankingUrls.ts';
import { providers as publishedNetworks } from '../../../static/og/manifest.json';
import {
	emitAlternateSitemapEntries,
	emitSitemapDocument,
	robotsTxt,
	xmlEscape,
} from '@yesid/seo-kit/sitemap';
import { PRODUCT_NAME } from './deployment.ts';

export { toW3CDate } from '@yesid/seo-kit/sitemap';

export const PATHS = [
	'/',
	'/map',
	'/lines',
	'/stops',
	'/vehicles',
	'/blocks',
	'/network',
	'/search',
	'/metrics',
	'/download',
	'/status',
	...rankingKinds.map(rankingPathForKind),
	'/receipt',
	'/schedule-changes',
	'/fleet-supply',
	'/alerts',
	'/privacy',
	'/terms',
	'/accessibility',
	'/roadmap',
] as const;

export const SITEMAP_URL_CAP = 50_000;

const ROUTE_PREFIX = '/lines/';
const STOP_PREFIX = '/stop/';

function entityPath(prefix: string, id: string): string {
	return `${prefix}${encodeURIComponent(id)}`;
}

export function citySitemapPath(cityId: string): string {
	return `/sitemaps/${encodeURIComponent(cityId)}.xml`;
}

export interface SitemapEntities {
	readonly routeIds?: readonly string[];
	readonly stopIds?: readonly string[];
	readonly entityLastmod?: string | null;
	readonly staticLastmod?: string | null;
	readonly providerId?: string;
}

const PRIVATE_PATHS = ['/_kit', '/fr/_kit', '/api/'];
// High-cardinality entity pages and query-parameterized date/filter copies multiply crawler hits
// across tens of thousands of stops, vehicles and departures without adding useful search coverage.
const CRAWLER_DISALLOW_PATHS = [
	'/stop/',
	'/fr/stop/',
	'/vehicle/',
	'/fr/vehicle/',
	'/departure/',
	'/fr/departure/',
	'/trip/',
	'/fr/trip/',
	'/*recordFrom=',
	'/*recordTo=',
	'/*dayType=',
	'/*timeBand=',
	'/*period=',
	'/*frameMode=',
];
// They draw the card of a link that someone shares, and such a link may carry dates or entity IDs.
const LINK_PREVIEW_AGENTS = [
	'facebookexternalhit',
	'Twitterbot',
	'LinkedInBot',
	'Slackbot',
	'Discordbot',
	'TelegramBot',
	'WhatsApp',
	'redditbot',
	'Bluesky Cardyb',
];

export function buildRobotsTxt(config: PublicSiteConfig): string {
	const everyone = robotsTxt({
		// Crawlers must be able to read the noindex response header.
		indexing: true,
		sitemap: config.indexing ? `${config.siteOrigin}/sitemap.xml` : undefined,
		// High-cardinality entity pages and dated/filtered copies multiply crawler work without end.
		disallow: [...PRIVATE_PATHS, ...CRAWLER_DISALLOW_PATHS],
	});
	const linkPreviews = [
		...LINK_PREVIEW_AGENTS.map((agent) => `User-agent: ${agent}`),
		'Allow: /',
		...PRIVATE_PATHS.map((path) => `Disallow: ${path}`),
	];
	return `${everyone.trimEnd()}\n\n${linkPreviews.join('\n')}\n`;
}

export function buildLlmsTxt(
	config: PublicSiteConfig,
	dataOrigin = 'https://data.yesid.dev',
): string {
	const origin = config.siteOrigin.replace(/\/$/, '');
	const apiOrigin = dataOrigin.replace(/\/$/, '');
	const apiHost = new URL(apiOrigin).host;
	const networks = publishedNetworks
		.map((provider) => `${provider.labels.en.city} ${provider.labels.en.operator}`)
		.join(', ');
	const lines: string[] = [
		`# ${PRODUCT_NAME}`,
		'',
		`> An independent public record of transit service delivered (${networks}) built from archived GTFS timetables and GTFS-Realtime feeds. Bilingual (English at /, French at /fr).`,
		'',
	];
	for (const group of NAV_GROUPS) {
		lines.push(`## ${group.label.en}`);
		lines.push('');
		for (const item of NAV_ITEMS.filter((entry) => entry.group === group.key)) {
			const seo = resolveRouteSeo(`${origin}${item.href}`, 'en');
			const description =
				item.key === 'repeatOffenders'
					? 'Individual departures and vehicles ranked by repeated lateness across the chosen period.'
					: seo.description;
			lines.push(`- [${item.label.en}](${origin}${item.href}): ${description}`);
		}
		if (group.key === 'explore') {
			const searchSeo = resolveRouteSeo(`${origin}/search`, 'en');
			lines.push(`- [${SEARCH_LABEL.en}](${origin}/search): ${searchSeo.description}`);
		}
		if (group.key === 'about') {
			lines.push(
				`- [${YESID_HOUSE_LINK.label.en}](${YESID_HOUSE_LINK.href.en}): Independent portfolio and tools by Yesid.`,
			);
		}
		lines.push('');
	}
	lines.push(`## Public data API (${apiHost}/v2)`);
	lines.push('');
	lines.push(
		`- [City catalog](${apiOrigin}/v2/cities): Public providers, record windows, cleaning version and capabilities.`,
	);
	lines.push(
		`- [Method catalog](${apiOrigin}/v2/how-we-measure): Bilingual definitions, units, minimum samples and limits for all Record measures and operational diagnostics.`,
	);
	lines.push(
		`- Record questions: \`GET ${apiOrigin}/v2/{city}/measure\`, \`/ranking\`, \`/data-health\`, \`/missing-data\`, \`/gps-integrity\`, \`/schedule-diff\`, \`/fleet-supply\`, \`/blocks\`, \`/live\`, \`/live-trips\`, \`/live-arrivals\`, and \`/download\`.`,
	);
	lines.push(
		`- Multi-stop live arrivals (CORS \`*\`, for e-ink displays, Home Assistant, and add-ons): \`GET ${apiOrigin}/v2/{city}/live-arrivals?stops=STOP_1,STOP_2&lines=LINE_1&limit=12\`.`,
	);
	lines.push('');
	lines.push('## Open Data (Frozen DuckLake and Parquet)');
	lines.push('');
	lines.push(
		`- [Open Data catalog](${apiOrigin}/v2/open-data/catalog.json): Machine-readable manifest of public cities, date coverage, 8 clean Parquet table schemas, licences, live API templates, and starter SQL queries.`,
	);
	lines.push(
		`- Frozen DuckLake catalog (DuckDB 2.0 / DuckLake 1.1, read-only over HTTPS Range requests): \`ATTACH 'ducklake:${apiOrigin}/v2/open-data/catalog.ducklake' AS transit (READ_ONLY);\``,
	);
	lines.push(
		`- Direct Range-cached Parquet files (CORS \`*\`): \`${apiOrigin}/v2/open-data/files/{city}/{YYYY-MM-DD}/v{cleaning_version}/{table}.parquet\` (\`stop_events\`, \`trip_days\`, \`scheduled_stop_times\`, \`vehicle_positions\`, \`feed_polls\`, \`prediction_samples\`, \`segment_runs\`, \`alerts\`).`,
	);
	lines.push(
		`- [In-browser SQL Explorer](${origin}/download#sql-explorer): Run SQL queries against clean Parquet tables directly in the browser with DuckDB-WASM.`,
	);
	lines.push('');
	lines.push('## Legal and project info');
	lines.push('');
	for (const item of FOOTER_INFO_NAV) {
		const seo = resolveRouteSeo(`${origin}${item.href}`, 'en');
		lines.push(`- [${item.label.en}](${origin}${item.href}): ${seo.description}`);
	}
	lines.push('');
	return lines.join('\n');
}

function localizedEntries(
	siteOrigin: string,
	path: string,
	lastmod: string | null,
	providerId?: string,
): string[] {
	const en = `${siteOrigin}${localizeHref(path, 'en', providerId)}`;
	const fr = `${siteOrigin}${localizeHref(path, 'fr', providerId)}`;
	return emitAlternateSitemapEntries({
		variants: [
			{ hreflang: 'en', href: en },
			{ hreflang: 'fr', href: fr },
		],
		xDefaultHref: en,
		lastmod,
		emptyElementStyle: 'compact',
	});
}

export function _sitemapEntries(
	siteOrigin: string,
	staticLastmod: string | null = null,
	providerId?: string,
): string[] {
	return PATHS.flatMap((path) => localizedEntries(siteOrigin, path, staticLastmod, providerId));
}

export function _entitySitemapEntries(
	siteOrigin: string,
	prefix: string,
	ids: readonly string[],
	entityLastmod: string | null = null,
	providerId?: string,
): string[] {
	return ids.flatMap((id) =>
		localizedEntries(siteOrigin, entityPath(prefix, id), entityLastmod, providerId),
	);
}

export function buildSitemapIndexXml(
	config: PublicSiteConfig,
	cities: readonly { readonly id: string }[] = [],
): string {
	const files = (config.indexing ? cities : []).map(
		({ id }) =>
			`  <sitemap>\n    <loc>${xmlEscape(`${config.siteOrigin}${citySitemapPath(id)}`)}</loc>\n  </sitemap>`,
	);
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
		...files,
		'</sitemapindex>',
		'',
	].join('\n');
}

export function buildSitemapXml(
	config: PublicSiteConfig,
	cities: SitemapEntities | readonly SitemapEntities[] = [],
): string {
	const urls = config.indexing
		? collectUrlBlocks(config.siteOrigin, 'length' in cities ? cities : [cities])
		: [];

	return emitSitemapDocument(urls, { trailingNewline: true });
}

function collectUrlBlocks(siteOrigin: string, cities: readonly SitemapEntities[]): string[] {
	const staticBlocks = (cities.length ? cities : [{}]).flatMap((city) =>
		_sitemapEntries(siteOrigin, city.staticLastmod, city.providerId),
	);
	const routeBlocks = cities.flatMap((city) =>
		_entitySitemapEntries(
			siteOrigin,
			ROUTE_PREFIX,
			city.routeIds ?? [],
			city.entityLastmod,
			city.providerId,
		),
	);
	const stopBlocks = cities.flatMap((city) =>
		_entitySitemapEntries(
			siteOrigin,
			STOP_PREFIX,
			city.stopIds ?? [],
			city.entityLastmod,
			city.providerId,
		),
	);

	const all = [...staticBlocks, ...routeBlocks, ...stopBlocks];
	if (all.length <= SITEMAP_URL_CAP) return all;

	const head = [...staticBlocks, ...routeBlocks];
	if (head.length >= SITEMAP_URL_CAP) return head.slice(0, SITEMAP_URL_CAP);
	const remaining = SITEMAP_URL_CAP - head.length;
	const evenRemaining = remaining - (remaining % 2);
	return [...head, ...stopBlocks.slice(0, evenRemaining)];
}
