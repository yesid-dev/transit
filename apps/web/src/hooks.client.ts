import '#lib/site/configureBrowserValidation.ts';
import { version } from '$app/env';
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

// SvelteKit 3.1.1 passes its navigation key (path plus query) in event.route.id
// when a page-data fetch fails, so send only real route templates.
function safeRouteTemplate(id: string | null | undefined): string | null {
	return typeof id === 'string' && ROUTE_TEMPLATE.test(id) ? id : null;
}

export const init: ClientInit = () => {
	window.fetch = pageDataFetch(window.fetch.bind(window), window.location.origin, () => {
		reportClientError({ kind: 'retry', name: 'page_data_retry' });
	});
	configureV1Runtime({ clock: preciseServerClock(clock), refresh: dataRefresh });
	configureTransitUi();
};

export const handleError: HandleClientError = ({ kind, error, event }) => {
	if (kind === 'app' && error.status < 500) return;
	reportClientError({
		kind,
		status: kind === 'unknown' ? 500 : error.status,
		name: errorName(error),
		route: safeRouteTemplate(event.route.id),
		where: errorWhere(error),
		version,
	});
};
