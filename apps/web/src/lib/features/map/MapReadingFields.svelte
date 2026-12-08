<script lang="ts">
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import type { FilterStore } from '#lib/filters/index.ts';
	import { Combobox } from '@yesid/ui/combobox';
	import type { Locale } from '#lib/i18n/index.ts';

	// The vehicle type is the rail's Mode card, in Live and Record alike.
	let {
		store,
		locale,
		direction,
		directions,
		hasOneLine,
		onDirection,
	}: {
		store: FilterStore;
		locale: Locale;
		direction?: 0 | 1;
		directions: readonly { value: 0 | 1; label: string }[];
		hasOneLine: boolean;
		onDirection: (direction: 0 | 1 | undefined) => void;
	} = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const directionHintId = $props.id();
	const directionListId = `${directionHintId}-list`;
	const directionValue = $derived(store.state.mapReadings?.direction ?? direction);
	const directionChoices = $derived([
		{ value: 'both', label: tr('Both directions', 'Les deux sens') },
		...directions.map(({ value, label }) => ({ value: String(value), label })),
	]);
</script>

<div class="grid min-w-0 grid-cols-1 gap-2">
	<div class="grid min-w-0 grid-cols-1 gap-1 text-sm" data-map-direction-filter>
		<span class="font-medium text-foreground">{tr('Direction', 'Sens')}</span>
		{#if hasOneLine}
			<Combobox
				searchable={false}
				clearable={false}
				disabled={!directions.length}
				label={tr('Direction', 'Sens')}
				placeholder={tr('Direction unavailable', 'Sens indisponible')}
				options={directionChoices}
				value={directions.length
					? directionValue === undefined
						? 'both'
						: String(directionValue)
					: null}
				onValueChange={(value) => onDirection(value === '0' ? 0 : value === '1' ? 1 : undefined)}
			/>
		{:else}
			<button
				type="button"
				role="combobox"
				aria-expanded="false"
				aria-controls={directionListId}
				aria-label={tr('Direction', 'Sens')}
				aria-describedby={directionHintId}
				disabled
				class="direction-disabled"
			>
				<span class="direction-disabled-label">{tr('Both directions', 'Les deux sens')}</span>
				<ChevronDown
					size={16}
					strokeWidth={2}
					class="direction-disabled-chevron"
					aria-hidden="true"
				/>
			</button>
			<div id={directionListId} role="listbox" aria-label={tr('Direction', 'Sens')} hidden></div>
			<p id={directionHintId} class="text-sm text-muted-foreground">
				{tr('Pick one line first.', 'Choisissez d’abord une ligne.')}
			</p>
		{/if}
	</div>
</div>

<style>
	/* Match select chrome while wrapping the disabled default cleanly at 320 px and 200% text. */
	.direction-disabled {
		position: relative;
		display: flex;
		align-items: center;
		width: 100%;
		min-width: 0;
		min-height: var(--size-tap-min);
		padding: 0.5rem min(2rem, 32px) 0.5rem min(0.625rem, 10px);
		border: 1px solid var(--border);
		border-radius: var(--radius-md);
		background: var(--card);
		color: var(--muted-foreground);
		font-family: var(--font-sans);
		font-size: var(--text-small);
		line-height: 1.4;
		text-align: start;
		cursor: default;
	}
	.direction-disabled-label {
		min-width: 0;
		overflow-wrap: break-word;
	}
	.direction-disabled :global(.direction-disabled-chevron) {
		position: absolute;
		right: min(0.75rem, 12px);
		top: 50%;
		translate: 0 -50%;
		pointer-events: none;
		color: var(--muted-foreground);
	}
</style>
