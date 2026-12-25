<script lang="ts">
	import { getContext, onDestroy, untrack, type ComponentProps, type Snippet } from 'svelte';
	import { browser } from '$app/env';
	import { navigating, page } from '$app/state';
	import { ErrorPage, Surface } from '@yesid/ui/layout';
	import {
		missingSubjectContext,
		type RegisterMissingSubject,
	} from '#lib/components/shell/shellContext.ts';
	import { getLocale, localizeHref } from '#lib/i18n/index.ts';
	import type { CityId } from '#lib/engine/cityId.ts';
	import type { Confirming, IdentityReading } from '#lib/server/lateIdentity.ts';
	import {
		detailMissingCopy,
		detailUnavailableCopy,
		errorPageCopy,
		type ConfirmedDetail,
	} from '#lib/site/errorPage.ts';
	import { usePageTitle } from '#lib/seo/pageTitle.ts';
	import { reportClientError } from '#lib/site/clientReport.ts';
	import { reloadPage } from '#lib/site/pageReload.ts';
	import { isSettled, type Awaitable, type Ready } from '#lib/site/ready.ts';
	import RecordAnswer from './RecordAnswer.svelte';
	import RecordGroup from './RecordGroup.svelte';
	import RecordPending from './RecordPending.svelte';
	import RecordScreen from './RecordScreen.svelte';

	import { getRecordRetry } from './recordPatience.ts';
	import { recoverReadings } from './recordRecovery.svelte.ts';

	/**
	 * A detail page whose subject the server could not confirm before the first byte. The title and
	 * the waiting state stand until the answer comes: the page, its not-found state, or, after the
	 * screen's usual tries, one sentence with the screen's "Try again".
	 */
	let {
		kind,
		id,
		city,
		confirming,
		heading,
		tight = true,
		view: mode,
		waiting,
		parameters,
		children,
	}: {
		kind: ConfirmedDetail;
		id: string;
		city: CityId;
		confirming: Ready<Confirming>;
		/** The page's own title block. */
		heading: Snippet;
		/** On a wide screen the answer sits close under the title, as the page itself sets it. */
		tight?: boolean;
		view: 'live' | 'record';
		/** What the page itself draws at its top while it waits, so nothing moves when it comes. */
		waiting: Pick<ComponentProps<typeof RecordPending>, 'shape' | 'live' | 'liveAnswer'>;
		/** The page's own address parameters, when they name the subject too. */
		parameters?: string;
		/** The page itself, drawn once confirmed. A page without one is always loaded again. */
		children?: Snippet;
	} = $props();

	/** The server stops at 20 s; a stream still silent then was cut, and is asked again. */
	const STREAM_LIMIT_MS = 20_000;
	/** Each server may be a cold one, but a page that never fills must stop asking. */
	const REFRESH_LIMIT = 3;

	const locale = getLocale();
	const registerRetry = getRecordRetry();

	let streamLimit: ReturnType<typeof setTimeout> | undefined;
	onDestroy(() => clearTimeout(streamLimit));
	function limited(identity: Awaitable<IdentityReading>): Awaitable<IdentityReading> {
		if (!browser || isSettled(identity)) return identity;
		const lost = { kind: 'timeout' } as const;
		clearTimeout(streamLimit);
		let limit: ReturnType<typeof setTimeout>;
		const late = new Promise<IdentityReading>((resolve) => {
			streamLimit = limit = setTimeout(() => resolve(lost), STREAM_LIMIT_MS);
		});
		return Promise.race([identity.catch(() => lost), late]).finally(() => clearTimeout(limit));
	}
	const asked = $derived({ ...confirming, identity: limited(confirming.identity) });
	const readings = recoverReadings(
		() => asked,
		({ from, to }) => ({ screen: kind, city, id, from, to, page: parameters }),
		// The cards of the page drawn inside ask with the page's own direction, days and hours.
		false,
	);
	const identity = $derived((readings() ?? asked).identity);
	let arrived = $state.raw<{ from: unknown; result: IdentityReading }>();
	$effect(() => {
		const source = identity;
		if (isSettled(source)) return;
		let current = true;
		void source.then((result) => {
			if (current) arrived = { from: source, result };
		});
		return () => {
			current = false;
		};
	});
	const result = $derived(
		isSettled(identity) ? identity : arrived?.from === identity ? arrived.result : null,
	);

	/** Settles once the visitor has stopped going elsewhere: a second click replaces the first. */
	async function arrival() {
		let waited: Promise<void> | null = null;
		while (navigating.complete && navigating.complete !== waited) {
			waited = navigating.complete;
			await waited.catch(() => {});
		}
	}

	const subject = $derived(
		[city, kind, id, parameters, mode, confirming.from, confirming.to].join('/'),
	);
	let refreshes = 0;
	/** The answer whose page could not be loaded again: it ends in the sentence, not in a wait. */
	let gaveUp = $state.raw<IdentityReading>();
	$effect(() => {
		// A page for another subject, view or period starts its own count.
		void subject;
		refreshes = 0;
	});
	$effect(() => {
		if (result?.kind !== 'answer' || !result.answer.refresh) return;
		const answered = result;
		let current = true;
		let release: (() => void) | undefined;
		function giveUp() {
			gaveUp = answered;
			release = registerRetry?.(() => {
				release?.();
				gaveUp = undefined;
				refreshes = 0;
				void refresh(true);
			});
		}
		async function refresh(pressed = false) {
			refreshes += 1;
			const { href } = page.url;
			// Never draw this page over the one the visitor is opening, or under a changed address.
			const here = () => current && !navigating.to && page.url.href === href;
			await reloadPage(href, here, pressed);
			const left = !here();
			// A visitor on the way to another page must not see this one fail behind them.
			await arrival();
			// A new answer ends this effect; without one the page would wait for nothing.
			if (!current) return;
			if (left && refreshes < REFRESH_LIMIT) void refresh();
			else giveUp();
		}
		untrack(() => {
			if (!answered.answer.late && refreshes < REFRESH_LIMIT) void refresh();
			else giveUp();
		});
		return () => {
			current = false;
			release?.();
		};
	});

	const view = $derived.by(() => {
		if (result === null) return 'waiting';
		if (result.kind === 'busy' || result.kind === 'timeout') return 'busy';
		if (result.kind !== 'answer' || gaveUp === result) return 'unavailable';
		if (result.answer.refresh) return 'waiting';
		return result.answer.state;
	});
	$effect(() => {
		if (view !== 'unavailable') return;
		// The page itself answered 200, so nothing else tells us that a visitor ended here.
		const reloaded = result?.kind === 'answer' && !result.answer.late;
		const name = reloaded ? 'detail_page_reload_failed' : 'detail_page_unanswered';
		untrack(() => reportClientError({ kind: 'app', name, route: page.route.id, city }));
	});
	// A trip's address always leads elsewhere, and only that page can say the trip is gone.
	const missing = $derived(
		view === 'missing' && kind !== 'trip' ? detailMissingCopy(kind, locale) : null,
	);
	// The layout reads both once more after the loaded page has no subject left to confirm.
	usePageTitle(() => (confirming && missing ? `404 · ${missing.heading}` : null));
	const registerMissing = getContext<RegisterMissingSubject | undefined>(missingSubjectContext);
	$effect(() => registerMissing?.(() => Boolean(confirming && missing)));
	const unavailable = $derived(detailUnavailableCopy[kind][locale]);
</script>

<svelte:head>
	<!-- Only an answer keeps a page out of an index: a crawler that met a cold server must not drop
	     a real page because it was still waiting. A trip's address is never indexed at all. -->
	{#if missing || (view === 'unavailable' && kind !== 'trip')}
		<meta name="robots" content="noindex" />
	{/if}
</svelte:head>

{#if view === 'available'}
	{@render children?.()}
{:else if missing}
	<ErrorPage
		status={404}
		heading={missing.heading}
		body={missing.body}
		illustration="none"
		suggestionsLabel={errorPageCopy[locale].suggestionsLabel}
		suggestions={missing.suggestions.map(({ href, label }) => ({
			href: localizeHref(href, locale),
			label,
		}))}
	/>
{:else}
	<Surface>
		<RecordScreen>
			<!-- Waiting for a turn is still waiting: the shell keeps the rail and the footer's place. -->
			<div
				data-slot="screen-content"
				data-record-pending={view === 'unavailable' ? undefined : ''}
				class:ended={view === 'unavailable'}
			>
				<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
					{#if tight}
						<div data-screen-intro class="min-[1280px]:-mb-4">{@render heading()}</div>
					{:else}
						{@render heading()}
					{/if}
					<div data-slot="screen-answer">
						{#if view === 'unavailable'}
							<RecordAnswer {locale} value={null} state="unknown" sentence={unavailable} />
						{:else}
							<!-- Without scripts nothing can fill the page in: it says so, with a way to ask again. -->
							<noscript>
								<p>
									{unavailable}
									<a
										class="inline-flex min-h-11 items-center text-primary underline"
										href={page.url.pathname + page.url.search}
										>{locale === 'fr' ? 'Réessayer' : 'Try again'}</a
									>
								</p>
							</noscript>
							<div class="scripted">
								{#if view === 'busy'}
									<RecordPending {locale} {...waiting} busy />
								{:else}
									<RecordPending {locale} {...waiting} />
								{/if}
							</div>
						{/if}
					</div>
				</RecordGroup>
			</div>
		</RecordScreen>
	</Surface>
{/if}

<style>
	/* Nothing is on its way any more: the title's placeholders keep their room, so nothing moves. */
	.ended :global([data-slot='skeleton']) {
		visibility: hidden;
	}
	@media (scripting: none) {
		.scripted {
			display: none;
		}
	}
</style>
