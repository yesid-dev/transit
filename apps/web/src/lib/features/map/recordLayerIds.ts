import type { Map as MapLibreMap } from 'maplibre-gl';
import type { MAP_RECORD_STATE } from './recordMapAnswer';
import type { RGB, ScreenPoint } from './recordWebgl';

export const POINT_COLUMN_LAYER_ID = 'record-map-point-columns';
export const RECORD_CORRIDOR_DETAIL_SOURCE = 'record-map-corridor-detail';
export const RECORD_CORRIDOR_DETAIL_LAYER = 'record-map-measured-detail';

export interface RecordHeightSample {
	height: number;
	fraction: number;
}

export interface RecordColumnRenderMark {
	id: string;
	state: typeof MAP_RECORD_STATE.measured;
	step: 0 | 1 | 2 | 3 | 4;
	size: number;
}

export interface RecordCorridorSurface {
	readonly heights: () => RecordHeightSample[];
	readonly pick: (point: ScreenPoint, minHitRadiusPx?: number) => string | undefined;
}

export interface RecordPointColumnSurface {
	readonly heights: () => RecordHeightSample[];
	readonly marks: () => RecordColumnRenderMark[];
	readonly pick: (point: ScreenPoint, minHitRadiusPx?: number) => string | undefined;
	readonly updatePaint: (colours: ReadonlyMap<string, RGB>, outline: RGB) => void;
}

export interface RecordMapPaintPalette {
	readonly css: readonly string[];
	readonly mutedInk: string;
	readonly outline: string;
}

interface RecordSurfaceRegistry {
	corridor?: RecordCorridorSurface;
	corridorColourUpdater?: (colours: ReadonlyMap<string, RGB>) => void;
	columns?: RecordPointColumnSurface;
	hiddenMeasuredLines?: boolean;
	mapPaint?: RecordMapPaintPalette;
}

// Single per-map registry for all active Record 2D/3D surfaces, avoiding cross-layer imports
// and parallel WeakMaps across corridor, column, and 2D GeoJSON layers.
const surfaces = new WeakMap<MapLibreMap, RecordSurfaceRegistry>();

function ensureSurface(map: MapLibreMap): RecordSurfaceRegistry {
	let entry = surfaces.get(map);
	if (!entry) {
		entry = {};
		surfaces.set(map, entry);
	}
	return entry;
}

function pruneSurface(map: MapLibreMap, entry: RecordSurfaceRegistry): void {
	if (
		entry.corridor === undefined &&
		entry.corridorColourUpdater === undefined &&
		entry.columns === undefined &&
		entry.hiddenMeasuredLines === undefined &&
		entry.mapPaint === undefined
	) {
		surfaces.delete(map);
	}
}

export function getCorridorSurface(map: MapLibreMap): RecordCorridorSurface | undefined {
	return surfaces.get(map)?.corridor;
}

export function setCorridorSurface(map: MapLibreMap, surface: RecordCorridorSurface): void {
	ensureSurface(map).corridor = surface;
}

export function clearCorridorSurface(map: MapLibreMap, expected?: RecordCorridorSurface): void {
	const entry = surfaces.get(map);
	if (!entry || (expected && entry.corridor !== expected)) return;
	entry.corridor = undefined;
	pruneSurface(map, entry);
}

export function setCorridorColourUpdater(
	map: MapLibreMap,
	updater: (colours: ReadonlyMap<string, RGB>) => void,
): void {
	ensureSurface(map).corridorColourUpdater = updater;
}

export function clearCorridorColourUpdater(
	map: MapLibreMap,
	expected: (colours: ReadonlyMap<string, RGB>) => void,
): void {
	const entry = surfaces.get(map);
	if (!entry || entry.corridorColourUpdater !== expected) return;
	entry.corridorColourUpdater = undefined;
	pruneSurface(map, entry);
}

export function updateRegisteredCorridorColours(
	map: MapLibreMap,
	colours: ReadonlyMap<string, RGB>,
): boolean {
	const update = surfaces.get(map)?.corridorColourUpdater;
	if (!update) return false;
	update(colours);
	return true;
}

export function getPointColumnSurface(map: MapLibreMap): RecordPointColumnSurface | undefined {
	return surfaces.get(map)?.columns;
}

export function setPointColumnSurface(map: MapLibreMap, surface: RecordPointColumnSurface): void {
	ensureSurface(map).columns = surface;
}

export function clearPointColumnSurface(
	map: MapLibreMap,
	expected: RecordPointColumnSurface,
): void {
	const entry = surfaces.get(map);
	if (!entry || entry.columns !== expected) return;
	entry.columns = undefined;
	pruneSurface(map, entry);
}

export function getHiddenMeasuredLines(map: MapLibreMap): boolean | undefined {
	return surfaces.get(map)?.hiddenMeasuredLines;
}

export function setHiddenMeasuredLines(map: MapLibreMap, hidden: boolean): void {
	ensureSurface(map).hiddenMeasuredLines = hidden;
}

export function clearHiddenMeasuredLines(map: MapLibreMap): void {
	const entry = surfaces.get(map);
	if (!entry) return;
	entry.hiddenMeasuredLines = undefined;
	pruneSurface(map, entry);
}

export function getRecordMapPaint(map: MapLibreMap): RecordMapPaintPalette | undefined {
	return surfaces.get(map)?.mapPaint;
}

export function setRecordMapPaint(map: MapLibreMap, paint: RecordMapPaintPalette): void {
	ensureSurface(map).mapPaint = paint;
}

export function clearRecordMapPaint(map: MapLibreMap): void {
	const entry = surfaces.get(map);
	if (!entry) return;
	entry.mapPaint = undefined;
	pruneSurface(map, entry);
}

export function pickRecordMesh(
	map: MapLibreMap,
	point: ScreenPoint,
	minHitRadiusPx?: number,
): string | undefined {
	const entry = surfaces.get(map);
	if (!entry) return undefined;
	return entry.columns?.pick(point, minHitRadiusPx) ?? entry.corridor?.pick(point, minHitRadiusPx);
}

export function readRenderedRecordHeights(map: MapLibreMap): RecordHeightSample[] {
	const entry = surfaces.get(map);
	if (!entry) return [];
	if (entry.corridor) return entry.corridor.heights();
	return entry.columns?.heights() ?? [];
}

export function readRenderedPointColumnMarks(map: MapLibreMap): RecordColumnRenderMark[] {
	return surfaces.get(map)?.columns?.marks() ?? [];
}
