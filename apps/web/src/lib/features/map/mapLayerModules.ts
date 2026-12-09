import type { VehicleMotionFrame } from './vehicleMotion';
import type { Map as MapLibreMap, MapMouseEvent } from 'maplibre-gl';
import { visibleEntityKinds } from '#lib/filters/index.ts';
import {
	addRouteLineLayers,
	addRouteLineSource,
	addStopsLayer,
	addStopsSource,
	bakeLocationPinImage,
	bakeVehicleSprites,
	ROUTE_LINE_CASING_LAYER,
	ROUTE_LINE_HIT_LAYER,
	ROUTE_LINE_LAYER,
	ROUTE_LINE_RAIL_LAYER,
	setRouteLines,
	setStops,
	STOP_HIGHLIGHT_LAYER,
	STOPS_LAYER,
	toVehicleFeatures,
	type VehicleSpriteReceipt,
	type NearTarget,
	type VehicleMotionController,
} from '#lib/components/map/index.ts';

export type MapLayerFeedContext = Readonly<{
	routes: Readonly<{
		items: Parameters<typeof setRouteLines>[1];
		selected: Parameters<typeof setRouteLines>[2];
		/** When true, hide route layers in place without clearing the resident GeoJSON source. */
		hidden?: boolean;
	}>;
	vehicles: Readonly<
		VehicleMotionFrame & {
			motion: VehicleMotionController | null;
			items: Parameters<typeof toVehicleFeatures>[0];
			filter: Parameters<typeof toVehicleFeatures>[1];
			alertIds: Parameters<typeof toVehicleFeatures>[2];
			selectedId: Parameters<typeof toVehicleFeatures>[3];
		}
	>;
	stops: Readonly<{
		items: Parameters<typeof setStops>[1];
		filter: Parameters<typeof setStops>[2];
		alertIds: Parameters<typeof setStops>[3];
		selectedId: Parameters<typeof setStops>[4];
		upcomingStops?: Parameters<typeof setStops>[5];
		/** When true, hide stop layers in place without clearing/re-indexing the GeoJSON source. */
		hidden?: boolean;
	}>;
	nearTarget: Readonly<{
		target: NearTarget | null;
	}>;
}>;

const ROUTE_LAYER_IDS = [
	ROUTE_LINE_CASING_LAYER,
	ROUTE_LINE_LAYER,
	ROUTE_LINE_RAIL_LAYER,
	ROUTE_LINE_HIT_LAYER,
] as const;
const STOP_LAYER_IDS = [STOP_HIGHLIGHT_LAYER, STOPS_LAYER] as const;

function applyLayerVisibility(
	map: MapLibreMap,
	layerIds: readonly string[],
	hidden: boolean,
): boolean {
	if (typeof map.setLayoutProperty !== 'function' || typeof map.getLayer !== 'function') {
		return false;
	}
	const value = hidden ? 'none' : 'visible';
	for (const id of layerIds) {
		if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', value);
	}
	return true;
}

export interface LayerModule {
	readonly id: string;
	install?(map: MapLibreMap, beforeId?: string): void;
	invalidationKey(ctx: MapLayerFeedContext): readonly unknown[];
	isHidden?(ctx: MapLayerFeedContext): boolean;
	setHidden?(map: MapLibreMap, hidden: boolean): boolean;
	feed(map: MapLibreMap, ctx: MapLayerFeedContext): void;
	clear?(map: MapLibreMap): void;
	readonly pick?: {
		readonly layerIds: readonly string[];
		readonly priority: number;
	};
}

const routesModule: LayerModule = {
	id: 'routes',
	install(map, beforeId) {
		addRouteLineSource(map);
		addRouteLineLayers(map, beforeId);
	},
	invalidationKey(ctx) {
		const selected = ctx.routes.selected;
		return [...ctx.routes.items, selected?.id, selected?.direction, selected?.variantKey];
	},
	isHidden: (ctx) => Boolean(ctx.routes.hidden),
	setHidden: (map, hidden) => applyLayerVisibility(map, ROUTE_LAYER_IDS, hidden),
	feed(map, ctx) {
		setRouteLines(map, ctx.routes.items, ctx.routes.selected);
	},
	clear(map) {
		setRouteLines(map, [], null);
	},
	pick: { layerIds: [ROUTE_LINE_HIT_LAYER], priority: 10 },
};

const stopsModule: LayerModule = {
	id: 'stops',
	install(map) {
		addStopsSource(map);
		addStopsLayer(map);
	},
	invalidationKey(ctx) {
		const { alertIds, filter, items, upcomingStops } = ctx.stops;
		const alertFilterActive = (filter?.alerts?.length ?? 0) > 0;
		return [
			items,
			[...(filter?.stops ?? [])].sort().join('\u0000'),
			visibleEntityKinds(filter).includes('stop'),
			alertFilterActive,
			alertFilterActive ? [...(alertIds ?? [])].sort().join('\u0000') : '',
			[...(upcomingStops ?? [])].sort().join('\u0000'),
		];
	},
	isHidden: (ctx) => Boolean(ctx.stops.hidden),
	setHidden: (map, hidden) => applyLayerVisibility(map, STOP_LAYER_IDS, hidden),
	feed(map, ctx) {
		const stops = ctx.stops;
		setStops(map, stops.items, stops.filter, stops.alertIds, null, stops.upcomingStops);
	},
	clear(map) {
		setStops(map, [], undefined, undefined, null, undefined);
	},
	pick: { layerIds: [STOPS_LAYER], priority: 20 },
};

const vehiclesModule: LayerModule = {
	id: 'vehicles',
	invalidationKey(ctx) {
		const vehicles = ctx.vehicles;
		const filter = vehicles.filter;
		const alertFilterActive = (filter.alerts?.length ?? 0) > 0;
		const join = (values: Iterable<string>): string => [...values].sort().join('\u0000');
		return [
			vehicles.motion,
			vehicles.tickKey ?? vehicles.items,
			join(filter.routes),
			join(filter.stops),
			join(filter.trips),
			join(filter.vehicles),
			join(filter.status ?? []),
			join(filter.occupancy ?? []),
			filter.matchesReading,
			visibleEntityKinds(filter).includes('vehicle'),
			alertFilterActive,
			alertFilterActive ? join(vehicles.alertIds ?? []) : '',
			vehicles.selectedId,
			vehicles.stale,
			vehicles.motionKey,
		];
	},
	feed(map, ctx) {
		const vehicles = ctx.vehicles;
		if (vehicles.motion)
			vehicles.draw(vehicles.motion, vehicles.filter, vehicles.alertIds, vehicles.selectedId);
	},
};

export const MAP_LAYER_MODULES: readonly LayerModule[] = Object.freeze([
	routesModule,
	stopsModule,
	vehiclesModule,
]);

function sameInvalidationKey(previous: readonly unknown[], next: readonly unknown[]): boolean {
	return (
		previous.length === next.length &&
		previous.every((value, index) => Object.is(value, next[index]))
	);
}

export interface MapLayerFeedController {
	feed(map: MapLibreMap, ctx: MapLayerFeedContext, layerRevision: number): void;
}

export function createMapLayerFeedController(): MapLayerFeedController {
	let previousMap: MapLibreMap | null = null;
	let previousRevision = -1;
	const previousKeys = new Map<string, readonly unknown[]>();
	const previousHidden = new Map<string, boolean>();

	return {
		feed(map, ctx, layerRevision) {
			const force = map !== previousMap || layerRevision !== previousRevision;
			for (const module of MAP_LAYER_MODULES) {
				const hidden = module.isHidden?.(ctx) ?? false;
				const wasHidden = previousHidden.get(module.id);
				if (hidden) {
					if (force) previousKeys.delete(module.id);
					if (force || wasHidden !== true) {
						const toggled = module.setHidden?.(map, true) ?? false;
						if (!toggled && module.clear) {
							module.clear(map);
							previousKeys.delete(module.id);
						}
						previousHidden.set(module.id, true);
					}
					continue;
				}
				if (wasHidden === true) {
					module.setHidden?.(map, false);
				}
				previousHidden.set(module.id, false);
				const nextKey = module.invalidationKey(ctx);
				const previousKey = previousKeys.get(module.id);
				if (force || !previousKey || !sameInvalidationKey(previousKey, nextKey)) {
					module.feed(map, ctx);
				}
				previousKeys.set(module.id, nextKey);
			}
			previousMap = map;
			previousRevision = layerRevision;
		},
	};
}

export function retintMapLayers(
	map: MapLibreMap,
	beforeId?: string,
): { sprites: VehicleSpriteReceipt; pin: ImageData } {
	const sprites = bakeVehicleSprites(map, false);
	const pin = bakeLocationPinImage();
	for (const module of MAP_LAYER_MODULES) module.install?.(map, beforeId);
	return { sprites, pin };
}

export const PICKABLE_MAP_LAYERS: readonly string[] = Object.freeze(
	MAP_LAYER_MODULES.flatMap((module) =>
		module.pick
			? module.pick.layerIds.map((layerId) => ({
					layerId,
					priority: module.pick!.priority,
				}))
			: [],
	)
		.sort((a, b) => b.priority - a.priority)
		.map(({ layerId }) => layerId),
);

export function installMapInteractions(
	map: MapLibreMap,
	handlers: Readonly<{
		click: (event: MapMouseEvent) => void;
		mousemove: (event: MapMouseEvent) => void;
		mouseleave: () => void;
		pointerdown?: (event: PointerEvent) => void;
		pointermove?: (event: PointerEvent) => void;
		movestart?: () => void;
		webglcontextrestored?: () => void;
		styleload?: () => void;
	}>,
): readonly (() => void)[] {
	const canvas = map.getCanvas();
	const rollbacks: Array<() => void> = [];
	const once = (rollback: () => void): (() => void) => {
		let pending = true;
		return () => {
			if (!pending) return;
			rollback();
			pending = false;
		};
	};
	const register = (install: () => void, rollback: () => void): void => {
		rollbacks.push(once(rollback));
		install();
	};

	try {
		register(
			() => map.on('click', handlers.click),
			() => map.off('click', handlers.click),
		);
		register(
			() => map.on('mousemove', handlers.mousemove),
			() => map.off('mousemove', handlers.mousemove),
		);
		register(
			() => canvas.addEventListener('mouseleave', handlers.mouseleave),
			() => canvas.removeEventListener('mouseleave', handlers.mouseleave),
		);
		if (handlers.pointerdown) {
			register(
				() => canvas.addEventListener('pointerdown', handlers.pointerdown!, { passive: true }),
				() => canvas.removeEventListener('pointerdown', handlers.pointerdown!),
			);
		}
		if (handlers.pointermove) {
			register(
				() => canvas.addEventListener('pointermove', handlers.pointermove!, { passive: true }),
				() => canvas.removeEventListener('pointermove', handlers.pointermove!),
			);
		}
		if (handlers.movestart) {
			register(
				() => map.on('movestart', handlers.movestart!),
				() => map.off('movestart', handlers.movestart!),
			);
		}
		if (handlers.webglcontextrestored) {
			register(
				() => map.on('webglcontextrestored', handlers.webglcontextrestored!),
				() => map.off('webglcontextrestored', handlers.webglcontextrestored!),
			);
		}
		if (handlers.styleload) {
			register(
				() => map.on('style.load', handlers.styleload!),
				() => map.off('style.load', handlers.styleload!),
			);
		}
	} catch (registrationError) {
		const rollbackErrors: unknown[] = [];
		for (const rollback of [...rollbacks].reverse()) {
			try {
				rollback();
			} catch (rollbackError) {
				rollbackErrors.push(rollbackError);
			}
		}
		if (rollbackErrors.length > 0) {
			throw Object.assign(
				new AggregateError(
					[registrationError, ...rollbackErrors],
					'Map interaction registration and rollback failed',
				),
				{ disposers: rollbacks },
			) as AggregateError & { readonly disposers: readonly (() => void)[] };
		}
		throw registrationError;
	}

	return rollbacks;
}
