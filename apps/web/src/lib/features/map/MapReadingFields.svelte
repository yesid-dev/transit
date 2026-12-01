<script lang="ts">
	import type { FilterStore } from '#lib/filters/index.ts';
	import { Combobox } from '@yesid/ui/combobox';
	import { Field, Select } from '@yesid/ui/input';
	import {
		MAP_DAY_TYPES,
		MAP_TIME_BANDS,
		mapReadingHours,
		readMapDayType,
		readMapVehicleType,
		type MapTimeChoice,
	} from '#lib/filters/mapReadings.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import { readerClock } from '#lib/site/presenter.ts';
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
	const dayTypeValue = $derived(readings?.dayType ?? '');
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
	const timeChoice = $derived(readings?.timeOfDay);
	const band = $derived(MAP_TIME_BANDS.find((item) => item.id === timeChoice));
	const timeValue = $derived(band?.id ?? (timeChoice ? 'custom' : ''));
	const range = $derived(mapReadingHours(timeChoice) ?? ([0, 24] as const));
	const hourChoices = Array.from({ length: 25 }, (_, hour) => hour);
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

	const timeOptions = $derived([
		{ value: '', label: tr('All day', 'Toute la journée') },
		...MAP_TIME_BANDS.map((choice) => ({ value: choice.id, label: choice[locale] })),
		{ value: 'custom', label: tr('Custom hours', 'Heures choisies') },
	]);

	const fromHourOptions = $derived(
		hourChoices.slice(0, 24).map((hour) => ({
			value: String(hour),
			label: readerClock(hour, 0, locale),
			disabled: hour === range[1],
		})),
	);

	const untilHourOptions = $derived(
		hourChoices.map((hour) => ({
			value: String(hour),
			label: readerClock(hour, 0, locale),
			disabled: hour === range[0],
		})),
	);

	const dayOptions = $derived([
		{ value: '', label: tr('All days', 'Tous les jours') },
		...MAP_DAY_TYPES.map((choice) => ({ value: choice.id, label: choice[locale] })),
		...(dayTypeValue === 'saturday' || dayTypeValue === 'sunday'
			? [
					{
						value: dayTypeValue,
						label:
							dayTypeValue === 'saturday' ? tr('Saturday', 'Samedi') : tr('Sunday', 'Dimanche'),
					},
				]
			: []),
	]);

	function changeTime(value: string) {
		const next: MapTimeChoice | undefined =
			value === 'custom' ? '0-24' : MAP_TIME_BANDS.find((item) => item.id === value)?.id;
		store.setMapReadings({ ...readings, timeOfDay: next });
	}

	function changeHours(from: number, to: number) {
		store.setMapReadings({ ...readings, timeOfDay: `${from}-${to}` });
	}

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
	<Field label={tr('Time of day', 'Moment de la journée')} class="gap-1">
		{#snippet children({ id })}
			<Select
				{id}
				class={selectClass}
				value={timeValue}
				options={timeOptions}
				onchange={(event) => changeTime(event.currentTarget.value)}
			/>
		{/snippet}
	</Field>
	{#if timeValue === 'custom'}
		<div class="grid min-w-0 grid-cols-2 gap-2">
			<Field label={tr('From', 'De')} class="gap-1">
				{#snippet children({ id })}
					<Select
						{id}
						class={selectClass}
						value={String(range[0])}
						options={fromHourOptions}
						onchange={(event) => changeHours(Number(event.currentTarget.value), range[1])}
					/>
				{/snippet}
			</Field>
			<Field label={tr('Until', 'Jusqu’à')} class="gap-1">
				{#snippet children({ id })}
					<Select
						{id}
						class={selectClass}
						value={String(range[1])}
						options={untilHourOptions}
						onchange={(event) => changeHours(range[0], Number(event.currentTarget.value))}
					/>
				{/snippet}
			</Field>
		</div>
	{/if}
	<Field label={tr('Days', 'Jours')} class="gap-1">
		{#snippet children({ id })}
			<Select
				{id}
				class={selectClass}
				value={dayTypeValue}
				options={dayOptions}
				onchange={(event) =>
					store.setMapReadings({
						...readings,
						dayType: readMapDayType(event.currentTarget.value),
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
