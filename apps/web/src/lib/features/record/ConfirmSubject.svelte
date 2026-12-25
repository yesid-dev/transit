<script lang="ts">
	import { untrack, type ComponentProps, type Snippet } from 'svelte';
	import { browser } from '$app/env';
	import { refreshAll } from '$app/navigation';
	import { ErrorPage, Surface } from '@yesid/ui/layout';
	import { getLocale, localizeHref } from '#lib/i18n/index.ts';
	import type { CityId } from '#lib/engine/cityId.ts';
	import type { Confirming, IdentityReading } from '#lib/server/lateIdentity.ts';
	import {
		detailMissingCopy,
		detailUnavailableCopy,
		errorPageCopy,
		type ConfirmedDetail,
	} from '#lib/site/errorPage.ts';
	import { isSettled, type Awaitable, type Ready } from '#lib/site/ready.ts';
	import RecordAnswer from './RecordAnswer.svelte';
	import RecordGroup from './RecordGroup.svelte';
	import RecordPending from './RecordPending.svelte';
	import RecordScreen from './RecordScreen.svelte';
	import ScreenTitle from './ScreenTitle.svelte';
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
		live = false,
		children,
	}: {
		kind: ConfirmedDetail;
		id: string;
		city: CityId;
		confirming: Ready<Confirming>;
		heading: Omit<ComponentProps<typeof ScreenTitle>, 'dot'>;
		live?: boolean;
		/** The page itself, drawn once its subject is confirmed. */
		children: Snippet;
	} = $props();

	/** As long as the engine may take over a timetable: past it, the stream is cut and asked again. */
	const STREAM_LIMIT_MS = 20_000;
	/** Each server may be a cold one, but a page that never fills must stop asking. */
	const REFRESH_LIMIT = 3;

	const locale = getLocale();
	const registerRetry = getRecordRetry();

	function limited(identity: Awaitable<IdentityReading>): Awaitable<IdentityReading> {
		if (!browser || isSettled(identity)) return identity;
		const lost = { kind: 'timeout' } as const;
		return Promise.race([
			identity.catch(() => lost),
			new Promise<IdentityReading>((resolve) => setTimeout(() => resolve(lost), STREAM_LIMIT_MS)),
		]);
	}
	const asked = $derived({ ...confirming, identity: limited(confirming.identity) });
	const readings = recoverReadings(
		() => asked,
		({ from, to }) => ({ screen: kind, city, id, from, to }),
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

	const subject = $derived([city, kind, id].join('/'));
	let refreshes = 0;
	/** The answer whose page could not be loaded again: it ends in the sentence, not in a wait. */
	let gaveUp = $state.raw<IdentityReading>();
	$effect(() => {
		// A page for another subject starts its own count.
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
				void refresh();
			});
		}
		async function refresh() {
			refreshes += 1;
			await refreshAll();
			// A new answer ends this effect; without one the page would wait for nothing.
			if (current) giveUp();
		}
		untrack(() => {
			if (refreshes < REFRESH_LIMIT) void refresh();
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
	const missing = $derived(detailMissingCopy(kind, locale));
</script>

<svelte:head>
	<!-- Only an answer keeps a page out of an index: a crawler that met a cold server must not drop
	     a real page because it was still waiting. -->
	{#if view === 'missing' || view === 'unavailable'}<meta name="robots" content="noindex" />{/if}
</svelte:head>

{#if view === 'available'}
	{@render children()}
{:else if view === 'missing'}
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
			<RecordGroup class="gap-(--space-card-gap) py-(--space-card-gap)">
				<div data-screen-intro><ScreenTitle {...heading} dot={false} /></div>
				<div data-slot="screen-content">
					<div data-slot="screen-answer">
						{#if view === 'unavailable'}
							<RecordAnswer
								{locale}
								value={null}
								state="unknown"
								sentence={detailUnavailableCopy[kind][locale]}
							/>
						{:else if view === 'busy'}
							<RecordPending {locale} busy shape="answer" />
						{:else}
							<RecordPending {locale} {live} shape="answer" />
						{/if}
					</div>
				</div>
			</RecordGroup>
		</RecordScreen>
	</Surface>
{/if}
