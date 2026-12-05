<script lang="ts">
	import { getContext, untrack } from 'svelte';
	import { page } from '$app/state';
	import { ConstructionGround } from '@yesid/ui/brand';
	import { Surface } from '@yesid/ui/layout';
	import { footerTopContext, type RegisterFooterTop } from '#lib/components/shell/shellContext.ts';
	import { providerHasAlerts } from '#lib/providers/providers.ts';
	import { routeTypeMap } from '#lib/live/captureProjection.ts';
	import { parseFrameRouteType, resolveCityRouteType } from '#lib/site/frameState.ts';
	import { groupCityChoices } from '#lib/site/cityChoices.ts';
	import { liveModeUnavailableNotice } from '#lib/site/providerCapabilities.ts';
	import Overview from '#lib/features/home/Overview.svelte';
	import { overviewCopy } from '#lib/features/home/overviewRecord.copy.ts';
	import ScreenTitle from '#lib/features/record/ScreenTitle.svelte';
	import StateMark from '#lib/features/record/StateMark.svelte';
	import { recoverReadings } from '#lib/features/record/recordRecovery.svelte.ts';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();
	const locale = $derived(data.lang);
	const city = $derived(data.provider?.labels[locale].city ?? '');
	const operator = $derived(data.provider?.labels[locale].operator ?? city);
	const registerFooterTop = getContext<RegisterFooterTop | undefined>(footerTopContext);
	// Register synchronously so SSR paints the footer ground on byte 1 (CLS = 0), then clean up on exit.
	let initialGroundRelease = registerFooterTop
		? untrack(() => registerFooterTop(footerGround))
		: undefined;
	$effect(() => {
		if (!registerFooterTop) return;
		const release = untrack(() => {
			const next = registerFooterTop(footerGround);
			initialGroundRelease?.();
			initialGroundRelease = undefined;
			return next;
		});
		return () => untrack(release);
	});
	const readings = recoverReadings(
		() => data.record,
		({ period: { from, to } }) => ({
			screen: 'overview',
			from,
			to,
			city: data.providerId,
			page: page.url.searchParams.toString() || undefined,
		}),
	);
	const record = $derived(readings());
	const routeType = $derived(
		resolveCityRouteType(
			parseFrameRouteType(page.url.searchParams.get('route_type')),
			data.routeTypes,
		),
	);
	const routeTypesById = $derived(routeTypeMap(data.schedule?.routes));
	const modeNotice = $derived(liveModeUnavailableNotice(data.provider, routeType, locale));
	// The introduction names every city under its province, grouped as the header's picker does.
	const cityGroups = $derived(
		groupCityChoices(
			data.providers.map(({ labels, geocode_context }) => ({ ...labels[locale], geocode_context })),
			locale,
		),
	);
</script>

{#snippet footerGround()}
	{#key page.url.pathname}
		<!-- The ground reserves its full height on top of the footer so scrolling never shifts it. -->
		<ConstructionGround layout="spread" floodlight />
	{/key}
{/snippet}

<Surface>
	{#if record}
		<Overview
			{locale}
			{city}
			{operator}
			mode={data.mode}
			provider={data.providerId}
			href={page.url.href}
			alertsAvailable={providerHasAlerts(data.provider)}
			officialAlertsUrl={data.provider?.alert_links[locale]}
			operatorOf={data.provider?.download_licence?.source?.fr}
			cities={data.providers.map(({ labels }) => labels[locale].city)}
			{cityGroups}
			{record}
			{routeType}
			{routeTypesById}
			{modeNotice}
		/>
	{:else}
		<ScreenTitle title={overviewCopy[locale].title(city)} />
		<div data-slot="screen-state"><StateMark state="not_measured" {locale} /></div>
	{/if}
</Surface>
