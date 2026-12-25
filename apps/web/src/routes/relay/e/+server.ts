// Plausible events arrive here from Transit's own address, so blockers of plausible.io don't drop
// them. The relay forwards each one to Plausible once, with the visitor's IP and user agent.

import * as env from '$app/env/public';
import { sanitizeAnalyticsUrl } from '@yesid/analytics/client';
import { RELAY_MAX_BODY_BYTES, relayAnalyticsEvent } from '@yesid/analytics/relay';
import {
	ANALYTICS_DIMENSIONS,
	ANALYTICS_EVENTS,
	LINK_PLACEMENTS,
	MAP_ENTRY_PLACEMENTS,
	measuredHost,
} from '#lib/site/analytics.ts';
import { readPublicSiteConfig, RETIRED_SITE_HOSTS } from '#lib/site/config.ts';
import { publishedNetwork } from '#lib/site/providerDisplay.ts';
import { admitTelemetry, readTelemetryJson } from '#lib/server/telemetry.ts';
import type { RequestHandler } from './$types';

export const prerender = false;

const eventNames = new Set<string>(['pageview', 'theme_switch', ...ANALYTICS_EVENTS]);
/** Passive view counts that must not keep a visit from counting as a bounce. */
const nonInteractive = new Set<string>(['Map Card Live', 'Map Card Record']);
/** The events that carry a place, and the places each can name. */
const placements = new Map<string, readonly string[]>([
	['Portfolio Click', LINK_PLACEMENTS],
	['Repo Click', LINK_PLACEMENTS],
	['Map Card Live', MAP_ENTRY_PLACEMENTS],
	['Map Card Record', MAP_ENTRY_PLACEMENTS],
	['Map Open Live', MAP_ENTRY_PLACEMENTS],
	['Map Open Record', MAP_ENTRY_PLACEMENTS],
]);
const allowed = (values: readonly string[], value: unknown): value is string =>
	typeof value === 'string' && values.includes(value);
const reply = (status: number) =>
	new Response(null, { status, headers: { 'cache-control': 'no-store' } });

export const POST: RequestHandler = async ({ request, getClientAddress }) => {
	// Previews and local builds measure nothing, so they have nothing to relay.
	// The Plausible site keeps its old name until its owner renames it; then only this variable changes.
	const plausibleSite = env.PUBLIC_PLAUSIBLE_DOMAIN;
	const site = new URL(request.url);
	const host = measuredHost(plausibleSite, readPublicSiteConfig().siteOrigin, site.hostname);
	if (!host) return reply(404);
	const clientAddress = getClientAddress();
	const denied = await admitTelemetry('relay', clientAddress);
	if (denied) return denied;

	const body = await readTelemetryJson(request, RELAY_MAX_BODY_BYTES);
	if ('error' in body) return reply(body.error === 'payload_too_large' ? 413 : 400);
	const event = transitEvent(body.value, site);
	if (!event) return reply(400);
	const headers = new Headers();
	for (const name of ['user-agent', 'cf-connecting-ip']) {
		const value = request.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	const forwarded = new Request(request.url, {
		method: 'POST',
		headers,
		body: JSON.stringify(event),
		signal: request.signal,
	});
	return relayAnalyticsEvent(forwarded, {
		// The package checks that the event is about a page on this host. Plausible knows the site by
		// its own identifier, so the event it receives carries that one.
		domain: host,
		clientAddress,
		fetch: (url, init) =>
			fetch(url, { ...init, body: JSON.stringify({ ...event, d: plausibleSite }) }),
	});
};

function transitEvent(input: unknown, site: URL) {
	if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
	const { n, d, u, r, p } = input as Record<string, unknown>;
	if (typeof n !== 'string' || !eventNames.has(n) || d !== site.hostname || typeof u !== 'string')
		return null;
	const page = httpUrl(u);
	if (!page || page.origin !== site.origin) return null;
	const props: Record<string, string> = {};
	if (p && typeof p === 'object' && !Array.isArray(p)) {
		const { locale, theme, provider, kind, placement } = p as Record<string, unknown>;
		if (allowed(ANALYTICS_DIMENSIONS.locale, locale)) props.locale = locale;
		if (allowed(ANALYTICS_DIMENSIONS.theme, theme)) props.theme = theme;
		if (typeof provider === 'string' && publishedNetwork(provider)) props.provider = provider;
		if (n === 'Search Result' && allowed(ANALYTICS_DIMENSIONS.kind, kind)) props.kind = kind;
		if (allowed(placements.get(n) ?? [], placement)) props.placement = placement;
	}
	const referrer = typeof r === 'string' ? httpUrl(r) : null;
	// A visitor who moves here from the site's old address was not sent by another site.
	const sentBy = referrer && !RETIRED_SITE_HOSTS.has(referrer.hostname) ? referrer : null;
	return {
		n,
		d,
		u: sanitizeAnalyticsUrl(page),
		r: sentBy ? `${sentBy.origin}/` : null,
		p: props,
		...(nonInteractive.has(n) ? { interactive: false } : {}),
	};
}

function httpUrl(value: string): URL | null {
	try {
		const url = new URL(value);
		if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
		return url;
	} catch {
		return null;
	}
}
