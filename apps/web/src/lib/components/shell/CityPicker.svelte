<script lang="ts">
	import Check from '@lucide/svelte/icons/check';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { Badge } from '@yesid/ui/badge';
	import { SearchInput } from '@yesid/ui/brand';
	import { onMount, tick } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { cityCount, filterCityGroups, type CityGroup } from '#lib/site/cityChoices.ts';
	import { cityPickerCopy } from './cityPicker.copy.ts';
	import RailCard from './RailCard.svelte';
	import { railCardStyle } from './railCard.ts';

	/*
	 * A searchable city list for catalogs too long for a native select. The trigger is a plain
	 * button that opens a popover (top layer, light dismiss, Escape) without JavaScript; each city
	 * is a link, so a choice works before hydration too. Each province is a rail card: the one
	 * holding the current city starts open and the others closed, and a search opens every
	 * province it matches. Script adds the search, arrow keys between the field, the provinces and
	 * the links, and focus back on the trigger when the panel closes.
	 */
	let {
		label,
		name,
		code,
		currentId,
		groups,
		locale,
	}: {
		/** The accessible name, the same words as the native picker's. */
		label: string;
		/** Visible names: "City · Operator" when there is room, the operator alone when not. */
		name: string;
		code: string;
		currentId: string;
		groups: readonly CityGroup[];
		locale: Locale;
	} = $props();

	const copy = $derived(cityPickerCopy[locale]);
	const uid = $props.id();
	const panelId = `${uid}-panel`;
	const inputId = `${uid}-search`;
	const hintId = `${uid}-hint`;

	let trigger = $state<HTMLButtonElement>();
	let panel = $state<HTMLDivElement>();
	let list = $state<HTMLDivElement>();
	let field = $state<HTMLInputElement | null>(null);
	let open = $state(false);
	let query = $state('');
	let announced = $state('');
	let focusWasInside = false;

	const shown = $derived(filterCityGroups(groups, query));
	const count = $derived(cityCount(shown));
	const typed = $derived(query.trim());

	// The server render shows every province, so each city link works without script.
	let ready = $state(false);
	onMount(() => {
		ready = true;
	});
	const currentKey = $derived(
		groups.find((group) => group.choices.some((choice) => choice.id === currentId))?.key,
	);
	// The reader's own choices: `chosen` outside a search, `searched` for the query in the field.
	let chosen = $state<Record<string, boolean>>({});
	let searched = $state<Record<string, boolean>>({});
	function provinceOpen(key: string): boolean {
		if (!ready) return true;
		return typed ? (searched[key] ?? true) : (chosen[key] ?? key === currentKey);
	}
	function setProvinceOpen(key: string, next: boolean): void {
		if (typed) searched = { ...searched, [key]: next };
		else chosen = { ...chosen, [key]: next };
	}
	// Each query starts with its matches open and the first one in view.
	function newQuery(): void {
		searched = {};
		list?.scrollTo({ top: 0, behavior: 'instant' });
	}

	// One polite status, settled after typing pauses, so each keystroke is not read aloud.
	$effect(() => {
		const text = open && typed ? (count ? copy.cities(count) : copy.none(typed)) : '';
		const timer = setTimeout(() => (announced = text), 500);
		return () => clearTimeout(timer);
	});

	// Province toggles and the city links of open provinces, in reading order.
	const stops = () =>
		[
			...(list?.querySelectorAll<HTMLElement>('button[aria-expanded], a[data-city-choice]') ?? []),
		].filter((node) => !node.closest('[hidden]'));
	const choices = () =>
		stops().filter((node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement);

	function beforeToggle(event: ToggleEvent): void {
		if (event.newState === 'closed') {
			focusWasInside = Boolean(panel?.contains(document.activeElement));
		}
	}

	function toggled(event: ToggleEvent): void {
		open = event.newState === 'open';
		query = '';
		announced = '';
		chosen = {};
		searched = {};
		if (open) {
			field?.focus({ preventScroll: true });
			void tick().then(() => {
				// Only where the list scrolls by itself: on a short screen the search stays in view.
				if (!open || !list || list.scrollHeight <= list.clientHeight) return;
				const current = choices().find((link) => link.getAttribute('aria-current') === 'page');
				current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
			});
		} else if (
			focusWasInside &&
			(!document.activeElement || document.activeElement === document.body)
		) {
			trigger?.focus({ preventScroll: true });
		}
	}

	function chooseLink(event: MouseEvent): void {
		if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
			return;
		}
		if (typeof panel?.hidePopover === 'function') panel.hidePopover();
	}

	function close(): void {
		focusWasInside = true;
		if (typeof panel?.hidePopover === 'function') panel.hidePopover();
		trigger?.focus({ preventScroll: true });
	}

	function keydown(event: KeyboardEvent): void {
		if (event.altKey || event.ctrlKey || event.metaKey) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			close();
			return;
		}
		const onField = event.target === field;
		const all = stops();
		const at = onField ? -1 : all.indexOf(event.target as HTMLElement);
		if (!onField && at < 0) return;
		let next: HTMLElement | null | undefined;
		if (event.key === 'ArrowDown') next = all[Math.min(at + 1, all.length - 1)];
		else if (!onField && event.key === 'ArrowUp') next = at === 0 ? field : all[at - 1];
		else if (!onField && event.key === 'Home') next = all[0];
		else if (!onField && event.key === 'End') next = all.at(-1);
		else if (onField && event.key === 'Enter' && typed) {
			// Enter in the field is an explicit choice: open the first match.
			const first = choices()[0];
			if (!first) return;
			event.preventDefault();
			first.click();
			return;
		}
		if (next) {
			event.preventDefault();
			next.focus();
		}
	}

	// Keys come from the field, the toggles and the links inside; the panel only routes them.
	$effect(() => {
		if (!panel) return;
		const node = panel;
		node.addEventListener('keydown', keydown);
		return () => node.removeEventListener('keydown', keydown);
	});
</script>

<span class="city-picker" data-slot="city-picker">
	<button
		bind:this={trigger}
		type="button"
		class="city-trigger"
		data-slot="network-picker"
		popovertarget={panelId}
		aria-label={label}
		aria-expanded={open}
		title={name}
	>
		<span class="network-name" aria-hidden="true">{name}</span>
		<span class="network-code" aria-hidden="true">{code}</span>
		<ChevronDown class="picker-chevron" size="1em" aria-hidden="true" />
	</button>
	<div
		bind:this={panel}
		id={panelId}
		popover="auto"
		class="city-panel"
		data-slot="city-picker-panel"
		role="group"
		aria-label={copy.find}
		onbeforetoggle={beforeToggle}
		ontoggle={toggled}
	>
		<div class="city-head">
			<div class="flex flex-wrap items-baseline justify-between gap-x-3">
				<label class="font-semibold" for={inputId}>{copy.find}</label>
				<span class="text-caption text-muted-foreground tabular-nums" data-slot="city-picker-count"
					>{copy.cities(count)}</span
				>
			</div>
			<SearchInput
				bind:ref={field}
				bind:value={query}
				id={inputId}
				name="city-search"
				type="search"
				textSize="body"
				label={copy.find}
				placeholder={copy.hint}
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
				enterkeyhint="go"
				aria-describedby={hintId}
				oninput={newQuery}
			/>
			<span id={hintId} class="sr-only">{copy.hint}</span>
		</div>
		<div bind:this={list} class="city-list" data-slot="city-picker-list">
			{#each shown as group (group.key)}
				<RailCard
					label={group.name}
					style={railCardStyle}
					data-city-province={group.key}
					bind:open={() => provinceOpen(group.key), (next) => setProvinceOpen(group.key, next)}
				>
					{#snippet meta()}
						<Badge variant="outline" class="tabular-nums" aria-hidden="true"
							>{group.choices.length}</Badge
						><span class="sr-only">{copy.cities(group.choices.length)}</span>
					{/snippet}
					<ul class="city-choices">
						{#each group.choices as choice (choice.id)}
							<li>
								<a
									href={choice.href}
									class="city-choice"
									data-city-choice={choice.id}
									aria-current={choice.id === currentId ? 'page' : undefined}
									onclick={chooseLink}
								>
									<span class="city-choice-names">
										<span class="font-semibold">{choice.city}</span>
										<span class="text-caption text-muted-foreground">{choice.operator}</span>
									</span>
									{#if choice.id === currentId}
										<Check class="city-choice-check" size="1em" aria-hidden="true" />
									{/if}
								</a>
							</li>
						{/each}
					</ul>
				</RailCard>
			{:else}
				<p class="city-empty">{copy.none(typed)}</p>
			{/each}
		</div>
		<p class="sr-only" role="status">{announced}</p>
	</div>
</span>

<style>
	.city-picker {
		display: contents;
	}

	/* The same box as the kit's network picker, from the same header properties, so the header
	   keeps its size whichever picker it shows, before and after hydration. */
	.city-trigger {
		--picker-edge: var(--network-picker-border-width, 1px);
		position: relative;
		display: inline-flex;
		align-items: center;
		gap: 0.35em;
		max-inline-size: 100%;
		min-inline-size: var(--size-tap-min);
		min-block-size: var(--size-tap-min);
		padding-block: 0;
		padding-inline: var(--network-picker-padding-inline, 0.65em);
		border: var(--picker-edge) solid var(--network-picker-border-color, var(--border));
		border-radius: var(--radius-pill);
		background: var(--network-picker-background, var(--muted));
		box-shadow: var(--network-picker-shadow, none);
		color: var(--foreground);
		font: inherit;
		font-size: var(--text-control);
		cursor: pointer;
	}
	.city-trigger:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}
	.network-name {
		display: var(--network-picker-name-display, inline);
	}
	.network-code {
		display: var(--network-picker-code-display, none);
	}
	.network-name,
	.network-code {
		min-inline-size: 0;
		overflow: hidden;
		overflow-wrap: anywhere;
		text-overflow: ellipsis;
	}
	.city-trigger :global(.picker-chevron) {
		flex-shrink: 0;
		color: var(--muted-foreground);
	}
	@media (width < 37.5em) {
		.network-name {
			display: var(--network-picker-name-display, none);
		}
		.network-code {
			display: var(--network-picker-code-display, inline);
		}
	}

	/* The header's popover surface, as the kit menu and the search results draw it. The panel
	   never scrolls: its head stays put and the list below is the one scroll region. Without
	   anchor positioning the popover keeps the browser's centred placement. */
	.city-panel {
		inline-size: min(22rem, calc(100vw - 2rem));
		max-block-size: min(32rem, calc(100dvh - 2rem));
		padding: 0;
		overflow: hidden;
		border: 1px solid var(--border-brand);
		border-radius: var(--radius-lg);
		background: var(--background);
		color: var(--foreground);
		box-shadow: var(--shadow-nav);
		font-size: var(--text-small);
		white-space: normal;
	}
	.city-panel:popover-open {
		display: flex;
		flex-direction: column;
	}
	@supports (position-area: block-end) {
		.city-panel {
			inset: auto;
			margin-block: 0.5rem;
			margin-inline: 0;
			/* Under the trigger and centred on it, shifted to stay on screen; above it when the
			   room below runs out. */
			position-area: block-end;
			position-try-fallbacks: flip-block;
			max-block-size: min(32rem, calc(100% - 1rem), calc(100dvh - var(--pill-h) - 2rem));
		}
	}

	.city-head {
		flex: none;
		display: grid;
		gap: 0.5rem;
		padding: 0.75rem 0.75rem 0.5rem;
	}

	/* Positioned, so the visually hidden words inside scroll with the list. Left static, they
	   escape it and give the panel a second scrollbar. */
	.city-list {
		position: relative;
		display: grid;
		align-content: start;
		gap: 0.5rem;
		min-block-size: 0;
		padding: 0.25rem 0.75rem 0.75rem;
		overflow-y: auto;
		overscroll-behavior: contain;
		scrollbar-width: thin;
	}
	.city-choices {
		inline-size: 100%;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.city-choice {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-block-size: var(--size-tap-min);
		padding: 0.25rem 0.5rem;
		border-radius: var(--radius-sm);
		color: var(--foreground);
		text-decoration: none;
		/* A revealed city keeps a neighbour in view on each side. */
		scroll-margin-block: 3rem;
	}
	/* The kit combobox's option row: one tint for the pointed and the current choice, and a
	   check so the current one is not told by colour alone. */
	.city-choice:hover,
	.city-choice[aria-current='page'] {
		background: color-mix(in oklab, var(--primary) 14%, transparent);
	}
	.city-choice:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}
	.city-choice-names {
		display: grid;
		flex: 1 1 auto;
		min-inline-size: 0;
		overflow-wrap: anywhere;
	}
	.city-choice :global(.city-choice-check) {
		flex: none;
		color: var(--primary);
	}
	.city-empty {
		margin: 0;
		padding: 0.5rem 0;
	}

	/* On a short screen, or with large text, the head would leave the list too little room. The
	   whole panel scrolls there instead, so it is still the one scroll region. */
	@media (height < 30rem) {
		.city-panel {
			overflow-y: auto;
			overscroll-behavior: contain;
			scrollbar-width: thin;
		}
		.city-list {
			flex: none;
			overflow: visible;
		}
	}

	@media (forced-colors: active) {
		.city-trigger:focus-visible,
		.city-choice:focus-visible {
			outline-color: CanvasText;
		}
	}
</style>
