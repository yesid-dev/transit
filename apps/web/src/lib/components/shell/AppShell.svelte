<script lang="ts">
	import { observedSize } from '#lib/utils/observedSize.ts';
	import type { LivePresentation } from '#lib/live/livePresentation.ts';
	import type { NavigationLifecycle } from '@yesid/ui/brand';
	import { setContext, untrack, type Snippet } from 'svelte';
	import { DEFAULT_LOCALE, getLocale, type Locale } from '#lib/i18n/index.ts';
	import { frameRouteForPath } from '#lib/site/frameRoutes.ts';
	import { providerHasAlerts } from '#lib/providers/providers.ts';
	import type { SearchList } from '#lib/search/transitSearch.ts';
	import { AppFrame, AnnouncementBanner, type SurfaceRailContext } from '@yesid/ui/layout';
	import { Skeleton } from '@yesid/ui/skeleton';
	import * as publicEnv from '$app/env/public';
	import { siteBanner } from '#lib/site/announcement.ts';
	import { clockOnFocus, frameClock } from '#lib/site/frameState.ts';
	import type { PublicCity, PublicProvider } from '#lib/schemas/providers.ts';
	import NavPill from './NavPill.svelte';
	import {
		aboutRailContext,
		frameSurfaceRailContext,
		mapControlsSheetContext,
		mapControlsVisibilityContext,
		missingSubjectContext,
		type AboutRailContext,
		type MapControlsSheetContext,
		type RegisterFrameSurfaceRail,
		type RegisterMapControlsVisibility,
		type RegisterMissingSubject,
	} from './shellContext.ts';
	import FrameControls, {
		FrameControlsExtensionContext,
		type FrameControlsExtension,
	} from './FrameControls.svelte';
	import {
		frameControlsState,
		frameCopy,
		recordStartNotice,
		recordEndNotice,
	} from './frameControlsState.ts';
	import { provideRecordPeriodNotice } from '#lib/site/recordPeriodNoticeContext.ts';
	import { provideDayOneRecordNotice } from '#lib/site/dayOneRecordContext.ts';
	import { screenDayOneNotice } from '#lib/site/dayOneRecord.ts';
	import { provideRecordPageStamp } from '#lib/site/recordPageStampContext.ts';
	import { recordStamp } from '#lib/site/presenter.ts';
	import { LoadingSpinner } from '@yesid/ui/dashboard';
	import RecordPatience from '#lib/features/record/RecordPatience.svelte';
	import RecordCard from '#lib/features/record/RecordCard.svelte';
	import { cardWaitingWords } from '#lib/features/record/recordWaiting.ts';

	interface AppShellProps {
		navigation: NavigationLifecycle;
		navigating?: boolean;
		fullViewport?: boolean;
		mapCreditHeight?: number;
		locale?: Locale;
		url: URL;
		routeId?: string | null;
		providerId?: string;
		provider: PublicCity | null;
		providers?: PublicProvider[];
		routeTypes?: readonly number[];
		discoveryError?: boolean;
		search?: string;
		searchList?: SearchList;
		searchPresentation?: LivePresentation | null;
		mainLabel?: string;
		errorPage?: boolean;
		main: Snippet;
		footer?: Snippet;
	}

	let {
		navigation,
		navigating = false,
		fullViewport = false,
		mapCreditHeight = 0,
		locale: localeProp,
		url,
		routeId,
		providerId,
		provider,
		providers,
		routeTypes = [],
		discoveryError,
		search = $bindable(''),
		searchList,
		searchPresentation,
		mainLabel,
		errorPage = false,
		main,
		footer,
	}: AppShellProps = $props();

	const contextLocale = getLocale();
	const locale = $derived<Locale>(localeProp ?? contextLocale ?? DEFAULT_LOCALE);
	const copy = $derived(frameCopy[locale]);
	const banner = siteBanner(publicEnv.PUBLIC_SITE_STAGE);
	let announcementHeight = $state(0);
	let now = $state(new Date());
	const clock = $derived(frameClock(provider, now));
	let lentMissingSubject = $state.raw<{ missing: () => boolean; owner?: string | null }>();
	const registerMissingSubject: RegisterMissingSubject = (missing) => {
		const entry = { missing, owner: untrack(() => routeId) };
		lentMissingSubject = entry;
		return () => {
			if (lentMissingSubject === entry) lentMissingSubject = undefined;
		};
	};
	setContext(missingSubjectContext, registerMissingSubject);
	const missingInPlace = $derived(
		lentMissingSubject && lentMissingSubject.owner === routeId
			? lentMissingSubject.missing()
			: false,
	);
	const notFound = $derived(errorPage || missingInPlace);

	let wasMissingInPlace = false;
	let displacedFocus: Element | null = null;
	$effect.pre(() => {
		const nowMissing = missingInPlace;
		if (nowMissing && !wasMissingInPlace && typeof document !== 'undefined') {
			const active = document.activeElement;
			displacedFocus =
				active instanceof Element &&
				active !== document.body &&
				active !== document.documentElement &&
				!active.closest('[data-slot="app-frame-header"], .streaming-footer, footer')
					? active
					: null;
		} else {
			displacedFocus = null;
		}
		wasMissingInPlace = nowMissing;
	});
	$effect(() => {
		if (!missingInPlace || !displacedFocus || typeof document === 'undefined') return;
		const previous = displacedFocus;
		displacedFocus = null;
		const active = document.activeElement;
		const fellToDocument =
			active === null || active === document.body || active === document.documentElement;
		if (!previous.isConnected && fellToDocument) {
			shellRoot?.querySelector<HTMLElement>('#main')?.focus({ preventScroll: true });
		}
	});
	const frame = $derived(frameControlsState(url, clock, notFound, routeTypes));
	// An agency that publishes no notices has no period or view to choose on Service alerts.
	const noAlertChoices = $derived(
		provider != null &&
			!providerHasAlerts(provider) &&
			frameRouteForPath(url.pathname)?.id === 'alerts',
	);
	const usesAboutRail = $derived(!fullViewport && frame.usesAboutRail && !noAlertChoices);
	const aboutLabel = $derived(frame.mode === 'live' ? copy.aboutLiveFigures : copy.aboutFigures);
	let aboutCards = $state.raw<{ card: Snippet }[]>([]);
	let aboutRailPlacement = $state<'both' | 'rail' | 'inline'>('both');
	let mainHasPending = $state(true);
	let shellRoot = $state<HTMLDivElement>();
	setContext<AboutRailContext>(aboutRailContext, {
		active: () => usesAboutRail,
		renderInline: () => aboutRailPlacement !== 'rail',
		register: (card) => {
			const entry = { card };
			aboutCards = [...aboutCards, entry];
			return () => {
				aboutCards = aboutCards.filter((item) => item !== entry);
			};
		},
	});
	const activeAboutCard = $derived(aboutCards.at(-1)?.card);
	const showEvidenceRail = $derived(
		usesAboutRail &&
			aboutRailPlacement !== 'inline' &&
			(Boolean(activeAboutCard) || mainHasPending),
	);

	function observePending(node: HTMLElement) {
		const sync = () => {
			mainHasPending = node.querySelector('[data-record-pending]') !== null;
		};
		sync();
		if (typeof MutationObserver === 'undefined') return;
		const observer = new MutationObserver(sync);
		observer.observe(node, {
			subtree: true,
			childList: true,
			attributes: true,
			attributeFilter: ['data-record-pending'],
		});
		return () => observer.disconnect();
	}

	$effect(() => {
		if (
			!usesAboutRail ||
			typeof window === 'undefined' ||
			typeof window.matchMedia !== 'function'
		) {
			aboutRailPlacement = 'both';
			return;
		}
		const media = window.matchMedia('screen and (min-width: 90rem)');
		const frameEl = shellRoot?.querySelector<HTMLElement>('[data-slot="app-frame"]') ?? null;
		const sync = () => {
			const layout = frameEl?.dataset.railLayout;
			const paired =
				layout === 'paired' ||
				(layout === undefined && document.documentElement.dataset.appFrameRails !== 'compact');
			aboutRailPlacement = media.matches && paired ? 'rail' : 'inline';
		};
		sync();
		media.addEventListener('change', sync);
		const observer =
			frameEl && typeof MutationObserver !== 'undefined' ? new MutationObserver(sync) : null;
		observer?.observe(frameEl!, { attributes: true, attributeFilter: ['data-rail-layout'] });
		return () => {
			media.removeEventListener('change', sync);
			observer?.disconnect();
		};
	});
	provideRecordPageStamp(() =>
		frame.usesFrameRecord && frame.period ? recordStamp(frame.period, locale) : undefined,
	);
	let mapControlsVisibility = $state.raw<() => boolean>();
	const registerMapControlsVisibility: RegisterMapControlsVisibility = (visible) => {
		mapControlsVisibility = visible;
		return () => {
			if (mapControlsVisibility === visible) mapControlsVisibility = undefined;
		};
	};
	setContext(mapControlsVisibilityContext, registerMapControlsVisibility);
	const mapControlsVisible = $derived(mapControlsVisibility?.() ?? false);
	let mapControlsOpen = $state(false);
	setContext<MapControlsSheetContext>(mapControlsSheetContext, {
		open: () => mapControlsOpen,
		setOpen: (value) => {
			mapControlsOpen = value;
		},
	});
	$effect(() => {
		if (!fullViewport || !mapControlsVisible) mapControlsOpen = false;
	});
	let mapRailScrollMore = $state(false);
	// Only the shown desktop rail measures; revealing it re-runs the check, so the cue appears once
	// the controls fade in rather than over the loading poster.
	function observeMapRailScroll(node: HTMLElement, active: boolean) {
		if (!active) return;
		const scroller = node.closest<HTMLElement>(
			'.app-frame-controls-rail[data-slot="surface-rail"]:not(.surface-rail--mobile)',
		);
		if (!scroller) {
			mapRailScrollMore = false;
			return;
		}
		const update = () => {
			mapRailScrollMore = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 2;
		};
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(scroller);
		observer?.observe(node);
		scroller.addEventListener('scroll', update, { passive: true });
		update();
		return () => {
			observer?.disconnect();
			scroller.removeEventListener('scroll', update);
			mapRailScrollMore = false;
		};
	}
	// A city on its first capture day has no Record yet: its screens explain when the first day
	// appears, with Live now beside it, instead of a date notice about a record that is still empty.
	const dayOne = $derived(screenDayOneNotice(url, provider, locale, frame));
	provideDayOneRecordNotice(() => (frame.map ? null : dayOne));
	provideRecordPeriodNotice(() =>
		dayOne
			? frame.map
				? dayOne.text
				: null
			: (recordStartNotice(frame.beforeRecord, locale) ??
				recordEndNotice(frame.afterRecord, locale)),
	);
	let surfaceControls = $state.raw<
		{
			rail: Snippet<[SurfaceRailContext]>;
			summary?: () => string | undefined;
			owner?: string | null;
		}[]
	>([]);
	const registerSurfaceControls: RegisterFrameSurfaceRail = (rail, summary) => {
		const entry = { rail, summary, owner: untrack(() => routeId) };
		surfaceControls = [...surfaceControls, entry];
		return () => {
			surfaceControls = surfaceControls.filter((control) => control !== entry);
		};
	};
	// The shell draws before the page. On a move to another route the old page's controls would be
	// read again with the next page's data, so they leave in the update that changes the route.
	const lentControls = $derived(surfaceControls.filter((entry) => entry.owner === routeId));
	const surfaceSummary = $derived(lentControls.at(-1)?.summary?.());
	setContext(frameSurfaceRailContext, registerSurfaceControls);
	let lentExtension = $state.raw<{ extension: FrameControlsExtension; owner?: string | null }>();
	const controlsExtension = $derived(
		lentExtension?.owner === routeId ? lentExtension?.extension : undefined,
	);
	setContext(FrameControlsExtensionContext, (extension: FrameControlsExtension) => {
		const entry = { extension, owner: untrack(() => routeId) };
		lentExtension = entry;
		return () => {
			if (lentExtension === entry) lentExtension = undefined;
		};
	});

	$effect(() => {
		const root = document.documentElement;
		root.style.setProperty('--announcement-height', `${announcementHeight}px`);
		return () => root.style.removeProperty('--announcement-height');
	});
</script>

{#snippet header()}
	{#if banner}
		<div
			data-slot="app-shell-chrome"
			{@attach observedSize('clientHeight', (value) => (announcementHeight = value))}
		>
			<AnnouncementBanner id={banner.id} {...banner[locale]} />
		</div>
	{/if}
	<NavPill
		{navigation}
		{locale}
		{url}
		{providerId}
		{clock}
		{providers}
		{discoveryError}
		bind:search
		{searchList}
		{searchPresentation}
	/>
{/snippet}

{#snippet railContents(context: SurfaceRailContext)}
	<FrameControls {context} {locale} {url} {clock} {frame} extension={controlsExtension}>
		{#snippet beforeCuts()}
			{#each lentControls as { rail } (rail)}
				{@render rail(context)}
			{/each}
		{/snippet}
	</FrameControls>
	{#if context.presentation === 'desktop'}
		{@render controlsExtension?.after?.()}
	{/if}
	{#if controlsExtension}
		{#each lentControls as { rail } (rail)}
			{@render rail(context)}
		{/each}
	{/if}
{/snippet}

{#snippet rail(context: SurfaceRailContext)}
	{#if fullViewport}
		{@const railVisible =
			context.presentation === 'mobile'
				? mapControlsVisible || mapControlsOpen
				: mapControlsVisible}
		<div
			class="map-rail [&>*]:[min-inline-size:0]"
			class:desktop={context.presentation === 'desktop'}
			data-map-rail-visible={railVisible}
			data-rail-scroll-more={context.presentation === 'desktop' && railVisible && mapRailScrollMore
				? 'true'
				: undefined}
			aria-hidden={railVisible ? undefined : true}
			inert={!railVisible}
			{@attach (node) =>
				observeMapRailScroll(node, context.presentation === 'desktop' && railVisible)}
		>
			{@render railContents(context)}
			{#if context.presentation === 'desktop' && railVisible && mapRailScrollMore}
				<div class="map-rail-scroll-cue" aria-hidden="true">
					<div class="map-rail-scroll-fade" data-slot="map-rail-scroll-cue">
						<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
							<path
								d="M2.5 4.5 6 8l3.5-3.5"
								fill="none"
								stroke="currentColor"
								stroke-width="1.5"
								stroke-linecap="round"
								stroke-linejoin="round"
							/>
						</svg>
					</div>
				</div>
			{/if}
		</div>
	{:else}
		{@render railContents(context)}
	{/if}
{/snippet}

{#snippet streamingFooter()}
	<div class="streaming-footer">{@render footer?.()}</div>
{/snippet}

{#snippet aboutRail()}
	{#if activeAboutCard}
		{@render activeAboutCard()}
	{:else if mainHasPending}
		<div data-slot="about-rail-placeholder">
			<RecordCard title={aboutLabel} class="sm:px-4">
				<div class="grid gap-3" aria-busy="true">
					{#each [0, 1, 2, 3] as row (row)}
						<div class="grid gap-1.5" aria-hidden="true">
							<Skeleton class="h-4 w-24" />
							<Skeleton class="h-4 w-full" />
							<Skeleton class="h-4 w-2/3" />
						</div>
					{/each}
					<div class="about-rail-loading">
						<LoadingSpinner />
						<span>
							{frame.mode === 'live'
								? cardWaitingWords.loadingLive[locale]
								: cardWaitingWords.loading[locale]}
						</span>
					</div>
				</div>
			</RecordCard>
		</div>
	{/if}
{/snippet}

<div
	bind:this={shellRoot}
	class="app-shell-root circuit-grid bg-background text-foreground"
	data-full-viewport={fullViewport}
	data-about-rail={showEvidenceRail ? 'true' : undefined}
	data-day-one-record={dayOne ? 'true' : undefined}
	style:--map-source-clearance={fullViewport ? `${mapCreditHeight}px` : undefined}
	data-slot="app-shell"
	onfocusin={() => (now = clockOnFocus(provider, now))}
>
	<div
		class="route-progress"
		data-slot="route-progress"
		data-active={navigating ? 'true' : undefined}
		aria-hidden="true"
	>
		<div class="route-progress-bar"></div>
	</div>
	<AppFrame
		{header}
		footer={footer && !fullViewport ? streamingFooter : footer}
		{fullViewport}
		{mainLabel}
		controlsRail={frame.showRail && !noAlertChoices
			? {
					rail,
					label: copy.controls,
					summary: controlsExtension?.hideSummary?.()
						? undefined
						: frame.recordOnly && !frame.usesFrameRecord && !frame.map
							? surfaceSummary
							: frame.mode === 'live'
								? copy.live
								: frame.period?.preset
									? copy.presets[frame.period.preset]
									: copy.record,
					openAria: copy.open,
					closeAria: copy.close,
					handleLabel: copy.handleLabel,
					mobileVisible: fullViewport ? mapControlsVisible : true,
					showPill: !fullViewport,
					...(fullViewport
						? {
								open: mapControlsOpen,
								onOpenChange: (next: boolean) => {
									mapControlsOpen = next;
								},
							}
						: {}),
				}
			: undefined}
		evidence={showEvidenceRail
			? {
					rail: aboutRail,
					label: aboutLabel,
					openAria: copy.open,
					closeAria: copy.close,
					mobileVisible: false,
				}
			: undefined}
	>
		{#if fullViewport}
			{@render main()}
		{:else}
			<div class="streaming-main" {@attach observePending}>
				<RecordPatience
					{locale}
					period={frame.period}
					scope={(notFound ? 'error ' : '') + url.pathname + url.search}
					mode={frame.mode}
				>
					{@render main()}
				</RecordPatience>
			</div>
		{/if}
	</AppFrame>
</div>

<style>
	/* Top-of-viewport progress bar for route/filter transitions and active streamed loads. */
	.route-progress {
		position: fixed;
		inset-block-start: 0;
		inset-inline: 0;
		block-size: 3px;
		z-index: var(--z-overlay);
		pointer-events: none;
		overflow: hidden;
		opacity: 0;
		visibility: hidden;
		transition:
			opacity var(--duration-fast) var(--ease-out),
			visibility var(--duration-fast) var(--ease-out);
	}
	.route-progress[data-active='true'],
	.app-shell-root:has(.streaming-main :global([data-record-pending])) .route-progress {
		opacity: 1;
		visibility: visible;
		background: color-mix(in srgb, var(--primary) 18%, transparent);
	}
	.route-progress-bar {
		position: absolute;
		inset-block: 0;
		inline-size: 38%;
		border-radius: var(--radius-pill);
		background: var(--primary);
		transform: translateX(-110%);
	}
	@media (prefers-reduced-motion: no-preference) {
		.route-progress[data-active='true'] .route-progress-bar,
		.app-shell-root:has(.streaming-main :global([data-record-pending])) .route-progress-bar {
			animation: route-progress-glide 1.4s var(--ease-in-out) infinite;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.route-progress {
			transition: none;
		}
		.route-progress-bar {
			inline-size: 100%;
			transform: none;
			animation: none;
		}
	}
	@keyframes route-progress-glide {
		0% {
			transform: translateX(-110%);
		}
		100% {
			transform: translateX(300%);
		}
	}
	@media (forced-colors: active) {
		.route-progress-bar {
			background: Highlight;
		}
	}
	.about-rail-loading {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		font-size: var(--text-small);
		line-height: 1.375rem;
		color: var(--muted-foreground);
	}
	/* The content slot inherits AppFrame's measured header height (including its SSR fallback). */
	.streaming-main:has(:global([data-record-pending])) {
		min-block-size: calc(100dvh - var(--app-frame-header-height) + var(--space-card-gap));
	}
	/* Bound the hidden paint even if a reading below the viewport is still pending. */
	.app-shell-root:has(.streaming-main :global([data-record-pending])) .streaming-footer {
		animation: reveal-streaming-footer 10s step-end;
	}
	@keyframes reveal-streaming-footer {
		from {
			visibility: hidden;
		}
		to {
			visibility: visible;
		}
	}
	@media print {
		.streaming-main:has(:global([data-record-pending])) {
			min-block-size: 0;
		}
	}
	/* The paired reading rail and the page surface share the card gutter. */
	@media (min-width: 64rem) {
		.app-shell-root[data-full-viewport='false']
			:global([data-slot='app-frame']:not([data-rail-layout='compact']) > .app-frame-body) {
			--space-page-x: var(--space-card-gap);
		}
	}
	/* Below 90rem (1440px), or when compact at enlarged text, About these figures stays in flow inside main. */
	.app-shell-root[data-about-rail='true'] :global(.app-frame-body.with-evidence) {
		--app-frame-evidence-track: 0px;
	}
	.app-shell-root[data-about-rail='true']
		:global(.app-frame-body.with-controls-rail.with-evidence) {
		grid-template-columns: var(--app-frame-controls-track) minmax(0, 1fr);
	}
	.app-shell-root[data-about-rail='true']
		:global(.app-frame-body.with-evidence:not(.with-controls-rail)) {
		grid-template-columns: minmax(0, 1fr);
	}
	.app-shell-root[data-about-rail='true'] :global(.app-frame-evidence),
	.app-shell-root[data-about-rail='true']
		:global(.surface-rail-carrier:has(> .app-frame-evidence)) {
		display: none;
	}
	/* Even before JS hydrates, never show a pulsing right-rail skeleton when main has no pending reading. */
	.app-shell-root:not(:has(.streaming-main :global([data-record-pending])))
		:global([data-slot='about-rail-placeholder']) {
		display: none;
	}
	@media screen and (min-width: 90rem) {
		/* Symmetric side tracks and equal outer gutters keep main centered under the navbar pill
		   on both 3-column (with About rail) and 2-column (controls rail only) wide desktop pages. */
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-full-viewport='false']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact'])
					> .app-frame-body.with-controls-rail
			),
		.app-shell-root[data-full-viewport='false']
			:global(
				[data-slot='app-frame'][data-rail-layout='paired'] > .app-frame-body.with-controls-rail
			) {
			--app-frame-controls-track: minmax(
				0,
				calc(var(--app-frame-paired) * min(clamp(16rem, 18vw, 17.5rem), 22%))
			);
			--app-frame-evidence-track: var(--app-frame-controls-track);
			padding-inline: calc(var(--app-frame-paired) * var(--space-page-x));
			grid-template-columns: var(--app-frame-controls-track) minmax(0, 1fr) var(
					--app-frame-controls-track
				);
		}
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-full-viewport='false']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact'])
					> .app-frame-body.with-controls-rail
					> .app-frame-main
					.surface-shell:not(.surface-shell .surface-shell)
			),
		.app-shell-root[data-full-viewport='false']
			:global(
				[data-slot='app-frame'][data-rail-layout='paired']
					> .app-frame-body.with-controls-rail
					> .app-frame-main
					.surface-shell:not(.surface-shell .surface-shell)
			) {
			padding-inline: 0;
		}
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact']) > .app-frame-body.with-evidence
			),
		.app-shell-root[data-about-rail='true']
			:global([data-slot='app-frame'][data-rail-layout='paired'] > .app-frame-body.with-evidence) {
			--app-frame-evidence-track: minmax(
				0,
				calc(var(--app-frame-paired) * min(clamp(16rem, 18vw, 17.5rem), 22%))
			);
			padding-inline-end: calc(var(--app-frame-paired) * var(--space-page-x));
		}
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact'])
					> .app-frame-body.with-controls-rail.with-evidence
			),
		.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame'][data-rail-layout='paired']
					> .app-frame-body.with-controls-rail.with-evidence
			) {
			grid-template-columns: var(--app-frame-controls-track) minmax(0, 1fr) var(
					--app-frame-evidence-track
				);
		}
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact'])
					> .app-frame-body.with-evidence:not(.with-controls-rail)
			),
		.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame'][data-rail-layout='paired']
					> .app-frame-body.with-evidence:not(.with-controls-rail)
			) {
			grid-template-columns: minmax(0, 1fr) var(--app-frame-evidence-track);
		}
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact'])
					.surface-rail-carrier:has(> .app-frame-evidence)
			),
		.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame'][data-rail-layout='paired']
					.surface-rail-carrier:has(> .app-frame-evidence)
			) {
			display: var(--app-frame-rail-carrier-display, contents);
		}
		:global(:root:not([data-app-frame-rails='compact']))
			.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame']:not([data-rail-layout='compact'])
					.app-frame-evidence:not(.surface-rail--mobile)
			),
		.app-shell-root[data-about-rail='true']
			:global(
				[data-slot='app-frame'][data-rail-layout='paired']
					.app-frame-evidence:not(.surface-rail--mobile)
			) {
			--reading-rail-gap: calc(var(--app-frame-paired) * 1rem);
			--reading-rail-top: calc(var(--chrome-offset) + var(--reading-rail-gap));
			display: var(--app-frame-rail-display, flex);
			margin-block-start: var(--reading-rail-gap);
			margin-block-end: calc(var(--app-frame-paired) * var(--space-section-y));
			top: var(--reading-rail-top);
			max-height: calc(100dvh - var(--reading-rail-top) - 1rem);
		}
	}
	/* The page heading starts level with the paired controls rail, which sits 1rem below the
	   header. The compact layout keeps the surface's own fluid padding. */
	.app-shell-root[data-full-viewport='false']
		:global(
			.with-controls-rail > .app-frame-main .surface-shell:not(.surface-shell .surface-shell)
		) {
		padding-block-start: calc(
			var(--app-frame-paired) * 1rem + var(--app-frame-compact) * clamp(1.5rem, 4vw, 2.5rem)
		);
	}
	/* The phone controls pill keeps the chosen period readable: when "Options" and the period do
	   not fit on one line (enlarged text), the period takes its own line instead of being cut. */
	.app-shell-root :global([data-slot='surface-rail-mobile'] .surface-rail-pill) {
		white-space: normal;
	}
	.app-shell-root :global([data-slot='surface-rail-mobile'] .surface-rail-pill-copy) {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		column-gap: 0.5rem;
	}
	.app-shell-root :global([data-slot='surface-rail-mobile'] .surface-rail-pill-summary-space) {
		container-type: normal;
	}
	.app-shell-root :global([data-slot='surface-rail-mobile'] .surface-rail-pill-summary-text) {
		overflow: visible;
		text-overflow: clip;
		white-space: nowrap;
	}
	.app-shell-root[data-full-viewport='true'] {
		--map-touch-controls-clearance: max(
			calc(1.625rem + env(safe-area-inset-bottom, 0px) + var(--size-tap-min)),
			calc(var(--floating-pill-clearance) + 0.5rem)
		);
		--map-touch-row-bottom: calc(
			var(--map-source-clearance, 0px) + var(--map-touch-controls-clearance)
		);
	}
	.map-rail {
		--map-rail-gap: 1rem;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		grid-auto-rows: max-content;
		min-inline-size: 0;
		gap: var(--map-rail-gap);
		transition: opacity var(--duration-normal) var(--ease-out);
	}
	.map-rail[data-map-rail-visible='false'] {
		visibility: hidden;
		opacity: 0;
	}
	/* While the map loads, the hidden rail keeps its size (the focus inset and the fade-in stay
	   exact) but its card must not paint a scrollbar over the loading poster. */
	.app-shell-root[data-full-viewport='true']
		:global(
			.app-frame-controls-rail[data-slot='surface-rail']:not(.surface-rail--mobile):has(
					.map-rail[data-map-rail-visible='false']
				)
		) {
		overflow: clip;
		/* SurfaceRail sets pointer-events inline; the hidden box must not catch map drags. */
		pointer-events: none !important;
	}
	@media (prefers-reduced-motion: reduce) {
		.map-rail {
			transition: none;
		}
	}
	.app-shell-root[data-full-viewport='true']
		:global(.app-frame-controls-rail[data-slot='surface-rail']:not(.surface-rail--mobile)) {
		max-block-size: max(
			0px,
			calc(
				100dvh - var(--app-frame-chrome-height, var(--nav-clearance)) -
					var(--map-source-clearance, 0px) - 2rem
			)
		);
		overscroll-behavior: contain;
		scrollbar-gutter: stable;
	}
	@media (max-height: 58rem) {
		.app-shell-root[data-full-viewport='true']
			:global(.app-frame-controls-rail[data-slot='surface-rail']:not(.surface-rail--mobile)) {
			max-block-size: max(
				0px,
				calc(
					100dvh - var(--app-frame-chrome-height, var(--nav-clearance)) -
						var(--map-source-clearance, 0px) - 1.25rem
				)
			);
		}
	}
	/* The legend follows the control cards at the same 0.5rem gap they keep between themselves
	   (FrameControls' gap-2), in both views and at every height. */
	.map-rail.desktop {
		--map-rail-gap: 0.5rem;
	}
	.map-rail-scroll-cue {
		position: sticky;
		inset-block-end: 0;
		block-size: 0;
		margin-block-start: calc(0px - var(--map-rail-gap));
		overflow: visible;
		pointer-events: none;
		z-index: 2;
	}
	.map-rail-scroll-fade {
		position: absolute;
		inset-inline: 1px;
		inset-block-end: 1px;
		block-size: 2.5rem;
		display: flex;
		align-items: flex-end;
		justify-content: center;
		padding-block-end: 0.2rem;
		border-end-start-radius: calc(var(--radius-lg) - 1px);
		border-end-end-radius: calc(var(--radius-lg) - 1px);
		background: linear-gradient(to bottom, transparent, var(--card) 82%);
		color: var(--muted-foreground);
	}
	.app-shell-root[data-full-viewport='true'] :global([data-slot='surface-rail-mobile']) {
		--surface-rail-stack-offset: var(--map-source-clearance);
	}
	/* Portalled search and map dialogs retain the app's stacking and safe-area tokens. */
	.app-shell-root:has(:global([data-slot='footer'] :focus-visible))
		:global([data-slot='app-frame-chrome']) {
		position: relative;
	}

	:global(
			.app-shell-root:is(
				:not([data-day-one-record='true']):has([data-slot='footer'][data-in-view='true']),
				[data-day-one-record='true']:has([data-slot='footer'] :focus-visible)
			)
		)
		:global(
			:is([data-slot='surface-rail-mobile'], [data-testid='toc-pill']):not(:focus-within):not(
					:has([aria-expanded='true'])
				)
		) {
		opacity: 0;
		pointer-events: none;
	}
</style>
