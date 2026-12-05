<script lang="ts">
	import type { FilterStore } from '#lib/filters/index.ts';
	import { Combobox } from '@yesid/ui/combobox';
	import { Select } from '@yesid/ui/input';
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
	const directionChoices = $derived([
		{ value: 'both', label: tr('Both directions', 'Les deux sens') },
		...directions.map(({ value, label }) => ({ value: String(value), label })),
	]);

	const selectClass = 'font-sans py-2 pl-2.5 pr-8';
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
			<Select
				class={`${selectClass} disabled:text-muted-foreground`}
				aria-label={tr('Direction', 'Sens')}
				aria-describedby={directionHintId}
				disabled
				value=""
				options={[{ value: '', label: tr('Choose a direction', 'Choisir un sens') }]}
			/>
			<p id={directionHintId} class="text-sm text-muted-foreground">
				{tr('Pick one line first.', 'Choisissez d’abord une ligne.')}
			</p>
		{/if}
	</div>
</div>
