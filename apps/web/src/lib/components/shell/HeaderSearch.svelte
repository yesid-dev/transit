<script lang="ts">
	import { tick } from 'svelte';
	import { goto } from '$app/navigation';
	import SearchIcon from '@lucide/svelte/icons/search';
	import { resetFocusAfterNavigation } from '@yesid/ui/brand';
	import { delocalizePath, localizeHref, type Locale } from '#lib/i18n/index.ts';
	import { navPillCopy } from '#lib/i18n/messages.ts';
	import { createAddressLookup } from '#lib/search/addressLookup.svelte.ts';
	import { readLiveMapChoice } from '#lib/search/liveMapChoice.ts';
	import {
		searchHitHref,
		searchPageHref,
		searchQueryState,
		searchScope,
		withAddresses,
		type SearchHit,
		type SearchList,
	} from '#lib/search/transitSearch.ts';
	import type { LivePresentation } from '#lib/live/livePresentation.ts';
	import { headerSearchCopy, searchListNotice } from './headerSearch.copy.ts';
	import SearchResultsList from './SearchResultsList.svelte';
	import { carryFrameState } from '#lib/site/frameState.ts';

	interface Props {
		locale: Locale;
		providerId: string;
		/** The URL the reader sees, including shallow view changes. */
		url: URL;
		list: SearchList;
		presentation?: LivePresentation | null;
		query?: string;
		/**
		 * Inside the phone search sheet: the list stays under the field, Escape closes the sheet,
		 * and the sheet leads the reader to a chosen row or to the search page itself.
		 */
		sheet?: { dismiss: () => void; follow: (href: string) => void } | null;
	}

	let {
		locale,
		providerId,
		url,
		list,
		presentation = null,
		query = $bindable(''),
		sheet = null,
	}: Props = $props();

	const uid = $props.id();
	const listId = `${uid}-results`;
	const copy = $derived(navPillCopy[locale]);
	const text = $derived(query.trim());
	const queryState = $derived(searchQueryState(query));
	let open = $state(true);
	let form = $state<HTMLFormElement>();
	let input = $state<HTMLInputElement>();
	let results = $state<ReturnType<typeof SearchResultsList>>();
	let active = $state<string | null>(null);
	const lookup = createAddressLookup(() => ({ providerId, locale }));
	const asked = $derived(lookup.for(text));
	const shownList = $derived(asked?.state === 'done' ? withAddresses(list, asked.found) : list);
	const address = $derived.by(() => {
		const row = queryState === 'ready' && list.indexSettled !== false ? lookup.row(text) : null;
		return row ? { state: row, onask: () => lookup.ask(text) } : null;
	});
	const listed = $derived(
		queryState === 'ready' && (list.groups.length > 0 || !list.pending || address !== null),
	);
	const shown = $derived((open || sheet !== null) && queryState !== 'empty');
	const localized = (href: string) => carryFrameState(localizeHref(href, locale, providerId), url);
	const localizedHit = (href: string) => {
		const raw = localizeHref(href, locale, providerId);
		const target = new URL(raw, url);
		const explicitMode = target.searchParams.get('frameMode');
		const carried = carryFrameState(raw, url);
		if (!explicitMode) return carried;
		const finalTarget = new URL(carried, url);
		finalTarget.searchParams.set('frameMode', explicitMode);
		return finalTarget.pathname + finalTarget.search + finalTarget.hash;
	};
	const hrefs = $derived({
		hit: (hit: SearchHit) =>
			localizedHit(
				searchHitHref(hit, { path: delocalizePath(url.pathname), params: url.searchParams }),
			),
		all: localized(searchPageHref(text, searchScope(list.groups[0]?.kind ?? null))),
		lines: localized('/lines'),
		stops: localized('/stops'),
	});

	// Totals are spoken once typing pauses, never on every keystroke or live poll.
	// A group that could not be searched is named, never counted as 0.
	const total = (kind: 'route' | 'stop' | 'vehicle' | 'page') =>
		list.unsearched.some((missing) => missing === kind)
			? null
			: (list.groups.find((group) => group.kind === kind)?.total ?? 0);
	const summary = $derived.by(() => {
		const say = headerSearchCopy[locale];
		if (!shown) return '';
		// What the requested address lookup answered, spoken whatever the transit result.
		const outcome =
			address?.state === 'none'
				? say.addressesNone(text)
				: address?.state === 'failed'
					? say.addressesFailed
					: '';
		const counts =
			queryState === 'ready' && list.total > 0
				? say.totals(total('route'), total('stop'), total('vehicle') ?? 0, total('page') ?? 0)
				: '';
		const notice = searchListNotice(say, list, text, queryState);
		const notes = [
			notice,
			queryState === 'ready' && list.vehiclesNotTracked ? say.notTracked : '',
			outcome,
		]
			.filter(Boolean)
			.join(' ');
		return [counts && (notes ? `${counts}.` : counts), notes].filter(Boolean).join(' ');
	});
	let announcement = $state('');
	let focused = $state(false);
	$effect(() => {
		void query; // every edit restarts the wait, a trailing space too, even when the totals stay the same
		const next = summary;
		const timer = setTimeout(() => (announcement = next), 500);
		return () => clearTimeout(timer);
	});

	function close(): void {
		query = '';
		open = false;
	}

	function followMapChoice(href: string): boolean {
		const target = new URL(href, url);
		if (target.pathname !== url.pathname || delocalizePath(target.pathname) !== '/map') {
			return false;
		}
		if (
			!readLiveMapChoice(target.searchParams) &&
			!target.searchParams.has('focus') &&
			!target.searchParams.has('near') &&
			!target.searchParams.has('route') &&
			!target.searchParams.has('recordLine')
		) {
			return false;
		}

		close();
		input?.focus({ preventScroll: true });
		void goto(target, { shallow: true, reset: false });
		return true;
	}

	async function keydown(event: KeyboardEvent): Promise<void> {
		if (event.isComposing) return;
		if (event.key === 'Escape') {
			if (sheet) {
				event.preventDefault(); // no native clearing: the text waits for the next opening
				sheet.dismiss();
			} else if (shown) {
				event.preventDefault();
				open = false;
			} else query = '';
			return;
		}
		if (event.key === 'Tab') open = false;
		if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && text) {
			event.preventDefault();
			open = true;
			await tick();
			results?.move(event.key === 'ArrowDown' ? 1 : -1);
			return;
		}
		if (event.key !== 'Enter' || queryState !== 'ready') return;
		event.preventDefault();
		if (shown && results?.choose()) return;
		const href = localized(searchPageHref(text));
		if (sheet) return sheet.follow(href);
		close();
		const resetFocus = resetFocusAfterNavigation();
		await goto(href);
		resetFocus();
	}
	$effect(() => {
		const field = input;
		if (!field || !shown || sheet) return;
		const onWheel = (event: WheelEvent) => {
			if (event.ctrlKey) return;
			if (results?.scrollByDelta(event.deltaY, event.deltaMode)) {
				event.preventDefault();
			}
		};
		field.addEventListener('wheel', onWheel, { passive: false });
		return () => field.removeEventListener('wheel', onWheel);
	});
</script>

<svelte:window
	onpointerdown={(event) => {
		if (form && event.target instanceof Node && !form.contains(event.target)) open = false;
	}}
/>

<form
	bind:this={form}
	class="nav-search"
	class:nav-search-sheet={sheet}
	role="search"
	onsubmit={(event) => event.preventDefault()}
	onfocusin={() => (focused = true)}
	onfocusout={(event) =>
		(focused = event.relatedTarget instanceof Node && !!form?.contains(event.relatedTarget))}
	data-slot="nav-search"
>
	<SearchIcon class="nav-search-icon" size={14} strokeWidth={1.8} aria-hidden="true" />
	<input
		type="search"
		role="combobox"
		name="network-search"
		bind:value={query}
		bind:this={input}
		placeholder={copy.searchPlaceholder.all}
		aria-label={copy.searchAria.all}
		aria-expanded={shown && listed}
		aria-controls={shown && listed ? listId : undefined}
		aria-autocomplete="list"
		aria-activedescendant={shown && active ? active : undefined}
		autocomplete="off"
		spellcheck="false"
		class="nav-search-input"
		onfocus={() => (open = true)}
		oninput={() => (open = true)}
		onkeydown={keydown}
	/>
	<!-- The header and the phone sheet both hold a search; only the one in use speaks. -->
	<p class="sr-only" role="status">{focused ? announcement : ''}</p>
	<div class="nav-search-panel" data-slot="nav-search-panel">
		{#if shown}
			<div class="nav-search-results">
				<SearchResultsList
					bind:this={results}
					bind:active
					id={listId}
					label={copy.searchAria.all}
					list={shownList}
					{address}
					query={text}
					{locale}
					{hrefs}
					{presentation}
					follow={sheet?.follow ?? followMapChoice}
					onchoose={close}
				/>
			</div>
		{/if}
	</div>
</form>

<style>
	.nav-search {
		position: relative;
		display: flex;
		align-items: center;
		min-width: 0;
	}
	/* Below a 1280 px header the page links take the room; the search button opens the sheet. */
	@container site-header (width < 1280px) {
		.nav-search:not(.nav-search-sheet) {
			display: none;
		}
	}
	.nav-search :global(.nav-search-icon) {
		position: absolute;
		left: 0.5rem;
		pointer-events: none;
		color: var(--muted-foreground);
	}
	.nav-search-input {
		width: clamp(11rem, 22cqi, 20rem);
		min-width: 0;
		height: var(--size-tap-min);
		padding: 0 0.75rem 0 1.9rem;
		font-size: var(--text-small);
		color: var(--foreground);
		background: color-mix(in srgb, var(--muted) 70%, transparent);
		border: 1px solid var(--border-subtle);
		border-radius: var(--radius-pill);
		transition:
			border-color var(--duration-fast) var(--ease-default),
			background var(--duration-fast) var(--ease-default),
			box-shadow var(--duration-fast) var(--ease-default);
	}
	.nav-search-input::placeholder {
		color: var(--muted-foreground);
	}
	.nav-search-input:focus-visible {
		border-color: var(--primary);
		background: var(--muted);
		outline: none;
		box-shadow: 0 0 0 2px var(--ring);
	}
	.nav-search-panel {
		position: absolute;
		z-index: var(--z-nav);
		top: calc(100% + 1.75rem);
		left: 0;
		display: flex;
		flex-direction: column;
		gap: 0.375rem;
		width: min(max(100%, 28rem), calc(100vw - 2rem));
		max-height: calc(100dvh - 1rem - env(safe-area-inset-top, 0px) - var(--pill-h) - 10px - 1rem);
		overscroll-behavior: contain;
		opacity: 0;
		visibility: hidden;
		transition:
			opacity var(--duration-normal) var(--ease-default),
			visibility 0s linear var(--duration-normal);
	}
	.nav-search:focus-within .nav-search-panel,
	.nav-search:has(.nav-search-results) .nav-search-panel {
		opacity: 1;
		visibility: visible;
		transition:
			opacity var(--duration-fast) var(--ease-default),
			visibility 0s linear 0s;
	}
	.nav-search-results {
		display: flex;
		min-height: 0;
		flex-direction: column;
	}
	/* The phone sheet: the field spans it and the list fills the rest, scrolling under the field. */
	.nav-search-sheet {
		flex: 1;
		flex-direction: column;
		align-items: stretch;
		/* Shrinks to the sheet, so the list scrolls and the pinned row stays on screen. */
		min-height: 0;
	}
	.nav-search-sheet :global(.nav-search-icon) {
		top: calc((var(--size-tap-min) - 14px) / 2);
		left: 0.875rem;
	}
	.nav-search-sheet .nav-search-input {
		flex: none;
		width: 100%;
		padding-left: 2.25rem;
		/* At least 16 px, so phones do not zoom into the field. */
		font-size: max(1rem, var(--text-body));
	}
	.nav-search-sheet .nav-search-panel {
		position: static;
		width: auto;
		max-height: none;
		min-height: 0;
		margin-top: 0.75rem;
		opacity: 1;
		visibility: visible;
		transition: none;
	}
	.nav-search-sheet :global(.search-list) {
		max-height: none;
		padding: 0;
		background: none;
		border: 0;
		box-shadow: none;
		-webkit-backdrop-filter: none;
		backdrop-filter: none;
	}
	.nav-search-sheet :global(.search-list-option) {
		min-height: var(--size-tap-min);
		align-items: center;
	}
	@media (prefers-reduced-motion: reduce) {
		.nav-search-input,
		.nav-search-panel {
			transition: none;
		}
	}
</style>
