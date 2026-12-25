import { createAnalytics, type Analytics } from '@yesid/analytics/client';
import {
	defineAnalyticsPreset,
	type AnalyticsEventName,
	type AnalyticsPropValues,
} from '@yesid/analytics/config';

export const ANALYTICS_EVENTS = [
	'Search Result',
	'Locate Me',
	'Address Pick',
	'Nearby Stop',
	'Portfolio Click',
	'Repo Click',
	'Map Card Live',
	'Map Card Record',
	'Map Open Live',
	'Map Open Record',
	'404',
] as const;

/** Where a link to yesid.dev or to a repository sits on the page. */
export const LINK_PLACEMENTS = ['menu', 'footer', 'page'] as const;

/** The kinds of page a map entry card can sit on. */
export const MAP_ENTRY_PLACEMENTS = [
	'overview',
	'network',
	'line',
	'stop',
	'vehicles',
	'departure',
	'stops',
	'rankings',
] as const;
export type MapEntryPlacement = (typeof MAP_ENTRY_PLACEMENTS)[number];

export const ANALYTICS_DIMENSIONS = {
	locale: ['en', 'fr'],
	theme: ['dark', 'light'],
	kind: ['route', 'stop', 'vehicle', 'address'],
	placement: [...LINK_PLACEMENTS, ...MAP_ENTRY_PLACEMENTS],
} as const;

const cityPreset = (providers: readonly string[]) =>
	defineAnalyticsPreset({
		events: ANALYTICS_EVENTS,
		props: { ...ANALYTICS_DIMENSIONS, provider: providers },
	});

type Preset = ReturnType<typeof cityPreset>;
export type AnalyticsEvent = AnalyticsEventName<Preset>;
type Props = NonNullable<Preset['props']>;
export type AnalyticsEventProps = AnalyticsPropValues<Pick<Props, 'kind' | 'placement'>>;

/** Read on every pageview and event; values the preset does not allow are dropped. */
export interface AnalyticsContext {
	readonly locale: string;
	readonly provider: string;
}

const BEACON_TOKEN = /^[0-9a-f]{32}$/i;
/** Same-origin path the relay route serves; it forwards each event to Plausible once. */
export const ANALYTICS_ENDPOINT = '/relay/e';

let analytics: Analytics<AnalyticsEvent, Props> | undefined;
// Child components mount before the root layout starts analytics, so early events wait here.
let pending: [AnalyticsEvent, AnalyticsEventProps | undefined][] = [];

export function trackEvent(name: AnalyticsEvent, props?: AnalyticsEventProps): void {
	if (analytics) analytics.trackEvent(name, props);
	else pending = [...pending, [name, props]];
}

/** A map entry card seen on screen: which map it leads to and the kind of page it was on. */
export function trackMapCard(view: 'live' | 'record', placement: MapEntryPlacement): void {
	trackEvent(view === 'live' ? 'Map Card Live' : 'Map Card Record', { placement });
}

/** A click on a map entry card: which map it opened and the kind of page it was on. */
export function trackMapOpen(view: 'live' | 'record', placement: MapEntryPlacement): void {
	trackEvent(view === 'live' ? 'Map Open Live' : 'Map Open Record', { placement });
}

export function outboundEvent({
	hostname,
	pathname,
}: Pick<URL, 'hostname' | 'pathname'>): AnalyticsEvent | undefined {
	if (hostname === 'yesid.dev') return 'Portfolio Click';
	if (hostname === 'github.com' && /^\/yesid-dev\/[^/]+/.test(pathname)) return 'Repo Click';
	return undefined;
}

function linkPlacement(link: Element): (typeof LINK_PLACEMENTS)[number] {
	if (link.closest('footer')) return 'footer';
	if (link.closest('header, nav, [role="dialog"]')) return 'menu';
	return 'page';
}

/**
 * The host whose visits are measured: the configured site's own, when analytics is on. Undefined
 * on staging, where no Plausible site is set, and on previews, local builds and retired addresses.
 */
export function measuredHost(
	plausibleSite: string | undefined,
	siteOrigin: string,
	hostname: string | undefined,
): string | undefined {
	return plausibleSite && hostname === new URL(siteOrigin).hostname ? hostname : undefined;
}

function loadCloudflareBeacon(token: string): void {
	// Cloudflare can insert the snippet into the HTML before Transit starts.
	if (document.querySelector('script[src^="https://static.cloudflareinsights.com/beacon.min.js"]'))
		return;
	const script = document.createElement('script');
	script.type = 'module';
	script.src = `https://static.cloudflareinsights.com/beacon.min.js?token=${token}`;
	document.head.append(script);
}

function onOutboundClick(event: MouseEvent): void {
	if (event.type === 'auxclick' && event.button !== 1) return;
	const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
	const name = link instanceof HTMLAnchorElement ? outboundEvent(link) : undefined;
	if (link && name) trackEvent(name, { placement: linkPlacement(link) });
}

/**
 * Starts Plausible (pageviews and the events above, sent through Transit's own relay route) and
 * the configured Cloudflare Web Analytics beacon. This app starts its own senders only on the
 * configured site. Cloudflare can independently add its beacon at the edge.
 */
export function startAnalytics({
	plausibleSite,
	siteOrigin,
	beaconToken,
	context,
	providers,
}: {
	/** The site identifier in Plausible, which need not be the address. Empty turns analytics off. */
	plausibleSite: string | undefined;
	siteOrigin: string;
	beaconToken: string | undefined;
	context: () => AnalyticsContext;
	providers: readonly string[];
}): void {
	if (analytics) return;
	const host = measuredHost(plausibleSite, siteOrigin, globalThis.location?.hostname);
	const started = createAnalytics(cityPreset(providers), {
		// The package measures only pages served from `domain`, so it gets the site's own host. The
		// relay files each event under the Plausible site.
		domain: host,
		endpoint: ANALYTICS_ENDPOINT,
		context: () => context() as AnalyticsPropValues<Props>,
	});
	analytics = started;
	for (const [name, props] of pending) started.trackEvent(name, props);
	pending = [];
	if (!host) return;
	document.addEventListener('click', onOutboundClick, { capture: true });
	document.addEventListener('auxclick', onOutboundClick, { capture: true });
	if (beaconToken && BEACON_TOKEN.test(beaconToken)) loadCloudflareBeacon(beaconToken);
}
