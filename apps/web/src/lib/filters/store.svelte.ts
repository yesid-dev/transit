import type { StatusCode, OccupancyCode, Grain } from '#lib/schemas/index.ts';
import {
	type FilterState,
	type IdSetKey,
	type EntityKind,
	type AlertEntityKind,
	type DateWindow,
	ENTITY_KINDS,
	cloneFilterState,
	emptyFilterState,
	isEmptyFilterState,
	visibleEntityKinds,
} from './state';
import { toSearchString } from './url';
import { hasMapReadingFilters, type MapReadingFilters } from './mapReadings';

export type PushUrl = (search: string) => void;

export type Chip =
	| { kind: 'route'; value: string }
	| { kind: 'stop'; value: string }
	| { kind: 'trip'; value: string }
	| { kind: 'vehicle'; value: string }
	| { kind: 'status'; value: StatusCode }
	| { kind: 'occupancy'; value: OccupancyCode }
	| { kind: 'entity'; value: EntityKind }
	| { kind: 'alert'; value: AlertEntityKind }
	| { kind: 'grain' }
	| { kind: 'window' };

const CHIP_TO_SET: Record<'route' | 'stop' | 'trip' | 'vehicle', IdSetKey> = {
	route: 'routes',
	stop: 'stops',
	trip: 'trips',
	vehicle: 'vehicles',
};

export interface FilterStore {
	readonly state: FilterState;
	readonly routes: ReadonlySet<string>;
	readonly stops: ReadonlySet<string>;
	readonly trips: ReadonlySet<string>;
	readonly vehicles: ReadonlySet<string>;
	readonly status: readonly StatusCode[];
	readonly occupancy: readonly OccupancyCode[];
	readonly entities: readonly EntityKind[];
	readonly alerts: readonly AlertEntityKind[];
	readonly grain: Grain | undefined;
	readonly window: DateWindow | undefined;
	readonly isEmpty: boolean;
	readonly chips: Chip[];

	addRoute(id: string): void;
	removeRoute(id: string): void;
	addStop(id: string): void;
	removeStop(id: string): void;
	addTrip(id: string): void;
	removeTrip(id: string): void;
	addVehicle(id: string): void;
	removeVehicle(id: string): void;

	toggleOutOfService(): void;
	toggleStatus(code: StatusCode): void;
	toggleOccupancy(code: OccupancyCode): void;
	setOccupancy(codes: readonly OccupancyCode[]): void;
	toggleMarker(kind: EntityKind): void;
	toggleAlert(kind: AlertEntityKind): void;
	setMapReadings(filters: MapReadingFilters): void;

	removeChip(chip: Chip): void;
	clear(): void;
	replaceFromUrl(next: FilterState, cause?: 'echo' | 'adopt'): void;
}

export function createFilterStore(init: FilterState, pushUrl: PushUrl = () => {}): FilterStore {
	let current = $state<FilterState>(cloneFilterState(init));

	function commit(next: FilterState, publish = true, clone = false): void {
		const search = toSearchString(next);
		if (search === toSearchString(current)) return;
		current = clone ? cloneFilterState(next) : next;
		if (publish) pushUrl(search);
	}

	function mutate(fn: (draft: FilterState) => void): void {
		const draft = cloneFilterState(current);
		fn(draft);
		commit(draft);
	}

	function addId(key: IdSetKey, id: string): void {
		const v = id.trim();
		if (!v) return;
		mutate((d) => d[key].add(v));
	}

	function removeId(key: IdSetKey, id: string): void {
		mutate((d) => d[key].delete(id.trim()));
	}

	function toggleEnum<T extends string>(
		read: (d: FilterState) => T[] | undefined,
		write: (d: FilterState, next: T[] | undefined) => void,
		code: T,
	): void {
		mutate((d) => {
			const cur = read(d) ?? [];
			const has = cur.includes(code);
			const next = has ? cur.filter((c) => c !== code) : [...cur, code];
			write(d, next.length > 0 ? next : undefined);
		});
	}

	function removeChipFromState(draft: FilterState, chip: Chip): void {
		switch (chip.kind) {
			case 'route':
			case 'stop':
			case 'trip':
			case 'vehicle':
				draft[CHIP_TO_SET[chip.kind]].delete(chip.value.trim());
				break;
			case 'status': {
				const next = (draft.status ?? []).filter((code) => code !== chip.value);
				if (next.length) draft.status = next;
				else delete draft.status;
				break;
			}
			case 'occupancy': {
				const next = (draft.occupancy ?? []).filter((code) => code !== chip.value);
				if (next.length) draft.occupancy = next;
				else delete draft.occupancy;
				break;
			}
			case 'entity': {
				const next = (draft.entities ?? []).filter((kind) => kind !== chip.value);
				if (next.length) draft.entities = next;
				else delete draft.entities;
				break;
			}
			case 'alert': {
				const next = (draft.alerts ?? []).filter((kind) => kind !== chip.value);
				if (next.length) draft.alerts = next;
				else delete draft.alerts;
				break;
			}
			case 'grain':
				delete draft.grain;
				break;
			case 'window':
				delete draft.window;
				break;
		}
	}

	return {
		get state() {
			return current;
		},
		get routes() {
			return current.routes;
		},
		get stops() {
			return current.stops;
		},
		get trips() {
			return current.trips;
		},
		get vehicles() {
			return current.vehicles;
		},
		get status() {
			return current.status ?? [];
		},
		get occupancy() {
			return current.occupancy ?? [];
		},
		get entities() {
			return current.entities ?? [];
		},
		get alerts() {
			return current.alerts ?? [];
		},
		get grain() {
			return current.grain;
		},
		get window() {
			return current.window;
		},
		get isEmpty() {
			return isEmptyFilterState(current);
		},
		toggleOutOfService() {
			commit({ ...current, showOutOfService: !current.showOutOfService });
		},
		setMapReadings(filters) {
			commit({ ...current, mapReadings: hasMapReadingFilters(filters) ? filters : undefined });
		},
		get chips() {
			const out: Chip[] = [];
			for (const value of current.routes) out.push({ kind: 'route', value });
			for (const value of current.stops) out.push({ kind: 'stop', value });
			for (const value of current.trips) out.push({ kind: 'trip', value });
			for (const value of current.vehicles) out.push({ kind: 'vehicle', value });
			for (const value of current.status ?? []) out.push({ kind: 'status', value });
			for (const value of current.occupancy ?? []) out.push({ kind: 'occupancy', value });
			for (const value of current.entities ?? []) out.push({ kind: 'entity', value });
			for (const value of current.alerts ?? []) out.push({ kind: 'alert', value });
			if (current.grain !== undefined) out.push({ kind: 'grain' });
			if (current.window !== undefined) out.push({ kind: 'window' });
			return out;
		},

		addRoute(id) {
			addId('routes', id);
		},
		removeRoute(id) {
			removeId('routes', id);
		},
		addStop(id) {
			addId('stops', id);
		},
		removeStop(id) {
			removeId('stops', id);
		},
		addTrip(id) {
			addId('trips', id);
		},
		removeTrip(id) {
			removeId('trips', id);
		},
		addVehicle(id) {
			addId('vehicles', id);
		},
		removeVehicle(id) {
			removeId('vehicles', id);
		},

		toggleStatus(code) {
			toggleEnum<StatusCode>(
				(d) => d.status,
				(d, next) => {
					if (next) d.status = next;
					else delete d.status;
				},
				code,
			);
		},
		toggleOccupancy(code) {
			toggleEnum<OccupancyCode>(
				(d) => d.occupancy,
				(d, next) => {
					if (next) d.occupancy = next;
					else delete d.occupancy;
				},
				code,
			);
		},
		setOccupancy(codes) {
			mutate((d) => {
				if (codes.length > 0) d.occupancy = [...codes];
				else delete d.occupancy;
			});
		},
		toggleMarker(kind) {
			const visible = visibleEntityKinds(current);
			const next = visible.includes(kind)
				? visible.filter((item) => item !== kind)
				: [...visible, kind];
			mutate((draft) => {
				if (next.length === ENTITY_KINDS.length) delete draft.entities;
				else draft.entities = next;
			});
		},
		toggleAlert(kind) {
			toggleEnum<AlertEntityKind>(
				(d) => d.alerts,
				(d, next) => {
					if (next) d.alerts = next;
					else delete d.alerts;
				},
				kind,
			);
		},

		removeChip(chip) {
			mutate((draft) => removeChipFromState(draft, chip));
		},

		clear() {
			commit(emptyFilterState());
		},

		replaceFromUrl(next) {
			commit(next, false, true);
		},
	};
}
