import '#lib/site/configureBrowserValidation.ts';
import { navigating, page } from '$app/state';
import type { ClientInit, HandleClientError } from '@sveltejs/kit/hooks';
import { clock } from '@yesid/ui/state';
import { reportClientError } from '#lib/site/clientReport.ts';
import { errorName } from '#lib/site/errorName.ts';
import { pageDataFetch } from '#lib/site/pageDataFetch.ts';
import { navigateDocument, reloadNoteUrl } from '#lib/pwa/appVersion.ts';
import { configureTransitUi } from '#lib/ui/configure.ts';
import { dataRefresh } from '#lib/stores/index.ts';
import { preciseServerClock } from '#lib/live/preciseClock.ts';
import { configureV1Runtime } from '#lib/live/runtime.ts';

const IMMUTABLE_FRAME = /\/_app\/immutable\/[\w./-]{1,120}\.js:\d{1,7}:\d{1,7}/;
const ROUTE_TEMPLATE =
	/^\/\[\[lang=locale\]\](?:\/(?:[a-z]{1,24}(?:-[a-z]{1,24}){0,3}|\[[a-z]{1,24}\])){0,6}$/;
const MODULE_LOAD_FAILURE =
	/dynamically imported module|error loading module|importing a module script failed|unable to preload css/iu;
const CHUNK_RELOAD_KEY = 'transit:load-failed-reload';
const CHUNK_RELOAD_WINDOW_MS = 60_000;
const CHUNK_RELOAD_WAIT_MS = 20_000;

let pendingChunkReload: {
	readonly href: string;
	readonly promise: Promise<undefined>;
	readonly timer: ReturnType<typeof setTimeout>;
} | null = null;

function isModuleLoadError(error: unknown): boolean {
	return error instanceof Error && MODULE_LOAD_FAILURE.test(error.message);
}

function claimChunkReload(href: string): boolean {
	const url = reloadNoteUrl(href);
	try {
		if (typeof sessionStorage === 'undefined') return false;
		const raw = sessionStorage.getItem(CHUNK_RELOAD_KEY);
		const last = raw ? (JSON.parse(raw) as { url?: unknown; at?: unknown }) : null;
		const now = Date.now();
		if (
			last?.url === url &&
			typeof last.at === 'number' &&
			now - last.at < CHUNK_RELOAD_WINDOW_MS
		) {
			return false;
		}
		sessionStorage.setItem(CHUNK_RELOAD_KEY, JSON.stringify({ url, at: now }));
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

function pageKey(url: { pathname: string; search?: string }): string {
	return url.pathname + (url.search ?? '');
}

// SvelteKit 3.1.1 calls handleError for failed preloads and abandoned navigations without
// drawing an error page. Count a failure as seen when its full path+query key matches
// page.url, window.location, or navigating.to.url, or on a popstate navigation whose
// pathname matches (covering Back to a shallow-rewritten address).
function isUncommittedNavigation(url: URL): boolean {
	const key = pageKey(url);
	if (pageKey(page.url) === key) return false;
	if (navigating.to) {
		if (pageKey(navigating.to.url) === key) return false;
		if (navigating.type === 'popstate' && navigating.to.url.pathname === url.pathname) return false;
	}
	if (typeof window === 'undefined' || typeof window.location?.pathname !== 'string') return false;
	return pageKey(window.location) !== key;
}

function errorRoute(event: { route: { id: string | null }; url: URL }): string | null {
	const direct = safeRouteTemplate(event.route.id);
	if (direct) return direct;
	const key = pageKey(event.url);
	if (
		navigating.to &&
		(pageKey(navigating.to.url) === key ||
			(navigating.type === 'popstate' && navigating.to.url.pathname === event.url.pathname))
	) {
		return safeRouteTemplate(navigating.to.route.id);
	}
	if (pageKey(page.url) === key) {
		return safeRouteTemplate(page.route.id);
	}
	return null;
}

function clearPendingChunkReload(): void {
	if (!pendingChunkReload) return;
	clearTimeout(pendingChunkReload.timer);
	pendingChunkReload = null;
}

function clearReloadingOnBfcache(event: Event): void {
	if ((event as PageTransitionEvent).persisted && typeof document !== 'undefined') {
		clearPendingChunkReload();
		delete document.documentElement?.dataset?.reloading;
	}
}

function waitForChunkReload(
	href: string,
	rootDataset: DOMStringMap | undefined,
	reportFailure: () => void,
	reuseExisting: boolean,
): Promise<undefined> {
	if (reuseExisting && pendingChunkReload?.href === href) {
		return pendingChunkReload.promise;
	}
	clearPendingChunkReload();
	let resolve!: (value: undefined) => void;
	const promise = new Promise<undefined>((done) => {
		resolve = done;
	});
	const timer = setTimeout(() => {
		pendingChunkReload = null;
		if (rootDataset?.reloading === href) delete rootDataset.reloading;
		reportFailure();
		resolve(undefined);
	}, CHUNK_RELOAD_WAIT_MS);
	(timer as { unref?: () => void }).unref?.();
	pendingChunkReload = { href, promise, timer };
	return promise;
}

export const init: ClientInit = () => {
	window.addEventListener?.('pageshow', clearReloadingOnBfcache);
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
		const noteUrl = reloadNoteUrl(event.url.href);
		const rootDataset =
			typeof document !== 'undefined' ? document.documentElement?.dataset : undefined;
		const reportFailed = () =>
			reportClientError({
				kind: 'unknown',
				status: 500,
				name: 'page_chunk_load_failed',
				route,
				where,
			});
		if (rootDataset?.reloading === noteUrl) {
			return waitForChunkReload(noteUrl, rootDataset, reportFailed, true);
		}
		if (
			typeof window !== 'undefined' &&
			typeof window.location?.assign === 'function' &&
			typeof window.location?.reload === 'function' &&
			event.url.origin === window.location.origin &&
			claimChunkReload(noteUrl)
		) {
			reportClientError({
				kind: 'retry',
				name: 'page_chunk_reload',
				route,
				where,
			});
			if (rootDataset) rootDataset.reloading = noteUrl;
			navigateDocument(event.url.href, 'assign');
			return waitForChunkReload(noteUrl, rootDataset, reportFailed, false);
		}
		reportFailed();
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
