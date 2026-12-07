import type {
	CircleLayerSpecification,
	ExpressionSpecification,
	GeoJSONSource,
	Map as MapLibreMap,
	SymbolLayerSpecification,
} from 'maplibre-gl';
import type { StopIndexEntry } from '#lib/schemas/index.ts';
import { visibleEntityKinds, type FilterState } from '#lib/filters/index.ts';
import { resolveColor, STOP_ICON } from './vehicleSprites';

export const STOPS_SOURCE = 'stops';
export const STOP_HIGHLIGHT_LAYER = 'stop-highlight';
export const STOPS_LAYER = 'stops';

type GeoJsonData = Parameters<GeoJSONSource['setData']>[0];

interface StopFeature {
	type: 'Feature';
	geometry: { type: 'Point'; coordinates: [number, number] };
	properties: { id: string; selected: number; upcoming?: true };
}
interface StopFC {
	type: 'FeatureCollection';
	features: StopFeature[];
}
const EMPTY_FC: StopFC = { type: 'FeatureCollection', features: [] };

function matchesAlertFilter(
	stop: StopIndexEntry,
	filter: FilterState | undefined,
	alertStopIds: ReadonlySet<string>,
): boolean {
	if (!filter?.alerts || filter.alerts.length === 0) return true;
	return alertStopIds.has(stop.id);
}

function matchesStopFilter(stop: StopIndexEntry, filter: FilterState | undefined): boolean {
	return !filter || filter.stops.size === 0 || filter.stops.has(stop.id);
}

export function toStopFeatures(
	stops: readonly StopIndexEntry[],
	filter?: FilterState,
	alertStopIds: ReadonlySet<string> = new Set(),
	selectedStopId: string | null = null,
	upcomingStops?: ReadonlySet<string>,
): StopFC {
	const visibleStops = visibleEntityKinds(filter).includes('stop')
		? stops.filter(
				(stop) => matchesAlertFilter(stop, filter, alertStopIds) && matchesStopFilter(stop, filter),
			)
		: [];
	return {
		type: 'FeatureCollection',
		features: visibleStops.map((s) => ({
			type: 'Feature',
			geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
			properties: {
				id: s.id,
				selected: selectedStopId === s.id || (filter?.stops.has(s.id) ?? false) ? 1 : 0,
				...(upcomingStops?.has(s.id) ? { upcoming: true } : {}),
			},
		})),
	};
}

export function addStopsSource(map: MapLibreMap): void {
	if (map.getSource(STOPS_SOURCE)) return;
	map.addSource(STOPS_SOURCE, { type: 'geojson', data: EMPTY_FC, promoteId: 'id' });
}

const FEATURE_HOVERED: ExpressionSpecification = ['boolean', ['feature-state', 'hovered'], false];
const FEATURE_SELECTED: ExpressionSpecification = [
	'any',
	['boolean', ['feature-state', 'selected'], false],
	['==', ['get', 'upcoming'], true],
];

export const STOP_HIGHLIGHT_STYLE = Object.freeze({
	casingToken: 'var(--background)',
	ringToken: 'var(--primary)',
	hoverStrokeWidth: 2.25,
	selectedStrokeWidth: 1.75,
	hoverOpacity: 1,
	selectedOpacity: 0.92,
});

const STOP_HIGHLIGHT_RADIUS: ExpressionSpecification = [
	'interpolate',
	['linear'],
	['zoom'],
	4,
	['case', FEATURE_HOVERED, 6, FEATURE_SELECTED, 5, 0],
	8,
	['case', FEATURE_HOVERED, 8, FEATURE_SELECTED, 6, 0],
	12,
	['case', FEATURE_HOVERED, 13, FEATURE_SELECTED, 10, 0],
	16,
	['case', FEATURE_HOVERED, 18, FEATURE_SELECTED, 14, 0],
];

const stopOpacity = (base: number): ExpressionSpecification => [
	'case',
	FEATURE_HOVERED,
	1,
	FEATURE_SELECTED,
	0.95,
	['==', ['get', 'selected'], 1],
	0.95,
	base,
];

function retintStopHighlight(map: MapLibreMap): void {
	map.setPaintProperty(
		STOP_HIGHLIGHT_LAYER,
		'circle-color',
		resolveColor(STOP_HIGHLIGHT_STYLE.casingToken, 'rgb(20, 20, 20)'),
	);
	map.setPaintProperty(
		STOP_HIGHLIGHT_LAYER,
		'circle-stroke-color',
		resolveColor(STOP_HIGHLIGHT_STYLE.ringToken, 'rgb(255, 95, 87)'),
	);
}

function addStopHighlightLayer(map: MapLibreMap): void {
	if (map.getLayer(STOP_HIGHLIGHT_LAYER)) {
		retintStopHighlight(map);
		return;
	}
	const casing = resolveColor(STOP_HIGHLIGHT_STYLE.casingToken, 'rgb(20, 20, 20)');
	const ring = resolveColor(STOP_HIGHLIGHT_STYLE.ringToken, 'rgb(255, 95, 87)');
	const highlightLayer: CircleLayerSpecification = {
		id: STOP_HIGHLIGHT_LAYER,
		type: 'circle',
		source: STOPS_SOURCE,
		paint: {
			'circle-radius': STOP_HIGHLIGHT_RADIUS,
			'circle-color': casing,
			'circle-stroke-color': ring,
			'circle-stroke-width': [
				'case',
				FEATURE_HOVERED,
				STOP_HIGHLIGHT_STYLE.hoverStrokeWidth,
				FEATURE_SELECTED,
				STOP_HIGHLIGHT_STYLE.selectedStrokeWidth,
				0,
			],
			'circle-opacity': [
				'case',
				FEATURE_HOVERED,
				STOP_HIGHLIGHT_STYLE.hoverOpacity,
				FEATURE_SELECTED,
				STOP_HIGHLIGHT_STYLE.selectedOpacity,
				0,
			],
		},
	};
	map.addLayer(highlightLayer, map.getLayer(STOPS_LAYER) ? STOPS_LAYER : undefined);
}

export function addStopsLayer(map: MapLibreMap): void {
	addStopHighlightLayer(map);
	if (map.getLayer(STOPS_LAYER)) return;
	const stopsLayer: SymbolLayerSpecification = {
		id: STOPS_LAYER,
		type: 'symbol',
		source: STOPS_SOURCE,
		layout: {
			'icon-image': STOP_ICON,
			'icon-size': [
				'interpolate',
				['linear'],
				['zoom'],
				4,
				0.12,
				8,
				0.16,
				10,
				0.21,
				11,
				0.26,
				12,
				0.36,
				13,
				0.46,
				16,
				0.76,
			],
			'icon-allow-overlap': true,
			'icon-ignore-placement': true,
		},
		paint: {
			'icon-opacity': [
				'interpolate',
				['linear'],
				['zoom'],
				4,
				stopOpacity(0.28),
				8,
				stopOpacity(0.34),
				10,
				stopOpacity(0.42),
				11,
				stopOpacity(0.5),
				12,
				stopOpacity(0.6),
				13,
				stopOpacity(0.72),
				16,
				stopOpacity(0.85),
			],
		},
	};
	map.addLayer(stopsLayer);
}

export function setStops(
	map: MapLibreMap,
	stops: readonly StopIndexEntry[],
	filter?: FilterState,
	alertStopIds?: ReadonlySet<string>,
	selectedStopId?: string | null,
	upcomingStops?: ReadonlySet<string>,
): void {
	const src = map.getSource(STOPS_SOURCE) as GeoJSONSource | undefined;
	src?.setData(
		toStopFeatures(stops, filter, alertStopIds, selectedStopId, upcomingStops) as GeoJsonData,
	);
}
