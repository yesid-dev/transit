<script lang="ts">
	import { tick } from 'svelte';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import { RoutePlate } from '@yesid/ui/brand';
	import { intl, type Locale } from '#lib/i18n/index.ts';
	import { foldSearchText } from '#lib/search/normalize.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';

	interface Props {
		routes: readonly RouteIndexEntry[];
		locale: Locale;
		label: string;
		placeholder: string;
		value?: string | null;
		additive?: boolean;
		onchange: (id: string | null) => void;
	}

	let {
		routes,
		locale,
		label,
		placeholder,
		value = null,
		additive = false,
		onchange,
	}: Props = $props();

	const display = transitDisplay();
	const listboxId = $props.id();
	const fr = $derived(locale === 'fr');
	const emptyLabel = $derived(fr ? 'Aucune ligne correspondante' : 'No matching lines');

	let rootEl = $state<HTMLDivElement | null>(null);
	let inputEl = $state<HTMLInputElement | null>(null);
	let listEl = $state<HTMLUListElement | null>(null);
	let open = $state(false);
	let query = $state<string | null>(null);
	let activeIndex = $state(-1);

	// The list keeps ascending numeric order while filtering, so typing "24" lists 24 before 124.
	const collator = $derived(intl.collator(locale, { numeric: true, sensitivity: 'base' }));
	const options = $derived(
		routes
			.map((route) => {
				const code = route.short || display.line(route.id);
				const sublabel = route.long ? display.readName(route.long, locale) : undefined;
				return {
					value: route.id,
					label: code,
					sublabel: sublabel === code ? undefined : sublabel,
					search: foldSearchText([route.id, code, sublabel].filter(Boolean).join(' ')),
				};
			})
			.sort((a, b) => collator.compare(a.label, b.label)),
	);

	const foldedQuery = $derived(foldSearchText(query ?? ''));
	const filtered = $derived.by(() => {
		if (!foldedQuery) return options;
		const tokens = foldedQuery.split(/\s+/).filter(Boolean);
		return options.filter((option) => tokens.every((token) => option.search.includes(token)));
	});

	const selectedLabel = $derived(
		value ? (options.find((option) => option.value === value)?.label ?? '') : '',
	);
	const inputValue = $derived(query ?? (additive ? '' : selectedLabel));
	const activeOptionId = $derived(
		open && activeIndex >= 0 && activeIndex < filtered.length
			? `${listboxId}-opt-${activeIndex}`
			: undefined,
	);

	$effect(() => {
		if (!open) {
			activeIndex = -1;
			return;
		}
		if (filtered.length === 0) {
			activeIndex = -1;
		} else if (activeIndex >= filtered.length) {
			activeIndex = 0;
		}
	});

	$effect(() => {
		if (!open) return;
		function onDocumentPointerDown(event: PointerEvent): void {
			if (event.target instanceof Node && !rootEl?.contains(event.target)) {
				closeList();
			}
		}
		document.addEventListener('pointerdown', onDocumentPointerDown, true);
		return () => document.removeEventListener('pointerdown', onDocumentPointerDown, true);
	});

	function scrollActiveIntoView(index: number): void {
		const target = listEl?.querySelector<HTMLElement>(
			`#${CSS.escape(`${listboxId}-opt-${index}`)}`,
		);
		target?.scrollIntoView?.({ block: 'nearest' });
	}

	function openList(initialIndex?: number): void {
		if (!open) {
			open = true;
			if (initialIndex !== undefined) {
				activeIndex = initialIndex;
			} else if (!additive && value) {
				const selectedIdx = filtered.findIndex((option) => option.value === value);
				activeIndex = selectedIdx >= 0 ? selectedIdx : filtered.length > 0 ? 0 : -1;
			} else {
				activeIndex = filtered.length > 0 ? 0 : -1;
			}
			const targetIndex = activeIndex;
			if (targetIndex >= 0) void tick().then(() => scrollActiveIntoView(targetIndex));
		}
	}

	function closeList(): void {
		open = false;
		query = null;
		activeIndex = -1;
	}

	function commit(id: string): void {
		onchange(id);
		closeList();
		if (additive && inputEl) inputEl.value = '';
	}

	function handleInput(event: Event): void {
		query = (event.currentTarget as HTMLInputElement).value;
		open = true;
		activeIndex = filtered.length > 0 ? 0 : -1;
	}

	function handleKeydown(event: KeyboardEvent): void {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'ArrowDown') {
			event.preventDefault();
			if (!open) {
				openList();
				return;
			}
			if (filtered.length === 0) return;
			activeIndex = (activeIndex + 1) % filtered.length;
			scrollActiveIntoView(activeIndex);
			return;
		}
		if (event.key === 'ArrowUp') {
			event.preventDefault();
			if (!open) {
				openList(filtered.length - 1);
				return;
			}
			if (filtered.length === 0) return;
			activeIndex = activeIndex <= 0 ? filtered.length - 1 : activeIndex - 1;
			scrollActiveIntoView(activeIndex);
			return;
		}
		if (event.key === 'Home' && open && filtered.length > 0) {
			event.preventDefault();
			activeIndex = 0;
			scrollActiveIntoView(0);
			return;
		}
		if (event.key === 'End' && open && filtered.length > 0) {
			event.preventDefault();
			activeIndex = filtered.length - 1;
			scrollActiveIntoView(activeIndex);
			return;
		}
		if (event.key === 'Enter' && open) {
			const picked = filtered[activeIndex] ?? (filtered.length === 1 ? filtered[0] : undefined);
			if (picked) {
				event.preventDefault();
				commit(picked.value);
			}
			return;
		}
		if (event.key === 'Escape' && open) {
			event.preventDefault();
			event.stopPropagation();
			closeList();
		}
	}

	function handleFocusOut(event: FocusEvent): void {
		const next = event.relatedTarget;
		if (next instanceof Node && rootEl?.contains(next)) return;
		closeList();
	}

	function toggleTrigger(): void {
		if (open) {
			closeList();
			return;
		}
		openList();
		inputEl?.focus({ preventScroll: true });
	}
</script>

<!-- In-flow combobox: rendered inside the filter container (never portaled to document.body)
     so tapping an option inside a mobile modal sheet never triggers outside-dismissal. -->
<div
	bind:this={rootEl}
	class="line-picker"
	data-slot="combobox"
	data-open={open ? 'true' : 'false'}
	onfocusout={handleFocusOut}
>
	<div class="line-picker-field">
		<input
			bind:this={inputEl}
			type="text"
			role="combobox"
			data-slot="combobox-input"
			class="combobox-input line-picker-input"
			aria-label={label}
			aria-autocomplete="list"
			aria-expanded={open}
			aria-controls={open ? listboxId : undefined}
			aria-activedescendant={activeOptionId}
			autocomplete="off"
			autocorrect="off"
			autocapitalize="none"
			spellcheck={false}
			enterkeyhint="search"
			{placeholder}
			value={inputValue}
			onclick={() => openList()}
			oninput={handleInput}
			onkeydown={handleKeydown}
		/>
		<button
			type="button"
			tabindex="-1"
			data-slot="combobox-trigger"
			class="combobox-trigger line-picker-trigger"
			aria-label={label}
			aria-expanded={open}
			aria-controls={open ? listboxId : undefined}
			onpointerdown={(event) => event.preventDefault()}
			onclick={toggleTrigger}
		>
			<ChevronDown
				size={16}
				class={open ? 'line-picker-chevron open' : 'line-picker-chevron'}
				aria-hidden="true"
			/>
		</button>
	</div>

	{#if open}
		<ul
			bind:this={listEl}
			id={listboxId}
			role="listbox"
			aria-label={label}
			data-slot="combobox-content"
			class="line-picker-list"
		>
			{#each filtered as option, index (option.value)}
				{@const isSelected = option.value === value}
				{@const isActive = index === activeIndex}
				<!-- svelte-ignore a11y_click_events_have_key_events -->
				<li
					id={`${listboxId}-opt-${index}`}
					role="option"
					aria-selected={isSelected}
					data-slot="combobox-item"
					data-highlighted={isActive ? '' : undefined}
					data-selected={isSelected ? '' : undefined}
					class="line-picker-option"
					onpointermove={() => {
						if (activeIndex !== index) activeIndex = index;
					}}
					onpointerdown={(event) => event.preventDefault()}
					onclick={() => commit(option.value)}
				>
					<RoutePlate code={option.label} />
					{#if option.sublabel}
						<span class="line-picker-sub">{option.sublabel}</span>
					{/if}
				</li>
			{:else}
				<li class="line-picker-empty" role="presentation">{emptyLabel}</li>
			{/each}
		</ul>
	{/if}
	<p class="sr-only" role="status" aria-live="polite" aria-atomic="true">
		{open && filtered.length === 0 ? emptyLabel : ''}
	</p>
</div>

<style>
	.line-picker {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 0.375rem;
		min-inline-size: 0;
	}

	.line-picker-field {
		position: relative;
		display: flex;
		align-items: center;
		min-inline-size: 0;
	}

	.line-picker-input {
		flex: 1 1 auto;
		min-inline-size: 0;
		inline-size: 100%;
		min-block-size: var(--size-tap-min);
		padding: 0.5rem var(--size-tap-min) 0.5rem min(0.75rem, 12px);
		font-family: var(--font-mono);
		font-size: var(--text-small);
		line-height: 1.4;
		color: var(--foreground);
		background: var(--card);
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		transition: border-color var(--duration-fast) var(--ease-default);
	}

	.line-picker[data-open='true'] .line-picker-input {
		border-color: var(--primary);
	}

	.line-picker-input::placeholder {
		color: var(--muted-foreground);
		opacity: 1;
	}

	.line-picker-input:focus-visible {
		outline: 2px solid var(--primary);
		outline-offset: 2px;
	}

	.line-picker-trigger {
		position: absolute;
		inset-block-start: 50%;
		inset-inline-end: 0;
		translate: 0 -50%;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		inline-size: var(--size-tap-min);
		block-size: var(--size-tap-min);
		border: 0;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--muted-foreground);
		cursor: pointer;
	}

	.line-picker-trigger:hover {
		color: var(--foreground);
	}

	.line-picker-trigger:focus-visible {
		outline: 2px solid var(--primary);
		outline-offset: 1px;
	}

	.line-picker-trigger :global(.line-picker-chevron) {
		transition: transform var(--duration-fast) var(--ease-default);
	}

	.line-picker-trigger :global(.line-picker-chevron.open) {
		transform: rotate(180deg);
	}

	.line-picker-list {
		--scrollbar-thumb: var(--muted-foreground);
		--scrollbar-track: transparent;
		margin: 0;
		padding: 0.25rem;
		list-style: none;
		max-block-size: min(14rem, 38dvh);
		overflow-y: auto;
		overscroll-behavior: contain;
		scrollbar-gutter: stable;
		scrollbar-width: thin;
		scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
		background: var(--card);
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		display: grid;
		gap: 0.125rem;
	}

	.line-picker-option {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0.25rem 0.5rem;
		min-block-size: var(--size-tap-min);
		padding: 0.375rem 0.5rem;
		border-radius: var(--radius-sm);
		font-size: var(--text-small);
		color: var(--foreground);
		cursor: pointer;
		user-select: none;
		touch-action: manipulation;
	}

	.line-picker-option[data-highlighted],
	.line-picker-option[data-selected] {
		background: color-mix(in oklab, var(--primary) 14%, transparent);
	}

	.line-picker-sub {
		flex: 1 1 6rem;
		min-inline-size: 0;
		font-size: var(--text-caption);
		line-height: 1.3;
		color: var(--muted-foreground);
		overflow-wrap: break-word;
	}

	.line-picker-empty {
		padding: 0.625rem 0.5rem;
		font-size: var(--text-caption);
		color: var(--muted-foreground);
	}

	@supports not (scrollbar-color: auto) {
		.line-picker-list {
			scrollbar-width: auto;
		}
		.line-picker-list::-webkit-scrollbar {
			inline-size: 6px;
		}
		.line-picker-list::-webkit-scrollbar-thumb {
			background: var(--scrollbar-thumb);
			border-radius: var(--radius-pill);
		}
		.line-picker-list::-webkit-scrollbar-track {
			background: var(--scrollbar-track);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.line-picker-input,
		.line-picker-trigger :global(.line-picker-chevron) {
			transition: none;
		}
	}
</style>
