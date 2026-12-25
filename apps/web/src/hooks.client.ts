import '#lib/site/configureBrowserValidation.ts';
import { navigating, page } from '$app/state';
import type { ClientInit, HandleClientError } from '@sveltejs/kit/hooks';
import { clock } from '@yesid/ui/state';
import { reportClientError } from '#lib/site/clientReport.ts';
import { errorName } from '#lib/site/errorName.ts';
import { pageDataFetch } from '#lib/site/pageDataFetch.ts';
import { configureTransitUi } from '#lib/ui/configure.ts';
import { dataRefresh } from '#lib/stores/index.ts';
import { preciseServerClock } from '#lib/live/preciseClock.ts';
import { configureV1Runtime } from '#lib/live/runtime.ts';

const IMMUTABLE_FRAME = /\/_app\/immutable\/[\w./-]{1,120}\.js:\d{1,7}:\d{1,7}/;
const ROUTE_TEMPLATE =
	/^\/\[\[lang=locale\]\](?:\/(?:[a-z]{1,24}(?:-[a-z]{1,24}){0,3}|\[[a-z]{1,24}\])){0,6}$/;
const MODULE_LOAD_FAILURE =
	/dynamically imported module|error loading module|importing a module script failed/iu;
const CHUNK_RELOAD_KEY = 'transit:load-failed-reload';
const CHUNK_RELOAD_WINDOW_MS = 60_000;

function isModuleLoadError(error: unknown): boolean {
	return error instanceof Error && MODULE_LOAD_FAILURE.test(error.message);
}

function claimChunkReload(href: string): boolean {
	if (typeof sessionStorage === 'undefined') return false;
	try {
		const raw = sessionStorage.getItem(CHUNK_RELOAD_KEY);
		const last = raw ? (JSON.parse(raw) as { url?: unknown; at?: unknown }) : null;
		const now = Date.now();
		if (
			last?.url === href &&
			typeof last.at === 'number' &&
			now - last.at < CHUNK_RELOAD_WINDOW_MS
		) {
			return false;
		}
		sessionStorage.setItem(CHUNK_RELOAD_KEY, JSON.stringify({ url: href, at: now }));
		return true;
	} catch {
		return false;
	}
}

function errorWhere(error: unknown): string | null {
	if (!(error instanceof Error) || typeof error.stack !== 'string') return null;
	return IMMUTABLE_FRAME.exec(error.stack)?.[0] ?? null;
}

// SvelteKit 3.1.1 passes its navigation key (path plus query) in event.route.id
// when a page-data fetch fails, so send only real route templates.
function safeRouteTemplate(id: string | null | undefined): string | null {
	return typeof id === 'string' && ROUTE_TEMPLATE.test(id) ? id : null;
}

// SvelteKit 3.1.1 calls handleError for failed tap preloads without setting navigating.to
// and without drawing an error page. Pages that rewrite their own query via shallow routing
// differ from event.url in search params, so compare pathnames instead of full keys.
function isUncommittedNavigation(url: URL): boolean {
	if (navigating.to) return navigating.to.url.pathname !== url.pathname;
	if (page.url.pathname === url.pathname) return false;
	if (typeof window === 'undefined' || typeof window.location?.pathname !== 'string') return false;
	return window.location.pathname !== url.pathname;
}

function errorRoute(event: { route: { id: string | null }; url: URL }): string | null {
	const direct = safeRouteTemplate(event.route.id);
	if (direct) return direct;
	if (navigating.to) {
		return navigating.to.url.pathname === event.url.pathname
			? safeRouteTemplate(navigating.to.route.id)
			: null;
	}
	if (page.url.pathname === event.url.pathname) {
		return safeRouteTemplate(page.route.id);
	}
	return null;
}

export const init: ClientInit = () => {
	window.fetch = pageDataFetch(window.fetch.bind(window), window.location.origin, {
		onRetry: (cause) => {
			if (cause instanceof Response) {
				reportClientError({
					kind: 'retry',
					status: cause.status,
					name: 'page_data_platform_error',
				});
				return;
			}
			reportClientError({
				kind: 'retry',
				name:
					cause instanceof SyntaxError ? 'page_data_malformed_body' : 'page_data_lost_connection',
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
	const route = errorRoute(event);
	const where = errorWhere(error);
	if (kind === 'unknown' && isModuleLoadError(error)) {
		if (
			typeof window !== 'undefined' &&
			typeof window.location?.assign === 'function' &&
			event.url.origin === window.location.origin &&
			claimChunkReload(event.url.href)
		) {
			reportClientError({
				kind: 'retry',
				name: 'page_chunk_reload',
				route,
				where,
			});
			window.location.assign(event.url.href);
			return new Promise<never>(() => {});
		}
		reportClientError({
			kind: 'unknown',
			status: 500,
			name: 'page_chunk_load_failed',
			route,
			where,
		});
		return;
	}
	reportClientError({
		kind,
		status: kind === 'unknown' ? 500 : error.status,
		name: errorName(error),
		route,
		where,
	});
};
