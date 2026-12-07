import type { Map as MapLibreMap } from 'maplibre-gl';
import type { MAP_RECORD_STATE } from './recordMapAnswer';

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

const corridorHeightReaders = new WeakMap<MapLibreMap, () => RecordHeightSample[]>();
const columnHeightReaders = new WeakMap<MapLibreMap, () => RecordHeightSample[]>();
const columnMarkReaders = new WeakMap<MapLibreMap, () => RecordColumnRenderMark[]>();

export function registerCorridorHeightReader(
	map: MapLibreMap,
	reader: (() => RecordHeightSample[]) | null,
): void {
	if (reader) corridorHeightReaders.set(map, reader);
	else corridorHeightReaders.delete(map);
}

export function registerPointColumnReaders(
	map: MapLibreMap,
	readers: {
		heights: () => RecordHeightSample[];
		marks: () => RecordColumnRenderMark[];
	} | null,
): void {
	if (readers) {
		columnHeightReaders.set(map, readers.heights);
		columnMarkReaders.set(map, readers.marks);
	} else {
		columnHeightReaders.delete(map);
		columnMarkReaders.delete(map);
	}
}

export function readRenderedRecordHeights(map: MapLibreMap): RecordHeightSample[] {
	const corridors = corridorHeightReaders.get(map);
	if (corridors) return corridors();
	return columnHeightReaders.get(map)?.() ?? [];
}

export function readRenderedPointColumnMarks(map: MapLibreMap): RecordColumnRenderMark[] {
	return columnMarkReaders.get(map)?.() ?? [];
}
