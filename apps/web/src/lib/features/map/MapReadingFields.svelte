<script lang="ts">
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
	const directionValue = $derived(store.state.mapReadings?.direction ?? direction);
	const bothOption = $derived({ value: 'both', label: tr('Both directions', 'Les deux sens') });
	const directionChoices = $derived(
		hasOneLine
			? [bothOption, ...directions.map(({ value, label }) => ({ value: String(value), label }))]
			: [bothOption],
	);
	const selectedDirection = $derived(
		!hasOneLine
			? 'both'
			: directions.length
				? directionValue === undefined
					? 'both'
					: String(directionValue)
				: null,
	);
</script>

<div class="grid min-w-0 grid-cols-1 gap-2">
	<div class="grid min-w-0 grid-cols-1 gap-1 text-sm" data-map-direction-filter>
		<span class="font-medium text-foreground">{tr('Direction', 'Sens')}</span>
		<Combobox
			searchable={false}
			clearable={false}
			disabled={!hasOneLine || !directions.length}
			label={tr('Direction', 'Sens')}
			describedBy={!hasOneLine ? directionHintId : undefined}
			placeholder={tr('Direction unavailable', 'Sens indisponible')}
			options={directionChoices}
			value={selectedDirection}
			onValueChange={(value) => onDirection(value === '0' ? 0 : value === '1' ? 1 : undefined)}
		/>
		{#if !hasOneLine}
			<p id={directionHintId} class="text-sm text-muted-foreground">
				{tr('Pick one line first.', 'Choisissez d’abord une ligne.')}
			</p>
		{/if}
	</div>
</div>

<style>
	[data-map-direction-filter] {
		container-type: inline-size;
	}
	/* Below 14rem (200% text on narrow phones; untouched at 100% text), tighten inline insets
	   so "Both directions" stays whole while clearing the 16px chevron inside the full-width button. */
	@container (inline-size < 14rem) {
		[data-map-direction-filter] :global(.combobox-select-trigger) {
			padding-inline-start: 8px;
			padding-inline-end: 36px;
		}
	}
</style>
