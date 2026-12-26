<script module lang="ts">
	import { isDataIndependentRoute as routeIsDataIndependent } from '#lib/site/frameRoutes.ts';
	export function isDataIndependentRoute(pathname: string): boolean {
		return routeIsDataIndependent(pathname);
	}
</script>

<script lang="ts">
	import * as Collapsible from '@yesid/ui/collapsible';
	import { setPageTitleContext, resolvePageTitle } from '#lib/seo/pageTitle.ts';
	const clientTitle = setPageTitleContext();
	import { publishedNetwork } from '#lib/site/providerDisplay.ts';
	import { agencyName } from '#lib/site/presenter.ts';
	import { providerSourceAttribution } from '#lib/i18n/providerAttribution.ts';
	import { setContext, type Snippet } from 'svelte';
	import { mapLayerFor } from '#lib/site/frameState.ts';
	import { frameRouteForPath, isLegalRoute } from '#lib/site/frameRoutes.ts';
	import {
		footerTopContext,
		mapRecordSourceDateContext,
		mapSourceCreditContext,
		type RegisterFooterTop,
	} from '#lib/components/shell/shellContext.ts';
	import { liveSourceDate } from '#lib/live/sourceDate.ts';
	import { createLineDirectory } from '#lib/site/lineDirectory.ts';
	import { setLineDirectory } from '#lib/site/transitDisplayContext.ts';
	import { routeNameFallback } from '#lib/site/nameFallback.ts';
	import { navPillCopy } from '#lib/i18n/messages.ts';
	import { providerHasAlerts } from '#lib/providers/providers.ts';
	import '@yesid/tokens/fonts.css';
	import '../app.css';

	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { createNavigationLifecycle } from '@yesid/ui/brand';
	import { updated } from '$app/state';

	import { onNavigate, beforeNavigate, afterNavigate, invalidateAll } from '$app/navigation';

	import { browser } from '$app/env';
	import { startAnalytics } from '#lib/site/analytics.ts';
	import {
		setLocaleContext,
		DEFAULT_LOCALE,
		SUPPORTED_LOCALES,
		delocalizePath,
		localizeHref,
		type Locale,
	} from '#lib/i18n/index.ts';
	import { SeoHead } from '@yesid/ui/head';
	import {
		resolveRouteSeo,
		canonicalRoutePath,
		isEphemeralPath,
		breadcrumbItemsForHead,
		resolveDatasetSeo,
		MAP_RECORD,
	} from '#lib/seo/routeSeo.ts';
	import {
		breadcrumbJsonLd,
		organizationJsonLd,
		datasetJsonLd,
		websiteJsonLd,
		type JsonLdNode,
	} from '#lib/seo/jsonld.ts';
	import { canIndexSite, readPublicSiteConfig } from '#lib/site/config.ts';
	import { currentMirrorUrl } from '#lib/site/urlMirror.ts';
	import { errorDocumentHead } from '#lib/site/errorPage.ts';
	import { setV1Context } from '#lib/live/boot.ts';
	import { loadSearchIndex, searchIndexList } from '#lib/search/searchIndex.ts';
	import { sitePages } from '#lib/search/sitePages.ts';
	import { createResource } from '#lib/live/resource.svelte.ts';
	import { validCityId } from '#lib/engine/cityId.ts';
	import { dataPulse } from '#lib/stores/index.ts';
	import { registerServiceWorker } from '#lib/pwa/register.ts';
	import {
		claimFreshnessReload,
		createFreshnessOnNavigate,
		decideFreshnessReload,
		navigateDocument,
	} from '#lib/pwa/appVersion.ts';
	import { startVitals } from '#lib/site/vitals.ts';

	import * as env from '$app/env/public';

	import { viewTransition } from '@yesid/motion/utils/viewTransition';
	import AppShell from '#lib/components/shell/AppShell.svelte';
	import BrandCluster from '#lib/components/brand/BrandCluster.svelte';
	import { footerCopy } from '#lib/components/layout/footer.copy.ts';
	import { EdgeState } from '@yesid/ui/dashboard';
	import { Separator } from '@yesid/ui/separator';
	import { SiteFooter, SiteRoot } from '@yesid/ui/layout';
	import { desktop } from '@yesid/ui/state';
	import {
		FOOTER_INFO_NAV,
		NAV_GROUPS,
		visibleNav,
		YESID_HOUSE_LINK,
		SEARCH_LABEL,
		mainLandmarkLabel,
	} from '#lib/content/nav.ts';
	import { searchQueryState } from '#lib/search/transitSearch.ts';
	import type { LayoutData } from './$types';
	import { PRODUCT_NAME, REPOSITORY_URL } from '#lib/site/deployment.ts';

	const navigation = createNavigationLifecycle({
		beforeNavigate,
		onNavigate,
		afterNavigate,
	});
	let routeLoading = $state(false);
	let navigationSeq = 0;

	let { data, children }: { data: LayoutData; children: import('svelte').Snippet } = $props();

	const locale = $derived<Locale>(data.lang ?? DEFAULT_LOCALE);
	const lineDirectory = $derived(
		createLineDirectory(data.schedule?.routes ?? null, {
			line: (id) => routeNameFallback(id, locale),
			locale,
			nameSeparators: data.provider?.name_separators,
			patterns: data.patterns,
		}),
	);
	setLineDirectory(() => lineDirectory);
	setLocaleContext(
		() => data.lang ?? DEFAULT_LOCALE,
		() => data.providerId,
	);

	const siteConfig = readPublicSiteConfig();
	const seoPath = $derived(delocalizePath(page.url.pathname));

	const noIndex = $derived(
		!canIndexSite(siteConfig, page.url.origin) || isEphemeralPath(page.url.pathname),
	);

	const isFullBleed = $derived(frameRouteForPath(seoPath)?.fullViewport === true);
	const dataIndependentRoute = $derived(isDataIndependentRoute(seoPath));

	const v1 = $derived(data.v1);
	setV1Context(() => v1 ?? undefined);
	let footerTopEntries = $state.raw<{ content: Snippet }[]>([]);
	const registerFooterTop: RegisterFooterTop = (content) => {
		const entry = { content };
		footerTopEntries = [...footerTopEntries, entry];
		return () => {
			footerTopEntries = footerTopEntries.filter((item) => item !== entry);
		};
	};
	setContext(footerTopContext, registerFooterTop);
	const activeFooterTop = $derived(footerTopEntries.at(-1)?.content);
	const legalRoute = $derived(isLegalRoute(seoPath));
	const recordMap = $derived(
		isFullBleed && mapLayerFor(currentMirrorUrl().searchParams) !== 'live',
	);
	// The Record map is named as the record, never as the live map (WCAG 2.4.2).
	const mainLabel = $derived(
		recordMap ? MAP_RECORD.title : mainLandmarkLabel(seoPath, data.providerId),
	);
	let mapRecordSourceDate = $state<string | null>(null);
	let mapCreditHeight = $state(0);
	let mapCreditOpen = $state(false);
	const datedMapCredit = $derived(Boolean(data.provider?.download_licence?.source_date_required));
	const mapCreditExpanded = $derived(datedMapCredit && mapCreditOpen);
	setContext(mapRecordSourceDateContext, (date: string | null) => {
		mapRecordSourceDate = date;
	});
	const footerWords = $derived(footerCopy[locale]);
	const footerSeparator = ' ';
	const footerAgency = $derived(
		data.provider?.labels[locale].operator ??
			v1?.manifest.display_name ??
			publishedNetwork(data.providerId)?.labels[locale].operator ??
			footerWords.providerFallback,
	);
	const fallbackAttribution = $derived(
		v1
			? {
					provider: v1.manifest.provider,
					attribution: v1.manifest.attribution,
				}
			: undefined,
	);
	const footerAttribution = $derived(
		legalRoute
			? footerWords.legalAttribution
			: providerSourceAttribution(
					data.provider,
					locale,
					recordMap ? mapRecordSourceDate : v1 ? liveSourceDate(v1.manifest.provider) : null,
					fallbackAttribution,
				),
	);
	setContext(mapSourceCreditContext, () =>
		[footerAttribution, footerWords.disclaimer(agencyName(footerAgency, data.provider))]
			.filter(Boolean)
			.join(footerSeparator),
	);
	const footerGroups = $derived(
		[
			...NAV_GROUPS.map((group) => ({
				label:
					group.key === 'reports'
						? footerWords.reportsLabel
						: group.key === 'about'
							? footerWords.dataLabel
							: group.label[locale],
				key: group.key,
				links: visibleNav({
					alerts: data.provider ? providerHasAlerts(data.provider) : null,
					providerId: data.providerId,
				}).filter((item) => item.group === group.key),
			})),
			{ label: footerWords.infoLabel, links: FOOTER_INFO_NAV, testId: 'footer-info' },
		].map((group) => ({
			...group,
			links: [
				...group.links,
				...('key' in group && group.key === 'explore'
					? [{ href: '/search', label: SEARCH_LABEL }]
					: []),
				...('key' in group && group.key === 'about' ? [YESID_HOUSE_LINK] : []),
			].map((link) => ({
				href: localizeHref(link.href, locale, data.providerId),
				label:
					footerWords.shortLinks[link.href as keyof typeof footerWords.shortLinks] ??
					link.label[locale],
				...(link.href === '/rankings?kind=departure' ? { ariaLabel: link.label[locale] } : {}),
				...(link === YESID_HOUSE_LINK
					? { external: true, ariaLabel: `${link.label[locale]} ${navPillCopy[locale].newTab}` }
					: {}),
			})),
		})),
	);

	const seo = $derived(
		resolveRouteSeo(
			isFullBleed ? currentMirrorUrl() : new URL(page.url.href),
			locale,
			!data.discoveryError && data.provider
				? {
						id: data.provider.id,
						shortName: data.provider.labels[locale].operator,
						city: data.provider.labels[locale].city,
					}
				: undefined,
		),
	);

	const seoSiteName = $derived(seo.siteName);
	const isErrorStatus = $derived((page.status ?? 200) >= 400);
	const errorHead = $derived(errorDocumentHead(page.status ?? 500, locale, page.error?.code));
	const headTitle = $derived(
		resolvePageTitle(
			isErrorStatus ? errorHead.title : null,
			$clientTitle?.(),
			page.data.seoTitle,
			seo.title,
		),
	);
	const headDescription = $derived(isErrorStatus ? errorHead.description : seo.description);
	const headSiteName = $derived(isErrorStatus ? PRODUCT_NAME : seoSiteName);

	const datasetCopy = $derived(resolveDatasetSeo(locale));
	const jsonLd = $derived.by(() => {
		if (isErrorStatus) return [];
		const nodes: JsonLdNode[] = [
			organizationJsonLd({ siteOrigin: siteConfig.siteOrigin, siteName: PRODUCT_NAME }),
			datasetJsonLd({
				siteOrigin: siteConfig.siteOrigin,
				siteName: PRODUCT_NAME,
				name: datasetCopy.name,
				description: datasetCopy.description,
				locale,
			}),
		];

		const breadcrumb = breadcrumbJsonLd(
			breadcrumbItemsForHead(
				page.url.pathname,
				locale,
				siteConfig.siteOrigin,
				seo.providerId,
				page.data.seoTitle,
			),
		);

		if (breadcrumb) nodes.push(breadcrumb);
		return nodes;
	});
	const headHref = (lang: Locale) =>
		`${siteConfig.siteOrigin}${localizeHref(
			canonicalRoutePath(new URL(page.url.href)),
			lang,
			seo.providerId,
		)}`;
	const head = $derived({
		title: headTitle === headSiteName ? headTitle : `${headTitle} · ${headSiteName}`,
		description: headDescription,
		siteName: headSiteName,
		// Without the city list the address would name the default city's line or stop as this one.
		canonical: isErrorStatus || data.discoveryError ? undefined : headHref(locale),
		alternates: [
			...SUPPORTED_LOCALES.map((lang) => ({ hreflang: lang, href: headHref(lang) })),
			{ hreflang: 'x-default', href: headHref(DEFAULT_LOCALE) },
		],
		ogLocale: `${locale}_CA`,
		ogLocaleAlternates: SUPPORTED_LOCALES.filter((lang) => lang !== locale).map(
			(lang) => `${lang}_CA`,
		),
		image: {
			url: `${siteConfig.siteOrigin}${seo.imagePath}`,
			alt: seo.imageAlt,
		},
		noIndex: noIndex || isErrorStatus,
		twitter: { site: siteConfig.twitterSite, creator: siteConfig.twitterCreator },
		author: siteConfig.author,
		jsonLd: [
			websiteJsonLd({
				siteOrigin: siteConfig.siteOrigin,
				siteName: PRODUCT_NAME,
				locale,
				providerId: seo.providerId,
			}),
			...jsonLd,
		],
	});
	$effect(() => {
		const pulseProvider = v1?.manifest.provider ?? null;
		return dataPulse.subscribeCapture(validCityId(pulseProvider) ? pulseProvider : null);
	});

	const edgeLayout = $derived(desktop.current ? 'desktop' : 'mobile');
	let topSearch = $state('');
	const chromeSearchEnabled = $derived(searchQueryState(topSearch) === 'ready');
	const searchIndex = createResource((signal) => loadSearchIndex(data.providerId, signal), {
		enabled: () => chromeSearchEnabled,
		key: () => data.providerId,
	});
	const searchPages = $derived(
		sitePages({
			alerts: data.provider ? providerHasAlerts(data.provider) : null,
			providerId: data.providerId,
		}),
	);
	const searchList = $derived(
		searchIndexList({ query: topSearch }, searchIndex, {
			locale,
			nameSeparators: data.provider?.name_separators,
			pages: searchPages,
		}),
	);

	// Reset scroll position on new paths; SvelteKit restores history entries.
	function resetMainScroll(hash: string): void {
		const target = hash ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;
		if (target) {
			target.scrollIntoView();
		} else {
			window.scrollTo({ top: 0 });
		}
	}

	onMount(() => {
		const clearLoading = () => {
			navigationSeq += 1;
			routeLoading = false;
		};
		window.addEventListener('pageshow', clearLoading);
		// Kit finishes wiring its router after component mount callbacks.
		const ready = setTimeout(() => {
			document.documentElement.dataset.hydrated = '';
		});
		return () => {
			window.removeEventListener('pageshow', clearLoading);
			clearTimeout(ready);
		};
	});

	onMount(() => {
		if (data.loadSnapshots && data.v1Error && !data.v1 && !confirmsSubject) void invalidateAll();

		if (browser && navigator.serviceWorker) {
			navigator.serviceWorker.addEventListener('message', (event) => {
				if ((event.data as { type?: string } | undefined)?.type === 'SW_KILLED') {
					location.reload();
				}
			});
		}
		void registerServiceWorker({ browser, production: import.meta.env.PROD });

		startAnalytics({
			plausibleSite: env.PUBLIC_PLAUSIBLE_DOMAIN,
			siteOrigin: siteConfig.siteOrigin,
			beaconToken: env.PUBLIC_CF_BEACON_TOKEN,
			providers: data.providers.map((provider) => provider.id),
			context: () => ({ locale, provider: data.providerId }),
		});

		const disposeVitals =
			env.PUBLIC_VITALS_ENABLED === 'true'
				? startVitals({ endpoint: '/api/vitals', load: () => import('web-vitals') })
				: () => {};
		return disposeVitals;
	});

	onNavigate(
		createFreshnessOnNavigate({
			hasNewVersion: () => updated.current,
			replace: (href) => navigateDocument(href, 'replace'),
			currentOrigin: () => location.origin,
			fallback: viewTransition,
		}),
	);

	$effect(() => {
		if (updated.current) window.dispatchEvent(new Event('transit:new-version'));
	});

	afterNavigate(({ from, to, type, shallow }) => {
		if (shallow && type === 'goto') return;
		navigationSeq += 1;
		routeLoading = false;
		if (!to || type === 'enter' || type === 'popstate') return;
		if (from?.url.pathname !== to.url.pathname || from.url.hash !== to.url.hash) {
			resetMainScroll(to.url.hash);
			if (from?.url.pathname !== to.url.pathname && !to.url.hash) {
				document.getElementById('main')?.focus({ preventScroll: true });
			}
		}
	});

	beforeNavigate((navigation) => {
		if (navigation.shallow && navigation.type === 'goto') return;

		if (
			!navigation.willUnload &&
			navigation.to &&
			(navigation.to.url.searchParams.get('provider') ?? data.defaultProviderId) !== data.providerId
		) {
			navigationSeq += 1;
			routeLoading = true;
			navigation.cancel();
			location.assign(navigation.to.url.href);
			return;
		}
		// Back and Forward already moved history; cancelling would step it back, so onNavigate reloads in place.
		if (navigation.type !== 'popstate') {
			const decision = decideFreshnessReload({
				hasNewVersion: updated.current,
				willUnload: navigation.willUnload,
				toHref: navigation.to?.url.href ?? null,
			});
			const userInitiated = navigation.type === 'link' || navigation.type === 'form';
			if (
				decision.reload &&
				decision.href &&
				(userInitiated || claimFreshnessReload(decision.href))
			) {
				navigationSeq += 1;
				routeLoading = true;
				navigation.cancel();
				navigateDocument(decision.href, 'assign');
				return;
			}
		}
		if (navigation.willUnload || navigation.type === 'leave' || !navigation.to) return;
		const changesView =
			!navigation.from ||
			navigation.from.url.pathname !== navigation.to.url.pathname ||
			navigation.from.url.search !== navigation.to.url.search;
		if (!changesView) return;
		const seq = ++navigationSeq;
		routeLoading = true;
		void navigation.complete
			?.catch(() => {})
			.finally(() => {
				if (navigationSeq === seq) routeLoading = false;
			});
	});

	// A page that is still confirming its subject shows the wait, and loads itself again safely.
	const confirmsSubject = $derived(Boolean(page.data.confirming));
	function retryBoot() {
		void invalidateAll();
	}
</script>

<svelte:head>
	<link
		rel="manifest"
		href={locale === 'fr' ? '/fr/manifest.webmanifest' : '/manifest.webmanifest'}
	/>
	{#if !head.noIndex}
		<meta name="robots" content="max-image-preview:large" />
	{/if}
</svelte:head>

<SiteRoot lang={locale} family="app">
	<SeoHead {...head} />

	<AppShell
		{navigation}
		navigating={routeLoading}
		fullViewport={isFullBleed}
		{mapCreditHeight}
		{locale}
		url={currentMirrorUrl(new URL(page.url.href))}
		routeId={page.route.id}
		providerId={data.providerId}
		provider={data.provider}
		providers={data.providers}
		routeTypes={data.routeTypes}
		discoveryError={data.discoveryError}
		bind:search={topSearch}
		{searchList}
		mainLabel={mainLabel?.[locale]}
		errorPage={isErrorStatus}
	>
		{#snippet main()}
			<div
				id="main-flow"
				style:--expanded-map-credit={mapCreditExpanded ? `${mapCreditHeight}px` : undefined}
				style:--map-source-clearance={mapCreditExpanded ? '0px' : undefined}
				style:--map-touch-row-bottom={mapCreditExpanded
					? 'var(--map-touch-controls-clearance)'
					: undefined}
				class="flex w-full flex-col {isFullBleed ? 'map-flow overflow-hidden' : 'page-flow'}"
			>
				{#if data.loadSnapshots && !v1 && !dataIndependentRoute && !confirmsSubject}
					<div class="mx-auto flex h-full max-w-2xl flex-col items-center justify-center gap-4 p-6">
						<p>{data.provider?.labels[locale].city ?? data.providerId}</p>
						<EdgeState
							kind="error"
							title={locale === 'fr' ? 'Données indisponibles' : 'Data unavailable'}
							body={locale === 'fr'
								? 'Ces données n’ont pas pu être chargées. Veuillez réessayer.'
								: 'We couldn’t load this data. Please try again.'}
							retryLabel={locale === 'fr' ? 'Réessayer' : 'Retry'}
							layout={edgeLayout}
							onRetry={retryBoot}
							class="w-full"
						/>
					</div>
				{:else}
					{@render children?.()}
				{/if}
			</div>
		{/snippet}
		{#snippet footer()}
			{#if isFullBleed}
				<footer
					class="map-source-footer bg-card px-3 py-2 text-center text-xs text-muted-foreground"
					class:dated-map-credit={datedMapCredit}
					data-slot="map-source-footer"
					bind:clientHeight={mapCreditHeight}
				>
					<Separator decorative class="absolute inset-x-0 top-0" />
					{#snippet fullCredit()}
						{#if footerAttribution}<span data-slot="source-credit">{footerAttribution}</span
							>{footerSeparator}{/if}
						<span class="footer-disclaimer" data-slot="agency-disclaimer"
							>{footerWords.disclaimer(agencyName(footerAgency, data.provider))}</span
						>
					{/snippet}
					{#if datedMapCredit}
						<Collapsible.Root bind:open={mapCreditOpen}>
							<Collapsible.Trigger class="min-h-11 underline">
								{locale === 'fr' ? 'Source des données' : 'Data source'}
							</Collapsible.Trigger>
							<Collapsible.Content>{@render fullCredit()}</Collapsible.Content>
						</Collapsible.Root>
					{:else}
						{@render fullCredit()}
					{/if}
				</footer>
			{:else}
				{#if activeFooterTop}
					{@render activeFooterTop()}
				{/if}
				{#snippet legalStatus()}
					<p class="m-0 text-center sm:text-left" data-slot="legal-footer-status">
						<span>{footerAttribution}</span>{footerSeparator}
						<span class="footer-disclaimer" data-slot="agency-disclaimer"
							>{footerWords.disclaimer(agencyName(footerAgency, data.provider))}</span
						>
					</p>
				{/snippet}
				<!-- The kit draws its tagline after the brand and has no place below it. A visitor reads what
				     the site is before who wrote its code, so the brand snippet draws both, in that order. -->
				<SiteFooter
					edge="hazard"
					tagline=""
					groups={footerGroups}
					statusStart={legalRoute ? legalStatus : undefined}
				>
					{#snippet brand()}
						<BrandCluster productHref={localizeHref('/', locale, data.providerId)} />
						{#if !legalRoute}
							<p class="mt-2 text-xs text-muted-foreground">
								{#if footerAttribution}
									<span data-slot="source-credit">
										{#if data.provider?.download_licence?.source_date_required && data.recordSourceDate}
											{#await data.recordSourceDate}
												{footerAttribution}
											{:then date}
												{providerSourceAttribution(
													data.provider,
													locale,
													date,
													fallbackAttribution,
												)}
											{/await}
										{:else}
											{footerAttribution}
										{/if}
									</span>{footerSeparator}
								{/if}
								<span class="footer-disclaimer" data-slot="agency-disclaimer"
									>{footerWords.disclaimer(agencyName(footerAgency, data.provider))}</span
								>
							</p>
						{/if}
						<p
							class="mt-2 font-(family-name:--site-footer-tagline-font) text-xs text-muted-foreground"
							data-slot="footer-tagline"
						>
							{footerWords.tagline}
						</p>
						<p class="mt-2 text-xs text-pretty text-muted-foreground" data-slot="ai-note">
							{footerWords.aiNote.before}<a class="text-primary underline" href={REPOSITORY_URL}
								>{footerWords.aiNote.link}</a
							>{footerWords.aiNote.after}
						</p>
					{/snippet}
				</SiteFooter>
			{/if}
		{/snippet}
	</AppShell>
</SiteRoot>

<style>
	/* The kit's own tagline is empty here, and its margin with it. */
	:global([data-slot='footer'] .footer-brand > span:empty) {
		display: none;
	}
	/* The map camera uses viewport coordinates independently of the reading frame. */
	.map-flow {
		position: fixed;
		inset: 0;
		inset-block-end: var(--expanded-map-credit, 0px);
		--chrome-offset: calc(
			var(--app-frame-chrome-height, var(--nav-clearance)) + var(--app-frame-paired, 0) * 1rem
		);
		--app-left-rail-offset: calc(var(--app-frame-paired, 0) * (min(17rem, 36vw) + 1rem));
	}
	.map-source-footer {
		position: fixed;
		inset-inline: 0;
		inset-block-end: 0;
		z-index: var(--z-content);
		pointer-events: none;
	}
	@media (width < 1024px) {
		.map-source-footer {
			display: none;
		}
	}
	:global([data-slot='app-frame'][data-rail-layout='compact']) .map-source-footer {
		display: none;
	}
	.dated-map-credit {
		max-block-size: 35dvh;
		overflow: auto;
		overscroll-behavior: contain;
		pointer-events: auto;
	}
	@media (min-width: 1024px) {
		.page-flow {
			--space-page-x: var(--space-card-gap);
			--detail-column-gap: var(--space-card-gap);
			--layout-control-rail-width: min(16rem, 25%);
		}
	}
	.footer-disclaimer {
		color: var(--secondary-foreground);
	}
</style>
