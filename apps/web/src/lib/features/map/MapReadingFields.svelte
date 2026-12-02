<script lang="ts">
	import type { FilterStore } from '#lib/filters/index.ts';
	import { Combobox } from '@yesid/ui/combobox';
	import { Field, Select } from '@yesid/ui/input';
	import { readMapVehicleType } from '#lib/filters/mapReadings.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
	import { railLegendName } from './mapLegend';

	let {
		store,
		routes,
		provider,
		locale,
		direction,
		directions,
		hasOneLine,
		onDirection,
	}: {
		store: FilterStore;
		routes: readonly RouteIndexEntry[];
		provider: Parameters<typeof railLegendName>[1];
		locale: Locale;
		direction?: 0 | 1;
		directions: readonly { value: 0 | 1; label: string }[];
		hasOneLine: boolean;
		onDirection: (direction: 0 | 1 | undefined) => void;
	} = $props();

	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);
	const directionHintId = $props.id();
	const readings = $derived(store.state.mapReadings);
	const vehicleType = $derived(
		readings?.vehicleType === undefined ? '' : String(readings.vehicleType),
	);
	const directionValue = $derived(readings?.direction ?? direction);
	const directionChoices = $derived([
		{ value: 'both', label: tr('Both directions', 'Les deux sens') },
		...directions.map(({ value, label }) => ({ value: String(value), label })),
	]);
	const typeChoices = $derived(
		[...new Set(routes.map((route) => route.type))]
			.filter((type): type is number => type != null)
			.sort((a, b) => a - b),
	);
	const lightRail = $derived(
		railLegendName(
			locale,
			provider,
			routes.filter(({ type }) => type === 0),
		),
	);

	function typeLabel(type: number): string {
		switch (type) {
			case 0:
				return lightRail
					? lightRail[0].toLocaleUpperCase(locale) + lightRail.slice(1)
					: tr('Tram', 'Tramway');
			case 1:
				return 'Métro';
			case 2:
				return 'Train';
			case 3:
				return tr('Road vehicles', 'Véhicules routiers');
			case 4:
				return tr('Ferry', 'Traversier');
			default:
				return tr('Other vehicles', 'Autres véhicules');
		}
	}

	const vehicleTypeOptions = $derived([
		{ value: '', label: tr('All types', 'Tous les types') },
		...typeChoices.map((type) => ({ value: String(type), label: typeLabel(type) })),
	]);

	const selectClass = 'font-sans py-2 pl-2.5 pr-8';
</script>

<div class="grid min-w-0 grid-cols-1 gap-2">
	<Field label={tr('Vehicle type', 'Type de véhicule')} class="gap-1">
		{#snippet children({ id })}
			<Select
				{id}
				class={selectClass}
				value={vehicleType}
				options={vehicleTypeOptions}
				onchange={(event) =>
					store.setMapReadings({
						...readings,
						vehicleType: readMapVehicleType(event.currentTarget.value),
					})}
			/>
		{/snippet}
	</Field>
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
