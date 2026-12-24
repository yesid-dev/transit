import { coveredArea } from './mapCameraCoveredArea';
export { coveredArea } from './mapCameraCoveredArea';
import {
	centerFromProviderBbox,
	mapViewportOptions,
	type MapFitPadding,
} from '#lib/components/map/viewport.ts';
import { mapCameraFraming, deriveMapFitPadding } from './mapCameraFraming';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { shouldAnimate } from '@yesid/motion/policy';
import { duration } from '@yesid/motion/tokens';
import type { RouteFile } from '#lib/schemas/index.ts';
import { routeBoundsFromFile } from './mapGeo';
import { deferMapFocusInset } from './mapFocusInset';
import {
	POINT_COLUMN_LAYER_ID,
	RECORD_CORRIDOR_DETAIL_LAYER,
	RECORD_CORRIDOR_DETAIL_SOURCE,
	readLiveVehicle3dReceipt,
	readRenderedPointColumnMarks,
	readRenderedRecordHeights,
} from './recordLayerIds';
import { isMapRecordState, MAP_RECORD_STATE } from './recordMapAnswer';

type FeatureProperties = Readonly<Record<string, unknown>>;

/** MapLibre types a style layer's evaluated paint as `unknown`; the probe needs its evaluator. */
interface PaintEvaluator {
	get(name: string): { evaluate(feature: { properties: unknown }, state: object): number };
}

function hasPaintEvaluator(paint: unknown): paint is PaintEvaluator {
	return (
		typeof paint === 'object' && paint !== null && 'get' in paint && typeof paint.get === 'function'
	);
}

function featureProperties(feature: { readonly properties?: unknown }): FeatureProperties {
	const props = feature.properties;
	return props && typeof props === 'object' ? (props as FeatureProperties) : {};
}

const FOCUS_EVENT_DATA = { cameraIntent: 'focus' } as const;

export function resetNorth(map: CameraMap | null): void {
	map?.easeTo(
		{ bearing: 0, pitch: 0, roll: 0, duration: shouldAnimate('motion-gated') ? 300 : 0 },
		{ cameraIntent: 'north' },
	);
}

export function setRecordPerspective(
	map: Pick<CameraMap, 'jumpTo' | 'easeTo'>,
	raised: boolean,
	reducedMotion: boolean,
): void {
	const view = { pitch: raised ? 50 : 0 };
	const intent = { cameraIntent: 'record-perspective' };
	if (reducedMotion || !shouldAnimate('motion-gated')) map.jumpTo(view, intent);
	else map.easeTo({ ...view, duration: duration.slower }, intent);
}

function recordLayerObserver(instance: MapLibreMap) {
	const recordObjects = () => [
		instance.getSource('record-map'),
		instance.getLayer('record-map-measured'),
		instance.getLayer('record-map-corridor-mesh'),
		instance.getLayer(POINT_COLUMN_LAYER_ID),
		instance.getSource(RECORD_CORRIDOR_DETAIL_SOURCE),
		instance.getLayer(RECORD_CORRIDOR_DETAIL_LAYER),
	];
	let objects: ReturnType<typeof recordObjects> | undefined;
	let updates = 0;
	return () => {
		const previous = objects;
		objects = recordObjects();
		if (previous) updates += objects.filter((item, index) => item !== previous[index]).length;
		return updates;
	};
}

/** Read the renderer's submitted route and stop state without exposing the map instance. */
export function attachMapRenderReceipt(root: HTMLElement, instance: MapLibreMap): () => void {
	const key = Symbol.for('transit.map.renderReceipt');
	const recordUpdates = recordLayerObserver(instance);
	const inspect = (readCamera = false) => ({
		center: instance.getCenter().toArray(),
		pitch: instance.getPitch(),
		...(readCamera
			? {
					camera: {
						zoom: instance.getZoom(),
						moving: instance.isMoving(),
						ready: instance.loaded(),
						recordUpdates: recordUpdates(),
					},
				}
			: {}),
		raisedCorridors: readRenderedRecordHeights(instance),
		liveVehicles3d: readLiveVehicle3dReceipt(instance),
		routeLines: instance.getSource('route-lines')
			? instance.querySourceFeatures('route-lines').map(featureProperties)
			: [],
		railDash: instance.getLayer('route-lines-rail')
			? {
					dash: instance.getPaintProperty('route-lines-rail', 'line-dasharray'),
					cap: instance.getLayoutProperty('route-lines-rail', 'line-cap'),
				}
			: null,
		upcomingStops: instance.getSource('stops')
			? instance
					.querySourceFeatures('stops')
					.map(featureProperties)
					.filter((properties) => Boolean(properties.upcoming))
					.map((properties) => properties.id)
			: [],
		flatMeasuredStops: instance.getLayer('record-map-stops')
			? instance
					.queryRenderedFeatures({ layers: ['record-map-stops'] })
					.map(featureProperties)
					.filter((properties) => properties.state === MAP_RECORD_STATE.measured).length
			: 0,
		flatMeasuredLines: instance.getLayer('record-map-measured')
			? instance
					.queryRenderedFeatures({
						layers: [
							'record-map-measured',
							...(instance.getLayer(RECORD_CORRIDOR_DETAIL_LAYER)
								? [RECORD_CORRIDOR_DETAIL_LAYER]
								: []),
						],
					})
					.map(featureProperties)
					.filter(
						(properties) =>
							properties.state === MAP_RECORD_STATE.measured && !properties.approximate,
					).length
			: 0,
		recordMarks: [
			...(instance.getSource('record-map')
				? instance
						.queryRenderedFeatures({
							layers: [
								'record-map-measured',
								'record-map-stops',
								...(instance.getLayer(RECORD_CORRIDOR_DETAIL_LAYER)
									? [RECORD_CORRIDOR_DETAIL_LAYER]
									: []),
							],
						})
						.map(featureProperties)
				: []),
			...readRenderedPointColumnMarks(instance),
		],
	});
	Object.defineProperty(root, key, { configurable: true, value: inspect });
	return () => {
		Reflect.deleteProperty(root, key);
	};
}

/** Called only inside MapStage's development/e2e build gate. */
export function exposeCameraProbe(instance: MapLibreMap): () => void {
	const recordUpdates = recordLayerObserver(instance);
	function recordMarks(kind: 'stops' | 'corridors') {
		const id = kind === 'stops' ? 'record-map-stops' : 'record-map-measured';
		const layer = instance.getLayer(id);
		if (!layer) return null;
		if (!hasPaintEvaluator(layer.paint)) return null;
		const size = layer.paint.get(kind === 'stops' ? 'circle-radius' : 'line-width');
		const layers = instance.getStyle().layers;
		const rendered: string[] = [id];
		if (kind === 'corridors' && instance.getLayer(RECORD_CORRIDOR_DETAIL_LAYER))
			rendered.push(RECORD_CORRIDOR_DETAIL_LAYER);
		const columnLayerIndex =
			kind === 'stops' ? layers.findIndex((entry) => entry.id === POINT_COLUMN_LAYER_ID) : -1;
		const layerIndex =
			columnLayerIndex >= 0 ? columnLayerIndex : layers.findIndex((entry) => entry.id === id);
		return {
			zoom: instance.getZoom(),
			roadLayers: layers.filter((entry) => entry.id.startsWith('roads-')).length,
			aboveRoads: layers.slice(layerIndex + 1).every((entry) => !entry.id.startsWith('roads-')),
			marks: [
				...instance.queryRenderedFeatures({ layers: rendered }).map((feature) => {
					const properties = featureProperties(feature);
					return {
						id: typeof properties.id === 'string' ? properties.id : '',
						state: isMapRecordState(properties.state)
							? properties.state
							: MAP_RECORD_STATE.notMeasured,
						step: typeof properties.step === 'number' ? properties.step : undefined,
						size: size.evaluate(feature, {}),
					};
				}),
				...(kind === 'stops' ? readRenderedPointColumnMarks(instance) : []),
			],
		};
	}
	const inspectMap = () => ({
		project: (coord: [number, number]) => instance.project(coord),
		zoom: instance.getZoom(),
		moving: instance.isMoving(),
		loaded: instance.loaded(),
		bearing: instance.getBearing(),
		pitch: instance.getPitch(),
		recordMarks,
		recordUpdates,
		zoomTo: (zoom: number, duration = 350) => instance.zoomTo(zoom, { duration }),
		setCenter: (center: [number, number], zoom: number) => instance.jumpTo({ center, zoom }),
		setOrientation: (bearing: number, pitch: number) => instance.jumpTo({ bearing, pitch }),
	});
	Object.defineProperty(window, '__transitMap', { configurable: true, get: inspectMap });
	return () => {
		if (Object.getOwnPropertyDescriptor(window, '__transitMap')?.get === inspectMap)
			Reflect.deleteProperty(window, '__transitMap');
	};
}

function easeOut(t: number): number {
	if (t <= 0) return 0;
	if (t >= 1) return 1;
	let lower = 0;
	let upper = 1;
	let parameter = 0;
	for (let iteration = 0; iteration < 24; iteration += 1) {
		parameter = (lower + upper) / 2;
		const x = parameter ** 3 - 0.6 * parameter ** 2 + 0.6 * parameter;
		if (x < t) lower = parameter;
		else upper = parameter;
	}
	return 0.4 * parameter ** 3 - 1.8 * parameter ** 2 + 2.4 * parameter;
}

export function panTo(
	map: CameraMap | null,
	center: [number, number],
	zoom: number,
	insets?: MapFitPadding,
	animate = true,
): void {
	if (!map) return;
	const consume = ({ pointOffset }: Pick<ReturnType<typeof coveredArea>, 'pointOffset'>) => {
		const camera = { center, zoom, offset: pointOffset, easing: easeOut };
		if (animate && shouldAnimate('motion-gated')) {
			map.flyTo({ ...camera, essential: true }, FOCUS_EVENT_DATA);
		} else {
			map.easeTo({ ...camera, duration: 0 }, FOCUS_EVENT_DATA);
		}
	};
	if (insets !== undefined) consume(coveredArea(insets));
	else deferMapFocusInset(map, consume);
}

export function focusCoordinate(
	map: CameraMap | null,
	coord: [number, number],
	minZoom: number,
	insets?: MapFitPadding,
	animate = true,
): boolean {
	if (!map) return false;
	panTo(map, coord, Math.max(map.getZoom(), minZoom), insets, animate);
	return true;
}

export function fitRouteBounds(
	map: CameraMap | null,
	route: RouteFile,
	insets?: MapFitPadding,
): boolean {
	if (!map) return false;
	const bounds = routeBoundsFromFile(route);
	if (!bounds) return false;
	const consume = ({ routePadding }: Pick<ReturnType<typeof coveredArea>, 'routePadding'>) => {
		map.fitBounds(
			bounds,
			{
				padding: routePadding,
				maxZoom: 15,
				duration: shouldAnimate('motion-gated') ? duration.slower : 0,
				easing: easeOut,
			},
			FOCUS_EVENT_DATA,
		);
	};
	if (insets !== undefined) consume(coveredArea(insets));
	else deferMapFocusInset(map, consume);
	return true;
}

export const INITIAL_MAP_ZOOM = 11;
export type CameraMap = Pick<
	MapLibreMap,
	| 'flyTo'
	| 'easeTo'
	| 'getContainer'
	| 'jumpTo'
	| 'fitBounds'
	| 'setMaxBounds'
	| 'setMinZoom'
	| 'getCenter'
	| 'getZoom'
	| 'getBearing'
	| 'getPitch'
	| 'getRoll'
	| 'getPadding'
>;
export interface CameraInputs {
	size?: { width: number; height: number };
	center?: [number, number];
	zoom?: number;
	bounds?: readonly number[];
	maxBounds?: readonly number[];
	fitPadding?: MapFitPadding;
}
type CameraOwner = 'fit' | 'user' | 'focus';
export interface CameraRecoveryView {
	center: [number, number];
	zoom: number;
	bearing: number;
	pitch: number;
	roll: number;
	padding: ReturnType<MapLibreMap['getPadding']>;
	owner: CameraOwner;
	fitInputsKey: string;
	layoutInputsKey: string;
	cameraInputsKey: string;
	boundsInputsKey: string;
}

function cameraKey(nextCenter: readonly number[] | null, nextZoom: number): string {
	return `${nextCenter?.join(',')},${nextZoom}`;
}

function boundsKey(bounds?: readonly number[], maxBounds?: readonly number[]): string {
	return `${bounds?.join(',') ?? 'fallback'}|${maxBounds?.join(',') ?? ''}`;
}

function fitPaddingKey(nextPadding: MapFitPadding): string {
	if (typeof nextPadding === 'number') return `${nextPadding}`;
	return [
		nextPadding.top ?? '',
		nextPadding.right ?? '',
		nextPadding.bottom ?? '',
		nextPadding.left ?? '',
	].join(',');
}

function fitKey(nextBounds: readonly number[] | undefined, nextPadding: MapFitPadding): string {
	return `${nextBounds?.join(',') ?? 'fallback'}:${fitPaddingKey(nextPadding)}`;
}

/** Production initial framing, including the hydration-safe desktop snapshot. */
export function initialCamera(
	source: Parameters<typeof mapCameraFraming>[0],
	width: number,
	desktop = width >= 1024,
) {
	const framing = mapCameraFraming(source);
	if (!framing) return null;
	return {
		...framing,
		zoom: INITIAL_MAP_ZOOM,
		fitPadding: coveredArea(deriveMapFitPadding(desktop, width)).padding,
	};
}

export function createMapCamera<Selection = unknown>() {
	let cameraOwner: CameraOwner = 'fit';
	let attachedMap: CameraMap | null = null;
	let activeFitKey: string | null = null;
	let activeLayoutSig: string | null = null;
	let activeBoundsSig: string | null = null;
	let activeAppliedViewportKey: string | null = null;
	let activeCameraKey: string | null = null;
	const viewportKey = (viewport: { minZoom?: number | null; maxBounds?: unknown }) =>
		`${viewport.minZoom ?? ''}|${viewport.maxBounds ? JSON.stringify(viewport.maxBounds) : ''}`;
	/** A null centre means the published bounds are absent or invalid: no camera. */
	function inputs(value: CameraInputs) {
		const { zoom = INITIAL_MAP_ZOOM, fitPadding = 40, ...rest } = value;
		const framed = centerFromProviderBbox(value.bounds);
		return { ...rest, center: framed && (value.center ?? framed), zoom, fitPadding };
	}
	return {
		intents: createCameraIntents<Selection>(),
		initial(value: CameraInputs) {
			const { center, zoom, bounds, maxBounds, fitPadding } = inputs(value);
			const viewport = center && mapViewportOptions(bounds, fitPadding, maxBounds, value.size);
			return viewport ? { center: center!, zoom, ...viewport } : null;
		},
		capture(instance: CameraMap, value: CameraInputs): CameraRecoveryView {
			const { center, zoom, bounds, maxBounds, fitPadding } = inputs(value);
			const position = instance.getCenter();
			const view: CameraRecoveryView = {
				center: [position.lng, position.lat],
				zoom: instance.getZoom(),
				bearing: instance.getBearing(),
				pitch: instance.getPitch(),
				roll: instance.getRoll(),
				padding: { ...instance.getPadding() },
				owner: cameraOwner,
				fitInputsKey: `${fitKey(bounds, fitPadding)}|${maxBounds?.join(',') ?? ''}`,
				layoutInputsKey: fitPaddingKey(fitPadding),
				cameraInputsKey: cameraKey(center, zoom),
				boundsInputsKey: boundsKey(bounds, maxBounds),
			};

			return view;
		},
		attach(instance: CameraMap, value: CameraInputs, recoveryView?: CameraRecoveryView) {
			const { center, zoom, bounds, maxBounds, fitPadding } = inputs(value);
			if (!center) return;
			attachedMap = instance;
			activeFitKey = null;
			activeAppliedViewportKey = null;
			const currentFitKey = `${fitKey(bounds, fitPadding)}|${maxBounds?.join(',') ?? ''}`;
			const currentCameraKey = cameraKey(center, zoom);
			// A view captured under other published bounds belongs to another provider.
			const replaced = recoveryView?.boundsInputsKey !== boundsKey(bounds, maxBounds);
			const fitInputsChanged =
				(recoveryView !== undefined && replaced) ||
				(recoveryView?.owner === 'fit' &&
					(recoveryView.fitInputsKey !== currentFitKey ||
						recoveryView.cameraInputsKey !== currentCameraKey));
			if (recoveryView && !fitInputsChanged) {
				if (value.size) {
					const viewport = mapViewportOptions(bounds, fitPadding, maxBounds, value.size, {
						center: { lng: recoveryView.center[0], lat: recoveryView.center[1] },
						zoom: recoveryView.zoom,
					})!;
					instance.setMaxBounds(null);
					instance.setMinZoom(viewport.minZoom!);
					instance.setMaxBounds(viewport.maxBounds);
					activeAppliedViewportKey = viewportKey(viewport);
				}

				instance.jumpTo({
					center: recoveryView.center,
					zoom: recoveryView.zoom,
					bearing: recoveryView.bearing,
					pitch: recoveryView.pitch,
					roll: recoveryView.roll,
					padding: recoveryView.padding,
				});
			} else if (recoveryView && fitInputsChanged) {
				instance.jumpTo({
					...(recoveryView.cameraInputsKey !== currentCameraKey ? { center, zoom } : {}),
					bearing: recoveryView.bearing,
					pitch: recoveryView.pitch,
					roll: recoveryView.roll,
					...(recoveryView.layoutInputsKey === fitPaddingKey(fitPadding)
						? { padding: recoveryView.padding }
						: {}),
				});
			}

			activeLayoutSig = fitPaddingKey(fitPadding);
			activeBoundsSig = boundsKey(bounds, maxBounds);
			activeCameraKey = currentCameraKey;
			cameraOwner = (!replaced && recoveryView?.owner) || 'fit';
			if (recoveryView) activeFitKey = currentFitKey;
		},
		claim(value: unknown) {
			const event = value as { originalEvent?: unknown; cameraIntent?: unknown };
			if (event.cameraIntent === 'focus') cameraOwner = 'focus';
			else if (event.originalEvent) cameraOwner = 'user';
		},
		interact() {
			cameraOwner = 'user';
		},
		update(m: CameraMap, value: CameraInputs, refit = false) {
			if (attachedMap !== m) {
				attachedMap = m;
				activeFitKey = null;
				activeAppliedViewportKey = null;
			}
			if (refit) {
				cameraOwner = 'fit';
				activeFitKey = null;
			}
			const { center, zoom, bounds, maxBounds, fitPadding, size } = inputs(value);
			if (!center) return;
			const nextFitKey = `${fitKey(bounds, fitPadding)}|${maxBounds?.join(',') ?? ''}|${size?.width},${size?.height}`;
			if (activeFitKey !== nextFitKey) {
				activeFitKey = nextFitKey;
				const nextLayoutSig = fitPaddingKey(fitPadding);
				const nextBoundsSig = boundsKey(bounds, maxBounds);
				const layoutChanged = activeLayoutSig !== nextLayoutSig || size !== undefined;
				const boundsChanged = activeBoundsSig !== nextBoundsSig;
				if (layoutChanged || boundsChanged) {
					activeLayoutSig = nextLayoutSig;
					activeBoundsSig = nextBoundsSig;
					const viewport = mapViewportOptions(
						bounds,
						fitPadding,
						maxBounds,
						size,
						cameraOwner === 'fit' ? undefined : { center: m.getCenter(), zoom: m.getZoom() },
					)!;
					const appliedKey = viewportKey(viewport);
					if (size) {
						if (cameraOwner === 'fit' || appliedKey !== activeAppliedViewportKey) {
							m.setMaxBounds(null);
							m.setMinZoom(viewport.minZoom!);
							m.setMaxBounds(viewport.maxBounds);
							activeAppliedViewportKey = appliedKey;
						}
					} else if (boundsChanged) {
						m.setMaxBounds(viewport.maxBounds);
						activeAppliedViewportKey = appliedKey;
					}
					if (cameraOwner === 'fit') {
						m.fitBounds(viewport.bounds, { ...viewport.fitBoundsOptions, duration: 0 });
						activeCameraKey = cameraKey(center, zoom);
						return;
					}
				}
			}
			const nextCenter = center;
			const nextZoom = zoom;
			const nextCameraKey = cameraKey(nextCenter, nextZoom);
			if (activeCameraKey === nextCameraKey) return;
			activeCameraKey = nextCameraKey;
			if (cameraOwner === 'fit') m.jumpTo({ center: nextCenter, zoom: nextZoom });
		},
	};
}

export type CameraIntent<Selection> =
	| { kind: 'point'; coord: [number, number]; minZoom: number }
	| { kind: 'selection'; selection: Selection }
	| { kind: 'url' };

/** Retain only the latest intent while the runtime is being replaced. */
function createCameraIntents<Selection>() {
	let pending: CameraIntent<Selection> | null = null;
	return {
		get pending() {
			return pending;
		},
		state(intent: CameraIntent<Selection> | null) {
			pending = intent;
		},
		replay(consume: (intent: Exclude<CameraIntent<Selection>, { kind: 'url' }>) => void) {
			const intent = pending;
			pending = null;
			if (intent && intent.kind !== 'url') consume(intent);
		},
	};
}

export type CameraLifecycle = Pick<
	ReturnType<typeof createMapCamera>,
	'initial' | 'capture' | 'attach' | 'claim' | 'interact' | 'update'
>;
