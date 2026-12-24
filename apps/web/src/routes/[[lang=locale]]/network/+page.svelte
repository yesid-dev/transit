<script lang="ts">
	import { afterNavigate, goto } from '$app/navigation';
	import { SvelteURL } from 'svelte/reactivity';
	import { page } from '$app/state';
	import { Surface } from '@yesid/ui/layout';
	import { getLocale } from '#lib/i18n/index.ts';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import {
		carryFrameState,
		parseFrameRouteType,
		resolveCityRouteType,
		setFrameMode,
	} from '#lib/site/frameState.ts';
	import { liveModeUnavailableNotice } from '#lib/site/providerCapabilities.ts';
	import NetworkRecord from '#lib/features/network/NetworkRecord.svelte';
	import NetworkLive from '#lib/features/network/NetworkLive.svelte';
	import { networkMeasures } from '#lib/features/network/networkMeasures.ts';
	import { providerDisplayNames } from '#lib/site/providerDisplay.ts';
	import { recoverReadings } from '#lib/features/record/recordRecovery.svelte.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = getLocale();
	const url = $derived(new URL(page.url.href));
	const names = $derived(providerDisplayNames(data.provider, locale, data.providerId));
	const readings = recoverReadings(
		() => (data.view === 'record' ? data.networkRecord : null),
		({ period: { from, to }, city }) => ({
			screen: 'network',
			from,
			to,
			city,
			page: page.url.searchParams.toString() || undefined,
		}),
	);
	const routeType = $derived(
		resolveCityRouteType(parseFrameRouteType(url.searchParams.get('route_type')), data.routeTypes),
	);
	const modeNotice = $derived(liveModeUnavailableNotice(data.provider, routeType, locale));
	const healthLink = $derived(
		carryFrameState(localizeHref('/status', locale, data.providerId), url),
	);

	// Links copied before the feed diagnostics moved open the same figures in Data health's Record.
	afterNavigate(({ to }) => {
		if (
			!to?.url.pathname.endsWith('/network') ||
			!Object.hasOwn(networkMeasures, to.url.hash.slice(1))
		)
			return;
		const destination = new SvelteURL(to.url);
		destination.pathname = destination.pathname.replace(/\/network$/, '/status');
		setFrameMode(destination.searchParams, 'record');
		void goto(destination, { replaceState: true });
	});
</script>

<Surface>
	{#if data.view === 'record'}
		<NetworkRecord
			record={readings() ?? null}
			subject={names.operatorCity}
			operator={names.short}
			{locale}
			{url}
			realTime={!modeNotice}
			mapPicture={data.mapPicture}
		/>
	{:else}
		<NetworkLive
			capture={data.capture}
			city={data.provider?.inputs.vehicle_positions ? data.providerId : null}
			subject={names.operatorCity}
			operator={names.short}
			{healthLink}
			{locale}
			{url}
			schedule={data.schedule}
			{routeType}
			{modeNotice}
			mapPicture={data.mapPicture}
		/>
	{/if}
</Surface>
