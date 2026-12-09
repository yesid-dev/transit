import type {
	ExpressionSpecification,
	LineLayerSpecification,
	Map as MapLibreMap,
	MapMouseEvent,
} from 'maplibre-gl';
import { recordCorridorWidths, recordStopRadii, recordUnmeasuredLine } from './recordMarkSizes';
import type { RecordFeatures } from './recordMap';
import { MAP_RECORD_STATE } from './recordMapAnswer';
import {
	clearHiddenMeasuredLines,
	clearRecordMapPaint,
	getHiddenMeasuredLines,
	getRecordMapPaint,
	pickRecordMesh,
	POINT_COLUMN_LAYER_ID,
	RECORD_CORRIDOR_DETAIL_LAYER,
	RECORD_CORRIDOR_DETAIL_SOURCE,
	setHiddenMeasuredLines,
	setRecordMapPaint,
	type RecordMapPaintPalette,
} from './recordLayerIds';

export { RECORD_CORRIDOR_DETAIL_LAYER, RECORD_CORRIDOR_DETAIL_SOURCE };
export type { RecordMapPaintPalette };

const sourceId = 'record-map';
const pointsId = 'record-map-stops';
const pointDetailId = 'record-map-stop-centres';
const outlineId = 'record-map-corridor-outline';
const approximateId = 'record-map-approximate-path';
const segmentIds = [
	'record-map-no-data',
	'record-map-too-few',
	'record-map-no-live',
	'record-map-measured',
];
const allIds = [pointDetailId, pointsId, ...segmentIds];
const detailSegmentIds = segmentIds.map((id) => `${id}-detail`);
const recordOrder: ExpressionSpecification = [
	'+',
	['*', ['get', 'state'], 5],
	['coalesce', ['get', 'step'], 0],
];

const measured: ExpressionSpecification = ['==', ['get', 'state'], MAP_RECORD_STATE.measured];

function measuredLineFilter(hideShapedMeasuredLines: boolean): ExpressionSpecification {
	return hideShapedMeasuredLines
		? [
				'all',
				['==', ['geometry-type'], 'LineString'],
				['==', ['get', 'state'], MAP_RECORD_STATE.measured],
				['==', ['get', 'approximate'], true],
			]
		: [
				'all',
				['==', ['geometry-type'], 'LineString'],
				['==', ['get', 'state'], MAP_RECORD_STATE.measured],
			];
}

/** Toggle shaped 2D measured lines in-place so 3D transitions never tear down GeoJSON sources. */
export function setRecordMeasuredLinesHidden(map: MapLibreMap, hide: boolean): void {
	setHiddenMeasuredLines(map, hide);
	if (typeof map.setFilter !== 'function') return;
	const filter = measuredLineFilter(hide);
	for (const id of [
		'record-map-measured',
		outlineId,
		RECORD_CORRIDOR_DETAIL_LAYER,
		`${outlineId}-detail`,
	]) {
		if (map.getLayer(id)) map.setFilter(id, filter);
	}
}

function stepColourExpression(css: readonly string[], mutedInk: string): ExpressionSpecification {
	return [
		'match',
		['coalesce', ['get', 'step'], -1],
		0,
		css[0] ?? mutedInk,
		1,
		css[1] ?? mutedInk,
		2,
		css[2] ?? mutedInk,
		3,
		css[3] ?? mutedInk,
		4,
		css[4] ?? mutedInk,
		mutedInk,
	];
}

/** Retint 2D Record layers in-place on theme changes without rebuilding or re-uploading GeoJSON. */
export function updateRecordMapPaint(map: MapLibreMap, paint: RecordMapPaintPalette): void {
	setRecordMapPaint(map, paint);
	if (typeof map.setPaintProperty !== 'function') return;
	const colourExpr = stepColourExpression(paint.css, paint.mutedInk);
	for (const id of [...segmentIds, ...detailSegmentIds]) {
		if (map.getLayer(id)) map.setPaintProperty(id, 'line-color', colourExpr);
	}
	for (const id of [outlineId, `${outlineId}-detail`, approximateId, `${approximateId}-detail`]) {
		if (map.getLayer(id)) map.setPaintProperty(id, 'line-color', paint.outline);
	}
	if (map.getLayer(pointsId)) {
		map.setPaintProperty(pointsId, 'circle-color', colourExpr);
		map.setPaintProperty(pointsId, 'circle-stroke-color', [
			'match',
			['get', 'state'],
			MAP_RECORD_STATE.measured,
			paint.outline,
			paint.mutedInk,
		]);
	}
	if (map.getLayer(pointDetailId)) {
		map.setPaintProperty(pointDetailId, 'circle-color', paint.mutedInk);
	}
}

function rampSize(
	[first, second, third, fourth, fifth]: readonly [number, number, number, number, number],
	extra = 0,
): ExpressionSpecification {
	return [
		'match',
		['get', 'step'],
		0,
		first + extra,
		1,
		second + extra,
		2,
		third + extra,
		3,
		fourth + extra,
		fifth + extra,
	];
}

function corridorWidth(network: boolean, extra = 0): ExpressionSpecification {
	return network
		? [
				'interpolate',
				['linear'],
				['zoom'],
				6,
				rampSize(recordCorridorWidths.network, extra),
				16,
				rampSize(recordCorridorWidths.detail, extra),
			]
		: rampSize(recordCorridorWidths.detail, extra);
}

export interface RecordHoverHit {
	id: string;
	point: { x: number; y: number };
	pinned?: boolean;
}

export function attachRecordMap(
	map: MapLibreMap,
	features: RecordFeatures,
	onpick: (id: string) => void,
	{
		network,
		waits,
		outline,
		paint,
		corridorOverview,
		hideMeasuredPoints = false,
		hideShapedMeasuredLines = false,
		pinOnClick,
		pinnedId: readPinnedId,
		onhover,
		onclearpick,
	}: {
		network: boolean;
		waits: boolean;
		outline: string;
		/** Optional palette enabling in-place step-driven theme retinting via `updateRecordMapPaint`. */
		paint?: RecordMapPaintPalette;
		corridorOverview?: boolean;
		/** Exclude measured points when owned by the unified 3D column layer. */
		hideMeasuredPoints?: boolean;
		/** Exclude shaped measured lines when owned by the 3D mesh. */
		hideShapedMeasuredLines?: boolean;
		/** When true (e.g. narrow mobile viewport), clicking a feature pins its hover peek too. */
		pinOnClick?: () => boolean;
		/** Live pinned feature id owned by the host, so external dismissals stay in sync. */
		pinnedId?: () => string | null;
		onhover?: (hit: RecordHoverHit | null) => void;
		onclearpick?: () => void;
	},
) {
	setHiddenMeasuredLines(map, hideShapedMeasuredLines);
	if (paint) setRecordMapPaint(map, paint);
	else clearRecordMapPaint(map);
	// Omit measured Point features from MapLibre's GeoJSON worker when drawn by the 3D column layer.
	const visibleFeatures = hideMeasuredPoints
		? features.features.filter(
				(feature) =>
					feature.geometry.type !== 'Point' ||
					feature.properties.state !== MAP_RECORD_STATE.measured,
			)
		: features.features;
	const overview = corridorOverview
		? { ...features, features: visibleFeatures.filter(({ properties }) => properties.overview) }
		: visibleFeatures === features.features
			? features
			: { ...features, features: visibleFeatures };
	const activePaint = () => getRecordMapPaint(map);
	function drawLineLayers(source: string, detail = false) {
		const suffix = detail ? '-detail' : '';
		const before = detail ? segmentIds[0] : undefined;
		const hideMeasured = getHiddenMeasuredLines(map) ?? hideShapedMeasuredLines;
		const palette = activePaint();
		const lineColour: ExpressionSpecification = palette
			? stepColourExpression(palette.css, palette.mutedInk)
			: ['get', 'colour'];
		const lineOutline = palette?.outline ?? outline;
		for (const [state, id] of segmentIds.entries()) {
			const dash = recordUnmeasuredLine.dashes[state];
			const lineFilter: ExpressionSpecification =
				state === MAP_RECORD_STATE.measured
					? measuredLineFilter(hideMeasured)
					: ['all', ['==', ['geometry-type'], 'LineString'], ['==', ['get', 'state'], state]];
			const layer: LineLayerSpecification = {
				id: id + suffix,
				type: 'line',
				source,
				filter: lineFilter,
				layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': recordOrder },
				paint: {
					'line-color': lineColour,
					'line-opacity': 1,
					'line-width': dash
						? ['interpolate', ['linear'], ['zoom'], 6, 2.5, 16, recordUnmeasuredLine.width]
						: corridorWidth(network),
					'line-offset': network
						? ['interpolate', ['linear'], ['zoom'], 12, 0, 15, 3, 16, 5]
						: ['get', 'offset'],
					...(dash ? { 'line-dasharray': [...dash] } : {}),
				},
			};
			if (!dash) {
				map.addLayer(
					{
						...layer,
						id: outlineId + suffix,
						paint: {
							...layer.paint,
							'line-color': lineOutline,
							'line-width': corridorWidth(network, 2),
						},
					},
					before,
				);
			}
			map.addLayer(layer, before);
		}
		map.addLayer(
			{
				id: approximateId + suffix,
				type: 'line',
				source,
				filter: ['==', ['get', 'approximate'], true],
				paint: {
					'line-color': lineOutline,
					'line-opacity': 1,
					'line-width': 1.5,
					'line-offset': network
						? ['interpolate', ['linear'], ['zoom'], 12, 5, 15, 8, 16, 10]
						: ['+', ['get', 'offset'], 5],
					'line-dasharray': [1, 3],
				},
			},
			before,
		);
	}
	function drawCorridorDetail() {
		if (
			!corridorOverview ||
			!map.getSource(sourceId) ||
			!map.isSourceLoaded(sourceId) ||
			map.getSource(RECORD_CORRIDOR_DETAIL_SOURCE)
		)
			return;
		// The worst corridors have painted on frame 1. Attach the rest immediately at full colour for every zoom.
		map.addSource(RECORD_CORRIDOR_DETAIL_SOURCE, {
			type: 'geojson',
			data: {
				...features,
				features: visibleFeatures.filter(({ properties }) => !properties.overview),
			},
		});
		drawLineLayers(RECORD_CORRIDOR_DETAIL_SOURCE, true);
	}
	function draw() {
		if (map.getSource(sourceId)) return;
		const beforeColumns = map.getLayer(POINT_COLUMN_LAYER_ID) ? POINT_COLUMN_LAYER_ID : undefined;
		const palette = activePaint();
		const circleColour: ExpressionSpecification = palette
			? stepColourExpression(palette.css, palette.mutedInk)
			: ['get', 'colour'];
		const circleOutline = palette?.outline ?? outline;
		const circleMuted: string | ExpressionSpecification = palette
			? palette.mutedInk
			: ['get', 'colour'];
		map.addSource(sourceId, { type: 'geojson', data: overview });
		drawLineLayers(sourceId);
		map.addLayer(
			{
				id: pointsId,
				type: 'circle',
				source: sourceId,
				filter: hideMeasuredPoints
					? [
							'all',
							['==', ['geometry-type'], 'Point'],
							['!=', ['get', 'state'], MAP_RECORD_STATE.measured],
						]
					: ['==', ['geometry-type'], 'Point'],
				layout: { 'circle-sort-key': recordOrder },
				paint: {
					'circle-radius': waits
						? [
								'interpolate',
								['linear'],
								['zoom'],
								9,
								['case', measured, rampSize(recordStopRadii.waitsNetwork), 3.75],
								15,
								['case', measured, rampSize(recordStopRadii.detail), 5],
							]
						: [
								'interpolate',
								['linear'],
								['zoom'],
								// Under zoom 11 thousands of stops share the screen: small dots, no ring.
								10,
								['case', measured, rampSize(recordStopRadii.overview), 1.5],
								12,
								['case', measured, rampSize(recordStopRadii.network), 3.75],
								15,
								['case', measured, rampSize(recordStopRadii.detail), 5],
							],
					'circle-color': circleColour,
					'circle-opacity': [
						'match',
						['get', 'state'],
						MAP_RECORD_STATE.notMeasured,
						0,
						MAP_RECORD_STATE.noLiveData,
						0,
						1,
					],
					'circle-stroke-color': [
						'match',
						['get', 'state'],
						MAP_RECORD_STATE.measured,
						circleOutline,
						circleMuted,
					],
					'circle-stroke-width': [
						'interpolate',
						['linear'],
						['zoom'],
						10,
						[
							'match',
							['get', 'state'],
							MAP_RECORD_STATE.tooFew,
							0,
							MAP_RECORD_STATE.measured,
							0,
							0.75,
						],
						12,
						[
							'match',
							['get', 'state'],
							MAP_RECORD_STATE.tooFew,
							0,
							MAP_RECORD_STATE.measured,
							waits ? 0.65 : 1,
							1.5,
						],
					],
				},
			},
			beforeColumns,
		);
		map.addLayer(
			{
				id: pointDetailId,
				type: 'circle',
				source: sourceId,
				filter: [
					'all',
					['==', ['geometry-type'], 'Point'],
					['==', ['get', 'state'], MAP_RECORD_STATE.noLiveData],
				],
				paint: {
					'circle-color': circleMuted,
					'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 1.5, 15, 2.25],
				},
			},
			beforeColumns,
		);
	}
	function hitIdAt(point: { x: number; y: number }, radius = 5): string | undefined {
		const raised = pickRecordMesh(map, point, radius);
		if (raised !== undefined) return raised;
		const candidates = [...allIds, ...detailSegmentIds];
		const layers = candidates.filter((id) => map.getLayer(id));
		if (!layers.length) return undefined;
		const { x, y } = point;
		const options = { layers };
		const exact = network ? map.queryRenderedFeatures([x, y], options)[0] : undefined;
		const hit =
			exact ??
			map.queryRenderedFeatures(
				[
					[x - radius, y - radius],
					[x + radius, y + radius],
				],
				options,
			)[0];
		const id: unknown = hit?.properties?.id;
		return typeof id === 'string' ? id : undefined;
	}
	let touchPointer = false;
	let localPinnedId: string | null = null;
	let dismissedPinnedId: string | null = null;
	let hoverFrame: number | null = null;
	let pendingHoverPoint: { x: number; y: number } | null = null;
	const currentPinnedId = () => (readPinnedId ? readPinnedId() : localPinnedId);
	const canvas = map.getCanvas?.();
	function setCursor(active: boolean) {
		if (canvas) canvas.style.cursor = active ? 'pointer' : '';
	}
	function cancelPendingHover() {
		pendingHoverPoint = null;
		if (hoverFrame !== null) {
			if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(hoverFrame);
			hoverFrame = null;
		}
	}
	function flushHover() {
		hoverFrame = null;
		const point = pendingHoverPoint;
		pendingHoverPoint = null;
		if (!point || touchPointer || currentPinnedId() !== null) return;
		const id = hitIdAt(point);
		setCursor(id !== undefined);
		localPinnedId = null;
		onhover?.(id !== undefined ? { id, point } : null);
	}
	function clearHover() {
		cancelPendingHover();
		localPinnedId = null;
		setCursor(false);
		onhover?.(null);
	}
	function onCanvasLeave() {
		// Touch taps on a pinned overlay trigger a synthetic mouseleave on the canvas before click;
		// keep the pinned card mounted so its links and Details button receive the click.
		if (currentPinnedId() !== null) {
			cancelPendingHover();
			setCursor(false);
			return;
		}
		clearHover();
	}
	function onMoveStart() {
		dismissedPinnedId = null;
		clearHover();
	}
	function onPointerType(event: PointerEvent) {
		touchPointer = event.pointerType === 'touch' || event.pointerType === 'pen';
		if (touchPointer) {
			if (event.type === 'pointerdown') {
				dismissedPinnedId = currentPinnedId();
			}
			clearHover();
		} else if (event.type === 'pointerdown') {
			dismissedPinnedId = null;
		}
	}
	function pick(event: MapMouseEvent) {
		const original = event.originalEvent as Partial<PointerEvent> | undefined;
		const rawType = typeof original?.pointerType === 'string' ? original.pointerType : '';
		const isTouch =
			rawType === 'touch' || rawType === 'pen' || (rawType !== 'mouse' && touchPointer);
		const shouldPin = isTouch || Boolean(pinOnClick?.());
		const id = hitIdAt(event.point, isTouch ? 12 : 5);
		const previousPinned = dismissedPinnedId;
		const activePinned = currentPinnedId();
		dismissedPinnedId = null;
		if (id === undefined) {
			if (shouldPin || activePinned !== null) clearHover();
			onclearpick?.();
			return;
		}
		if (shouldPin && (previousPinned === id || activePinned === id)) {
			clearHover();
			return;
		}
		onpick(id);
		if (shouldPin) {
			localPinnedId = id;
			onhover?.({ id, point: { x: event.point.x, y: event.point.y }, pinned: true });
		}
	}
	function hover(event: MapMouseEvent) {
		if (touchPointer || currentPinnedId() !== null) return;
		pendingHoverPoint = { x: event.point.x, y: event.point.y };
		if (typeof requestAnimationFrame !== 'function') {
			flushHover();
			return;
		}
		if (hoverFrame === null) hoverFrame = requestAnimationFrame(flushHover);
	}
	if (map.isStyleLoaded()) draw();
	map.on('style.load', draw);
	map.on('idle', draw);
	if (corridorOverview) map.on('idle', drawCorridorDetail);
	map.on('click', pick);
	map.on('mousemove', hover);
	map.on('dragstart', onMoveStart);
	map.on('movestart', onMoveStart);
	canvas?.addEventListener('pointerdown', onPointerType, { passive: true });
	canvas?.addEventListener('pointermove', onPointerType, { passive: true });
	canvas?.addEventListener('mouseleave', onCanvasLeave);
	return () => {
		map.off('style.load', draw);
		map.off('idle', draw);
		map.off('idle', drawCorridorDetail);
		map.off('click', pick);
		map.off('mousemove', hover);
		map.off('dragstart', onMoveStart);
		map.off('movestart', onMoveStart);
		canvas?.removeEventListener('pointerdown', onPointerType);
		canvas?.removeEventListener('pointermove', onPointerType);
		canvas?.removeEventListener('mouseleave', onCanvasLeave);
		clearHover();
		clearHiddenMeasuredLines(map);
		clearRecordMapPaint(map);
		for (const id of [
			...allIds,
			...detailSegmentIds,
			outlineId,
			approximateId,
			`${outlineId}-detail`,
			`${approximateId}-detail`,
		])
			if (map.getLayer(id)) map.removeLayer(id);
		for (const id of [sourceId, RECORD_CORRIDOR_DETAIL_SOURCE])
			if (map.getSource(id)) map.removeSource(id);
	};
}
