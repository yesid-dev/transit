import { waitUntil } from 'cloudflare:workers';
import { Duplex } from 'node:stream';
import { constants, createGzip } from 'node:zlib';
import type { RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { pathLocale } from '#lib/i18n/index.ts';
import { readRequestLocation } from '#lib/providers/requestLocation.ts';
import { canIndexSite, readPublicSiteConfig, RETIRED_SITE_HOSTS } from '#lib/site/config.ts';
import { DEPLOYMENT_IDENTITY } from '#lib/site/deployment.ts';
import { frameRouteForId, resolveScreenMode, routeStreamsRecord } from '#lib/site/frameRoutes.ts';
import { DOCUMENT_SECURITY_HEADERS } from '#lib/site/securityHeaders.ts';
import { configureTransitUi } from '#lib/ui/configure.ts';
import { preloadFont } from '@yesid/tokens/fonts';
import { injectAnnouncementBannerBoot, injectThemeBoot } from '@yesid/ui/head';
import { siteBanner } from '#lib/site/announcement.ts';
import * as publicEnv from '$app/env/public';
import { documentServerTiming, isCrawlerRequest } from '#lib/server/questionTiming.ts';
import { errorName } from '#lib/site/errorName.ts';
import { version } from '$app/env';
import reloadNotice from '#lib/pwa/reloadNotice.js?raw';

export const init: ServerInit = configureTransitUi;

export const handleError: HandleServerError = ({ kind, error, event }) => {
	if (kind === 'validation' || (kind !== 'unknown' && error.status < 500)) return;
	// Route templates, statuses and error names are code-owned. URLs, headers,
	// messages and stacks may contain address searches or other personal input and must not be persisted.
	if (kind === 'unknown') {
		console.error({
			event: 'server_error',
			route: event.route.id,
			kind,
			status: 500,
			name: errorName(error),
		});
		return;
	}
	console.error({ event: 'server_error', route: event.route.id, kind, status: error.status });
};

const HTML_EDGE_TTL_S = 120;
const LIVE_HTML_EDGE_TTL_S = 30;
// One cache per build: a page names its build's scripts, address and indexing, so no other build
// may serve it after a deploy or a rollback.
const HTML_EDGE_CACHE_NAME = `transit-html-v1-${version}`;
const HTML_EDGE_CACHE_CONTROL = `public, max-age=0, s-maxage=${HTML_EDGE_TTL_S}`;
const LIVE_HTML_EDGE_CACHE_CONTROL = `public, max-age=0, s-maxage=${LIVE_HTML_EDGE_TTL_S}`;
// Browsers revalidate every use (hooks.server.ts answers a matching ETag with 304) and may keep
// the page in the back/forward cache, which `no-store` would forbid.
const HTML_PUBLIC_CACHE_CONTROL = 'public, max-age=0, must-revalidate';
const EDGE_CACHE_STATUS = 'x-transit-edge-cache';

interface EdgeCache {
	match(request: RequestInfo | URL): Promise<Response | undefined>;
	put(request: RequestInfo | URL, response: Response): Promise<void>;
}

async function edgeCache(): Promise<EdgeCache | undefined> {
	try {
		return (await globalThis.caches?.open(HTML_EDGE_CACHE_NAME)) as EdgeCache | undefined;
	} catch {
		return undefined;
	}
}

const TRACKING_QUERY_PARAMS = new Set(['fbclid', 'gclid', 'igshid', 'mc_cid', 'mc_eid', 'ref']);

function isTrackingQueryParam(name: string): boolean {
	const normalized = name.toLowerCase();
	return normalized.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(normalized);
}

function hasTrackingQueryParams(url: URL): boolean {
	for (const key of url.searchParams.keys()) {
		if (isTrackingQueryParam(key)) return true;
	}
	return false;
}

function cacheKey(url: URL): Request {
	const normalized = new URL(url.href);
	normalized.hash = '';
	const params = new URLSearchParams();
	for (const [key, value] of normalized.searchParams) {
		if (!isTrackingQueryParam(key)) params.append(key, value);
	}
	params.sort();
	normalized.search = params.toString();
	return new Request(normalized.href, { method: 'GET' });
}

function requestBypassesHtmlCache(request: Request): boolean {
	if (request.method !== 'GET' && request.method !== 'HEAD') return true;
	if (
		request.headers.has('cookie') ||
		request.headers.has('authorization') ||
		request.headers.has('range')
	) {
		return true;
	}
	const cacheControl = request.headers.get('cache-control')?.toLowerCase() ?? '';
	return /(?:^|,)\s*no-(?:cache|store)(?:\s*(?:=|,|$))/.test(cacheControl);
}

function isHtml(response: Response): boolean {
	return (response.headers.get('content-type') ?? '').toLowerCase().includes('text/html');
}

function hasScriptNonce(response: Response): boolean {
	return response.headers.get('content-security-policy')?.includes("'nonce-") === true;
}

const NONCE_SOURCE = /'nonce-([A-Za-z0-9+/=]+)'/;

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function sha256Source(content: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content)),
	);
	let binary = '';
	for (const byte of digest) binary += String.fromCharCode(byte);
	return `'sha256-${btoa(binary)}'`;
}

function nonceInScriptSrcOnly(csp: string, nonceToken: string): boolean {
	if (csp.split(nonceToken).length !== 2) return false;
	const directive = csp
		.split(';')
		.map((part) => part.trim())
		.find((part) => part.includes(nonceToken));
	return directive != null && /^script-src(?:-elem)?(?:\s|$)/.test(directive);
}

function etagMatches(ifNoneMatch: string | null, etag: string | null): boolean {
	if (!ifNoneMatch || !etag) return false;
	const stripWeak = (tag: string) => tag.trim().replace(/^W\//, '');
	const target = stripWeak(etag);
	if (!target) return false;
	return ifNoneMatch.split(',').some((candidate) => {
		const trimmed = candidate.trim();
		return trimmed === '*' || stripWeak(trimmed) === target;
	});
}

function notModifiedResponse(response: Response): Response {
	void response.body?.cancel();
	const headers = new Headers(response.headers);
	headers.delete('content-length');
	return new Response(null, { status: 304, headers });
}

/**
 * SvelteKit's `auto` CSP gives every server render a fresh nonce, because a streamed Record page
 * adds inline scripts after its headers are sent and only a nonce can authorize them. A page that
 * arrives whole (SvelteKit sets an ETag only when nothing streams) can name each of its scripts by
 * hash instead, as a prerendered page does. Only the scripts SvelteKit marked with this response's
 * nonce are hashed, so nothing gains trust; the page then carries nothing per-request and can be
 * kept by the edge and the browser's back/forward cache. Anything unexpected (the nonce in a
 * non-script directive, in more than one directive, or on anything but closed inline scripts) keeps
 * the nonce and the page uncached.
 */
async function replaceNonceWithHashes(response: Response): Promise<Response> {
	const csp = response.headers.get('content-security-policy');
	const nonce = csp ? NONCE_SOURCE.exec(csp)?.[1] : undefined;
	const nonceToken = nonce ? `'nonce-${nonce}'` : '';
	if (
		!csp ||
		!nonce ||
		!nonceInScriptSrcOnly(csp, nonceToken) ||
		response.status !== 200 ||
		!response.body ||
		!response.headers.has('etag') ||
		!isHtml(response)
	) {
		return response;
	}
	const html = await response.text();
	const open = `<script nonce="${nonce}">`;
	const marked = new RegExp(`${escapeRegExp(open)}([\\s\\S]*?)</script>`, 'g');
	const hashes = new Set<string>();
	let matchedCount = 0;
	for (const [, content = ''] of html.matchAll(marked)) {
		matchedCount += 1;
		hashes.add(await sha256Source(content));
	}
	const openCount = html.split(open).length - 1;
	const body = html.replaceAll(open, '<script>');
	const headers = new Headers(response.headers);
	if (matchedCount !== openCount || body.includes(nonce)) {
		return new Response(html, {
			status: response.status,
			statusText: response.statusText,
			headers,
		});
	}
	const sources = [...hashes].filter((hash) => !csp.includes(hash));
	headers.set(
		'content-security-policy',
		csp.replace(nonceToken, sources.join(' ')).replace(/ {2,}/g, ' ').replace(/ ;/g, ';').trim(),
	);
	// The nonce made every render's ETag unique; the hashed page can now be revalidated.
	headers.set('etag', `"${(await sha256Source(body)).slice(8, -1)}"`);
	headers.delete('content-length');
	return new Response(body, { status: response.status, statusText: response.statusText, headers });
}

function responseCanEnterHtmlCache(response: Response): boolean {
	if (
		response.status !== 200 ||
		!isHtml(response) ||
		response.headers.has('set-cookie') ||
		hasScriptNonce(response)
	)
		return false;
	const cacheControl = response.headers.get('cache-control')?.toLowerCase() ?? '';
	if (/(?:^|,)\s*(?:private|no-cache|no-store)(?:\s*(?:=|,|$))/.test(cacheControl)) return false;
	return response.headers.get('vary')?.trim() !== '*';
}

function mutableResponse(response: Response, head = false): Response {
	if (head) void response.body?.cancel();
	return new Response(head ? null : response.body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
}

function acceptsGzip(request: Request): boolean {
	// Cloudflare can replace Accept-Encoding before it reaches the Worker.
	const clientEncoding = (request as Request & { cf?: { clientAcceptEncoding?: string } }).cf
		?.clientAcceptEncoding;
	const header = clientEncoding ?? request.headers.get('accept-encoding');
	const weights = new Map<string, number>();
	for (const entry of header?.toLowerCase().split(',') ?? []) {
		const match = /^\s*([\w*-]+)\s*(?:;\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(
			entry,
		);
		const [, coding, quality] = match ?? [];
		if (coding) weights.set(coding, quality == null ? 1 : Number(quality));
	}
	const gzip = weights.get('gzip') ?? weights.get('*') ?? 0;
	return gzip > 0 && gzip >= (weights.get('identity') ?? 0);
}

function streamedResponse(response: Response, request: Request): Response {
	response.headers.set('cache-control', 'no-store, no-transform');
	response.headers.set('content-encoding', 'identity');
	if (response.status !== 200 || (request.method !== 'GET' && request.method !== 'HEAD'))
		return response;

	const vary = response.headers
		.get('vary')
		?.toLowerCase()
		.split(',')
		.map((name) => name.trim());
	if (!vary?.includes('*') && !vary?.includes('accept-encoding'))
		response.headers.append('vary', 'Accept-Encoding');
	if (!response.body || !acceptsGzip(request)) return response;

	// Make each SvelteKit chunk decodable before the next one is ready.
	const gzip = Duplex.toWeb(createGzip({ level: 1, flush: constants.Z_SYNC_FLUSH }));
	response.headers.set('content-encoding', 'gzip');
	response.headers.delete('content-length');
	response.headers.delete('etag');
	return new Response(response.body.pipeThrough<Uint8Array>(gzip), {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
		encodeBody: 'manual',
	} as ResponseInit & { encodeBody: 'manual' });
}

function applyDocumentHeaders(response: Response, url: URL): void {
	for (const [name, value] of Object.entries(DOCUMENT_SECURITY_HEADERS)) {
		response.headers.set(name, value);
	}

	// Version and preview URLs live on workers.dev and must never be indexed.
	if (!canIndexSite(readPublicSiteConfig(), url.origin)) {
		response.headers.set('x-robots-tag', 'noindex, nofollow');
	}
}

/**
 * A page asked for on a retired address moves to the same path and query on the configured site.
 * Tabs opened there earlier still call their own origin for data, APIs and analytics, which a
 * redirect to another origin would break, and deploy checks read /health without following one.
 * Static files and the data proxy's older routes on that address never reach this hook.
 */
function retiredHostRedirect({
	url,
	request,
	isDataRequest,
}: Pick<RequestEvent, 'url' | 'request' | 'isDataRequest'>): Response | undefined {
	if (!RETIRED_SITE_HOSTS.has(url.hostname)) return undefined;
	const { siteOrigin } = readPublicSiteConfig();
	if (new URL(siteOrigin).hostname === url.hostname) return undefined;
	if ((request.method !== 'GET' && request.method !== 'HEAD') || isDataRequest) return undefined;
	if (/^\/(?:api|relay)\/|^\/health$/.test(url.pathname)) return undefined;
	const headers = new Headers({
		location: `${siteOrigin}${url.pathname}${url.search}`,
		'cache-control': 'no-store',
	});
	const hsts = DOCUMENT_SECURITY_HEADERS['Strict-Transport-Security'];
	if (hsts && url.protocol === 'https:') headers.set('strict-transport-security', hsts);
	// Moved for good, as search engines ask of a new address. `no-store` keeps browsers from holding
	// on to it, so a rollback still takes effect at once.
	return new Response(null, { status: 301, headers });
}

export const handle: Handle = async ({ event, resolve }) => {
	const moved = retiredHostRedirect(event);
	if (moved) return moved;

	event.locals.approximateLocation = readRequestLocation(event.request);
	const streamedRecord = routeStreamsRecord(event.route.id, event.url);
	const crawler = isCrawlerRequest(event.request);
	const automaticSelection =
		event.locals.approximateLocation != null &&
		event.route.id?.startsWith('/[[lang=locale]]') === true &&
		!event.url.searchParams.has('provider');

	const lang = pathLocale(event.url.pathname);
	event.locals.locale = lang;
	const cache = await edgeCache();
	const cacheBypassed =
		streamedRecord ||
		automaticSelection ||
		event.isDataRequest ||
		cache == null ||
		requestBypassesHtmlCache(event.request);
	const key = cacheBypassed ? null : cacheKey(event.url);

	if (cache != null && key != null) {
		let hit: Response | undefined;
		try {
			hit = await cache.match(key);
		} catch {
			// Edge cache is an optimization. SSR remains the fail-open authority.
		}
		if (hit != null && responseCanEnterHtmlCache(hit)) {
			const response = mutableResponse(hit, event.request.method === 'HEAD');
			applyDocumentHeaders(response, event.url);
			response.headers.set('cache-control', HTML_PUBLIC_CACHE_CONTROL);
			response.headers.set(EDGE_CACHE_STATUS, 'HIT');
			if (etagMatches(event.request.headers.get('if-none-match'), response.headers.get('etag'))) {
				return notModifiedResponse(response);
			}
			return response;
		}
	}

	const resolved = await resolve(event, {
		transformPageChunk: ({ html }) =>
			injectAnnouncementBannerBoot(
				injectThemeBoot(
					html
						.replace('%lang%', lang)
						.replace('%transit.shortName%', DEPLOYMENT_IDENTITY.shortName)
						.replace('%transit.appVersion%', encodeURIComponent(version))
						.replace('%transit.reloadBoot%', () => `<script>${reloadNotice}</script>`),
				),
				siteBanner(publicEnv.PUBLIC_SITE_STAGE)?.id,
			),
		preload: ({ type, path }) => type !== 'font' || preloadFont(path),
	});
	let response = mutableResponse(
		streamedRecord ? resolved : await replaceNonceWithHashes(resolved),
		event.request.method === 'HEAD',
	);
	if ((streamedRecord || event.locals.waiting) && response.ok) {
		response = streamedResponse(response, event.request);
	} else if (automaticSelection || response.status === 307 || hasScriptNonce(response)) {
		// Temporary redirects (geo selection, Day-1 Live default) and streamed pages that still
		// carry this response's nonce stay uncached.
		response.headers.set('cache-control', 'no-store');
	}

	applyDocumentHeaders(response, event.url);
	// The questions this response asked: those answered before its headers, and those still waiting.
	const timing = documentServerTiming(event.request);
	if (timing) response.headers.append('server-timing', timing);

	if (cache != null) {
		if (
			key != null &&
			!crawler &&
			!hasTrackingQueryParams(event.url) &&
			event.request.method === 'GET' &&
			responseCanEnterHtmlCache(response)
		) {
			const stored = response.clone();
			const isLiveView = resolveScreenMode(frameRouteForId(event.route.id), event.url) === 'live';
			stored.headers.set(
				'cache-control',
				isLiveView ? LIVE_HTML_EDGE_CACHE_CONTROL : HTML_EDGE_CACHE_CONTROL,
			);
			stored.headers.delete(EDGE_CACHE_STATUS);
			// A cached copy answers later requests without asking: its timing is not theirs.
			stored.headers.delete('server-timing');
			const write = cache.put(key, stored).catch(() => undefined);
			waitUntil(write);
			response.headers.set('cache-control', HTML_PUBLIC_CACHE_CONTROL);
			response.headers.set(EDGE_CACHE_STATUS, 'MISS');
		} else {
			response.headers.set(EDGE_CACHE_STATUS, 'BYPASS');
		}
	}
	if (
		(event.request.method === 'GET' || event.request.method === 'HEAD') &&
		response.status === 200 &&
		etagMatches(event.request.headers.get('if-none-match'), response.headers.get('etag'))
	) {
		return notModifiedResponse(response);
	}
	return response;
};
