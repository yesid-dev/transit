import '#lib/site/configureBrowserValidation.ts';
import type { ClientInit } from '@sveltejs/kit/hooks';
import { clock } from '@yesid/ui/state';
import { pageDataFetch } from '#lib/site/pageDataFetch.ts';
import { configureTransitUi } from '#lib/ui/configure.ts';
import { dataRefresh } from '#lib/stores/index.ts';
import { preciseServerClock } from '#lib/live/preciseClock.ts';
import { configureV1Runtime } from '#lib/live/runtime.ts';

export const init: ClientInit = () => {
	window.fetch = pageDataFetch(window.fetch.bind(window), window.location.origin);
	configureV1Runtime({ clock: preciseServerClock(clock), refresh: dataRefresh });
	configureTransitUi();
};
