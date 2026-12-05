<script lang="ts">
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { tick } from 'svelte';
	import type { Locale } from '#lib/i18n/index.ts';
	import { cityCount, filterCityGroups, type CityGroup } from '#lib/site/cityChoices.ts';
	import { cityPickerCopy } from './cityPicker.copy.ts';

	/*
	 * A searchable city list for catalogs too long for a native select. The trigger is a plain
	 * button that opens a popover (top layer, light dismiss, Escape) without JavaScript; each city
	 * is a link, so a choice works before hydration too. Script adds the search, arrow keys
	 * between the field and the links, and focus back on the trigger when the panel closes.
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
	let field = $state<HTMLInputElement>();
	let open = $state(false);
	let query = $state('');
	let announced = $state('');
	let focusWasInside = false;

	const shown = $derived(filterCityGroups(groups, query));
	const count = $derived(cityCount(shown));
	const typed = $derived(query.trim());

	// One polite status, settled after typing pauses, so each keystroke is not read aloud.
	$effect(() => {
		const text = open && typed ? (count ? copy.cities(count) : copy.none(typed)) : '';
		const timer = setTimeout(() => (announced = text), 500);
		return () => clearTimeout(timer);
	});

	const choices = () => [
		...(panel?.querySelectorAll<HTMLAnchorElement>('a[data-city-choice]') ?? []),
	];

	function beforeToggle(event: ToggleEvent): void {
		if (event.newState === 'closed') {
			focusWasInside = Boolean(panel?.contains(document.activeElement));
		}
	}

	function toggled(event: ToggleEvent): void {
		open = event.newState === 'open';
		if (open) {
			query = '';
			announced = '';
			field?.focus({ preventScroll: true });
			void tick().then(() => {
				if (!open) return;
				const current = choices().find((link) => link.getAttribute('aria-current') === 'true');
				current?.scrollIntoView({ block: 'nearest', behavior: 'instant' });
			});
		} else {
			query = '';
			announced = '';
			if (focusWasInside && (!document.activeElement || document.activeElement === document.body)) {
				trigger?.focus({ preventScroll: true });
			}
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
		const links = choices();
		const onField = event.target === field;
		const at = onField ? -1 : links.indexOf(event.target as HTMLAnchorElement);
		let next: HTMLElement | undefined;
		if (event.key === 'ArrowDown') next = links[Math.min(at + 1, links.length - 1)];
		else if (!onField && event.key === 'ArrowUp') next = at <= 0 ? field : links[at - 1];
		else if (!onField && event.key === 'Home') next = links[0];
		else if (!onField && event.key === 'End') next = links.at(-1);
		else if (onField && event.key === 'Enter' && typed && links.length) {
			// Enter in the field is an explicit choice: open the first match.
			event.preventDefault();
			links[0].click();
			return;
		}
		if (next) {
			event.preventDefault();
			next.focus();
		}
	}

	// Keys come from the field and the links inside; the panel only routes them.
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
		<div class="city-search">
			<label class="city-search-label" for={inputId}>{copy.find}</label>
			<input
				bind:this={field}
				bind:value={query}
				id={inputId}
				class="city-search-input"
				type="search"
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
				enterkeyhint="go"
				placeholder={copy.hint}
				aria-describedby={hintId}
			/>
			<span id={hintId} class="sr-only">{copy.hint}</span>
		</div>
		<div class="city-list" data-slot="city-picker-list">
			{#each shown as group (group.key)}
				<div class="city-group" role="group" aria-labelledby={`${uid}-${group.key}`}>
					<p class="city-group-name" id={`${uid}-${group.key}`}>
						<span>{group.name}</span>
						<span class="city-group-count" aria-hidden="true">{group.choices.length}</span>
					</p>
					<ul>
						{#each group.choices as choice (choice.id)}
							<li>
								<a
									href={choice.href}
									class="city-choice"
									data-city-choice={choice.id}
									aria-current={choice.id === currentId ? 'true' : undefined}
									onclick={chooseLink}
								>
									<span class="city-choice-city">{choice.city}</span>
									<span class="city-choice-operator">{choice.operator}</span>
									{#if choice.id === currentId}<span class="sr-only">, {copy.current}</span>{/if}
								</a>
							</li>
						{/each}
					</ul>
				</div>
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

	/* Without anchor positioning the popover keeps the browser's centred placement. */
	.city-panel {
		inline-size: min(22rem, calc(100vw - 2rem));
		max-block-size: min(32rem, calc(100dvh - 2rem));
		padding: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius-lg);
		background: var(--popover);
		color: var(--popover-foreground);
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

	.city-search {
		display: grid;
		gap: 0.25rem;
		padding: 0.75rem 0.75rem 0.5rem;
	}
	.city-search-label {
		color: var(--muted-foreground);
		font-size: var(--text-caption);
		font-weight: 600;
	}
	.city-search-input {
		min-block-size: var(--size-tap-min);
		padding-inline: 0.75rem;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--background);
		color: var(--foreground);
		/* At least 16 px, so phones do not zoom into the field. */
		font-size: max(1rem, var(--text-body));
	}
	.city-search-input:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: 2px;
	}

	/* The list scrolls natively and keeps its scroll from reaching the page. */
	.city-list {
		min-block-size: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 0.25rem 0.5rem 0.5rem;
	}
	.city-group ul {
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.city-group-name {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 0.5rem;
		margin: 0;
		padding: 0.5rem 0.5rem 0.25rem;
		color: var(--muted-foreground);
		font-size: var(--text-caption);
		font-weight: 600;
		letter-spacing: 0.02em;
		text-transform: uppercase;
	}
	.city-group-count {
		min-inline-size: 1.5rem;
		padding-inline: 0.375rem;
		border-radius: var(--radius-pill);
		background: var(--muted);
		font-family: var(--font-mono);
		text-align: center;
	}
	.city-choice {
		display: grid;
		align-content: center;
		min-block-size: var(--size-tap-min);
		padding: 0.25rem 0.5rem;
		border-radius: var(--radius-sm);
		color: var(--foreground);
		text-decoration: none;
	}
	.city-choice:hover {
		background: var(--muted);
	}
	.city-choice:focus-visible {
		outline: 2px solid var(--ring);
		outline-offset: -2px;
	}
	.city-choice[aria-current='true'] {
		box-shadow: inset 3px 0 0 var(--primary);
		font-weight: 600;
	}
	.city-choice-city {
		overflow-wrap: anywhere;
	}
	.city-choice-operator {
		color: var(--muted-foreground);
		font-size: var(--text-caption);
		font-weight: 400;
		overflow-wrap: anywhere;
	}
	.city-empty {
		margin: 0;
		padding: 0.75rem 0.5rem;
		color: var(--muted-foreground);
	}

	@media (forced-colors: active) {
		.city-trigger:focus-visible,
		.city-search-input:focus-visible,
		.city-choice:focus-visible {
			outline-color: CanvasText;
		}
		.city-choice[aria-current='true'] {
			border-inline-start: 3px solid CanvasText;
		}
	}
</style>
