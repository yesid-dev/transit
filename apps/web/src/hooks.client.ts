import '#lib/site/configureBrowserValidation.ts';
import { version } from '$app/env';
import { navigating } from '$app/state';
import type { ClientInit, HandleClientError } from '@sveltejs/kit/hooks';
import { clock } from '@yesid/ui/state';
import { reportClientError } from '#lib/site/clientReport.ts';
import { pageDataFetch } from '#lib/site/pageDataFetch.ts';
import { configureTransitUi } from '#lib/ui/configure.ts';
import { dataRefresh } from '#lib/stores/index.ts';
import { preciseServerClock } from '#lib/live/preciseClock.ts';
import { configureV1Runtime } from '#lib/live/runtime.ts';

const IMMUTABLE_FRAME = /\/_app\/immutable\/[\w./-]{1,120}\.js:\d{1,7}:\d{1,7}/;
const SAFE_ERROR_NAME = /^[A-Za-z_]{1,40}$/;
const ROUTE_TEMPLATE = /^\/\[\[lang=locale\]\](?:\/[-\w.=()/[\]]{0,144})?$/;

function errorName(error: unknown): string {
	if (error instanceof Error) {
		return SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
	}
	return typeof error;
}

function errorWhere(error: unknown): string | null {
	if (!(error instanceof Error) || typeof error.stack !== 'string') return null;
	return IMMUTABLE_FRAME.exec(error.stack)?.[0] ?? null;
}

function pageKey(url: { pathname: string; search: string }): string {
	return url.pathname + url.search;
}

// SvelteKit 3.1.1 passes its navigation key (path plus query) in event.route.id
// when a page-data fetch fails, so send only real route templates.
function safeRouteTemplate(id: string | null | undefined): string | null {
	return typeof id === 'string' && ROUTE_TEMPLATE.test(id) ? id : null;
}

// SvelteKit 3.1.1 calls handleError for failed tap preloads without setting navigating.to
// and without drawing an error page. Current-page failures match window.location and
// committed navigations match navigating.to.
function isUncommittedNavigation(url: URL): boolean {
	const key = pageKey(url);
	if (navigating.to && pageKey(navigating.to.url) === key) return false;
	if (typeof window === 'undefined' || typeof window.location?.pathname !== 'string') return false;
	return pageKey(window.location) !== key;
}

function errorRoute(event: { route: { id: string | null }; url: URL }): string | null {
	const direct = safeRouteTemplate(event.route.id);
	if (direct) return direct;
	if (navigating.to && pageKey(navigating.to.url) === pageKey(event.url)) {
		return safeRouteTemplate(navigating.to.route.id);
	}
	return null;
}

export const init: ClientInit = () => {
	window.fetch = pageDataFetch(window.fetch.bind(window), window.location.origin, {
		onRetry: (error) => {
			reportClientError({
				kind: 'retry',
				name:
					error instanceof SyntaxError ? 'page_data_malformed_body' : 'page_data_lost_connection',
			});
		},
		onServerError: (status) => {
			reportClientError({
				kind: 'framework',
				status,
				name: 'page_data_http_error',
			});
		},
	});
	configureV1Runtime({ clock: preciseServerClock(clock), refresh: dataRefresh });
	configureTransitUi();
};

export const handleError: HandleClientError = ({ kind, error, event }) => {
	if (kind !== 'unknown' && error.status < 500) return;
	if (isUncommittedNavigation(event.url)) return;
	reportClientError({
		kind,
		status: kind === 'unknown' ? 500 : error.status,
		name: errorName(error),
		route: errorRoute(event),
		where: errorWhere(error),
		version,
	});
};
