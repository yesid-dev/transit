import type { Map as MapLibreMap } from 'maplibre-gl';
import { attachCorridorMesh, updateCorridorMeshColours } from './corridorMeshLayer';
import { attachPointColumnMesh, updatePointColumnPaint } from './pointColumnLayer';
import {
	corridorProfiles,
	pointColumns,
	speedExtrusionHeight,
	type CorridorProfile,
	type PointColumn,
} from './recordExtrusions';
import {
	recordRampStep,
	type RecordMapLayer,
	type RecordMark,
	type RecordRampMode,
} from './recordMap';
import { setRecordMeasuredLinesHidden } from './recordMapLayers';
import type { RGB } from './recordWebgl';

export interface RecordMeshPaint {
	readonly ramp: readonly (readonly [number, number, number])[];
	readonly outlineRgb: RGB;
}

export interface RecordMeshSyncInput {
	readonly map: MapLibreMap | null;
	readonly layer: RecordMapLayer;
	readonly marks: readonly RecordMark[];
	readonly mapped: readonly RecordMark[];
	readonly pointLayer: boolean;
	readonly waitLayer: boolean;
	readonly speedLayer: boolean;
	readonly rampMode: RecordRampMode;
	readonly corridorMeshActive: boolean;
	readonly paint: RecordMeshPaint;
}

export interface RecordMeshLifecyclePort {
	readonly corridorProfiles: typeof corridorProfiles;
	readonly pointColumns: typeof pointColumns;
	readonly attachCorridorMesh: typeof attachCorridorMesh;
	readonly updateCorridorMeshColours: typeof updateCorridorMeshColours;
	readonly attachPointColumnMesh: typeof attachPointColumnMesh;
	readonly updatePointColumnPaint: typeof updatePointColumnPaint;
	readonly setRecordMeasuredLinesHidden: typeof setRecordMeasuredLinesHidden;
	readonly scheduleFrame: (callback: () => void) => number;
	readonly cancelFrame: (handle: number) => void;
}

export interface RecordMeshLifecycleOptions {
	readonly onBuildingChange?: (building: boolean) => void;
	readonly port?: Partial<RecordMeshLifecyclePort>;
}

export interface RecordMeshLifecycle {
	readonly hasCorridorMesh: boolean;
	sync(input: RecordMeshSyncInput): void;
	updatePaint(paint: RecordMeshPaint): void;
	dispose(): void;
}

const defaultScheduleFrame = (callback: () => void): number =>
	typeof requestAnimationFrame === 'function'
		? requestAnimationFrame(() => callback())
		: Number(setTimeout(callback, 0));

const defaultCancelFrame = (handle: number): void => {
	if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle);
	else clearTimeout(handle);
};

// WeakMaps keep built 3D geometry alive across 2D/3D toggles for the active marks reference
// while releasing memory automatically as soon as a new Record answer replaces `marks`.
const corridorProfileCache = new WeakMap<readonly RecordMark[], Map<string, CorridorProfile[]>>();
const pointColumnCache = new WeakMap<readonly RecordMark[], Map<string, PointColumn[]>>();

function buildPointColumnColours(
	columns: readonly PointColumn[],
	ramp: RecordMeshPaint['ramp'],
): Map<string, RGB> {
	const colours = new Map<string, RGB>();
	for (let i = 0; i < columns.length; i++) {
		const { id, step } = columns[i]!;
		const [r, g, b] = ramp[step]!;
		colours.set(id, [r / 255, g / 255, b / 255]);
	}
	return colours;
}

function buildCorridorColours(
	marks: readonly RecordMark[],
	ramp: RecordMeshPaint['ramp'],
	rampMode: RecordRampMode,
): Map<string, RGB> {
	const colours = new Map<string, RGB>();
	for (let i = 0; i < marks.length; i++) {
		const { id, value, state } = marks[i]!;
		const step = recordRampStep(state, value, rampMode) ?? 0;
		const [r, g, b] = ramp[step]!;
		colours.set(id, [r / 255, g / 255, b / 255]);
	}
	return colours;
}

/**
 * Owns the full 3D WebGL mesh lifecycle for Record maps: WeakMap geometry caching across
 * 2D/3D toggles, paint-frame yielding before synchronous corridor builds so mobile browsers
 * paint the loading indicator first, cancellation on rapid switches, and in-place theme updates.
 */
export function createRecordMeshLifecycle(
	options: RecordMeshLifecycleOptions = {},
): RecordMeshLifecycle {
	const port: RecordMeshLifecyclePort = {
		corridorProfiles,
		pointColumns,
		attachCorridorMesh,
		updateCorridorMeshColours,
		attachPointColumnMesh,
		updatePointColumnPaint,
		setRecordMeasuredLinesHidden,
		scheduleFrame: defaultScheduleFrame,
		cancelFrame: defaultCancelFrame,
		...options.port,
	};

	let disposed = false;
	let building = false;
	let pendingFrame: number | null = null;
	let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
	let buildToken = 0;

	let activePointKey: string | null = null;
	let activePointMap: MapLibreMap | null = null;
	let activePointColumns: readonly PointColumn[] = [];
	let detachPoint: (() => void) | null = null;

	let activeCorridorKey: string | null = null;
	let activeCorridorMap: MapLibreMap | null = null;
	let activeCorridorMarks: readonly RecordMark[] = [];
	let activeCorridorRampMode: RecordRampMode = false;
	let activeCorridorHasMesh = false;
	let detachCorridor: (() => void) | null = null;
	let failedCorridorKey: string | null = null;
	let failedCorridorMap: MapLibreMap | null = null;
	let failedCorridorMarks: readonly RecordMark[] | null = null;

	function clearFailedCorridor(): void {
		failedCorridorKey = null;
		failedCorridorMap = null;
		failedCorridorMarks = null;
	}

	let latestPaint: RecordMeshPaint | null = null;

	function setBuilding(next: boolean): void {
		if (building === next) return;
		building = next;
		options.onBuildingChange?.(next);
	}

	function cancelPendingBuild(): void {
		buildToken += 1;
		if (pendingFrame !== null) {
			port.cancelFrame(pendingFrame);
			pendingFrame = null;
		}
		if (fallbackTimer !== null) {
			clearTimeout(fallbackTimer);
			fallbackTimer = null;
		}
		setBuilding(false);
	}

	function teardownPoint(): void {
		if (detachPoint) {
			detachPoint();
			detachPoint = null;
		}
		activePointKey = null;
		activePointMap = null;
		activePointColumns = [];
	}

	function teardownCorridor(): void {
		const mapToRestore = activeCorridorMap;
		if (detachCorridor) {
			detachCorridor();
			detachCorridor = null;
		}
		if (mapToRestore && activeCorridorHasMesh) {
			port.setRecordMeasuredLinesHidden?.(mapToRestore, false);
		}
		activeCorridorKey = null;
		activeCorridorMap = null;
		activeCorridorMarks = [];
		activeCorridorHasMesh = false;
	}

	function getCachedPointColumns(
		mapped: readonly RecordMark[],
		waitLayer: boolean,
		rampMode: RecordRampMode,
	): PointColumn[] {
		const kind = waitLayer ? 'waits' : 'stops';
		const key = `${kind}:${String(rampMode)}`;
		let byKey = pointColumnCache.get(mapped);
		let columns = byKey?.get(key);
		if (!columns) {
			columns = port.pointColumns(mapped, kind, rampMode);
			if (!byKey) {
				byKey = new Map();
				pointColumnCache.set(mapped, byKey);
			}
			byKey.set(key, columns);
		}
		return columns;
	}

	function readCachedCorridorProfiles(
		marks: readonly RecordMark[],
		speedLayer: boolean,
		rampMode: RecordRampMode,
	): CorridorProfile[] | undefined {
		const key = `${speedLayer ? 'speed' : 'delay'}:${String(rampMode)}`;
		return corridorProfileCache.get(marks)?.get(key);
	}

	function computeAndCacheCorridorProfiles(
		marks: readonly RecordMark[],
		speedLayer: boolean,
		rampMode: RecordRampMode,
	): CorridorProfile[] {
		const key = `${speedLayer ? 'speed' : 'delay'}:${String(rampMode)}`;
		let byKey = corridorProfileCache.get(marks);
		let profiles = byKey?.get(key);
		if (!profiles) {
			profiles = port.corridorProfiles(marks, {
				...(speedLayer ? { heightValue: (mark) => speedExtrusionHeight(mark.value!) } : {}),
				rampMode,
			});
			if (!byKey) {
				byKey = new Map();
				corridorProfileCache.set(marks, byKey);
			}
			byKey.set(key, profiles);
		}
		return profiles;
	}

	function attachCorridorProfilesNow(
		map: MapLibreMap,
		marks: readonly RecordMark[],
		rampMode: RecordRampMode,
		profiles: readonly CorridorProfile[],
		paint: RecordMeshPaint,
		corridorKey: string,
		token: number,
		clearOnRender: boolean,
	): void {
		if (disposed || token !== buildToken) return;
		teardownCorridor();
		activeCorridorKey = corridorKey;
		activeCorridorMap = map;
		activeCorridorMarks = marks;
		activeCorridorRampMode = rampMode;
		if (!profiles.length) {
			activeCorridorHasMesh = false;
			port.setRecordMeasuredLinesHidden?.(map, false);
			if (clearOnRender) setBuilding(false);
			return;
		}
		const finishRender = () => {
			if (fallbackTimer !== null) {
				clearTimeout(fallbackTimer);
				fallbackTimer = null;
			}
			if (token === buildToken) setBuilding(false);
		};
		activeCorridorHasMesh = true;
		detachCorridor = port.attachCorridorMesh(
			map,
			profiles,
			buildCorridorColours(marks, paint.ramp, rampMode),
			clearOnRender ? { onFirstFrame: finishRender } : undefined,
		);
		port.setRecordMeasuredLinesHidden?.(map, true);
		if (clearOnRender) {
			map.triggerRepaint?.();
			// Headless or WebGL-unavailable contexts never invoke custom-layer render(): clear safely.
			if (typeof map.isStyleLoaded !== 'function') {
				finishRender();
			} else {
				fallbackTimer = setTimeout(finishRender, 600);
			}
		}
	}

	function sync(input: RecordMeshSyncInput): void {
		if (disposed) return;
		latestPaint = input.paint;

		// Point layers (stops / waits) keep instanced columns mounted across 2D and 3D pitch.
		if (!input.map || !input.pointLayer || !input.mapped.length) {
			teardownPoint();
		} else {
			const columns = getCachedPointColumns(input.mapped, input.waitLayer, input.rampMode);
			const nextPointKey = `${input.waitLayer ? 'w' : 's'}:${String(input.rampMode)}:${columns.length}`;
			if (
				activePointMap !== input.map ||
				activePointColumns !== columns ||
				activePointKey !== nextPointKey
			) {
				teardownPoint();
				if (columns.length > 0) {
					activePointMap = input.map;
					activePointColumns = columns;
					activePointKey = nextPointKey;
					detachPoint = port.attachPointColumnMesh(
						input.map,
						columns,
						buildPointColumnColours(columns, input.paint.ramp),
						{
							waits: input.waitLayer,
							outline: input.paint.outlineRgb,
						},
					);
				}
			}
		}

		// Corridor layers (corridors / clear-run / speed) build 3D ribbons on pitch or 3D toggle.
		if (!input.map || input.pointLayer || !input.corridorMeshActive || !input.marks.length) {
			cancelPendingBuild();
			clearFailedCorridor();
			teardownCorridor();
			if (input.map && !input.pointLayer) {
				port.setRecordMeasuredLinesHidden?.(input.map, false);
			}
			return;
		}

		const corridorKey = `${input.layer}:${input.speedLayer ? '1' : '0'}:${String(input.rampMode)}`;
		if (
			(activeCorridorMap === input.map &&
				activeCorridorMarks === input.marks &&
				activeCorridorKey === corridorKey) ||
			(failedCorridorMap === input.map &&
				failedCorridorMarks === input.marks &&
				failedCorridorKey === corridorKey)
		) {
			return;
		}

		clearFailedCorridor();
		cancelPendingBuild();
		const handleCorridorFailure = (
			map: MapLibreMap,
			marks: readonly RecordMark[],
			key: string,
			token: number,
		) => {
			if (token !== buildToken) return;
			teardownCorridor();
			port.setRecordMeasuredLinesHidden?.(map, false);
			failedCorridorMap = map;
			failedCorridorMarks = marks;
			failedCorridorKey = key;
			setBuilding(false);
		};
		const cached = readCachedCorridorProfiles(input.marks, input.speedLayer, input.rampMode);
		if (cached !== undefined) {
			// Cached geometry attaches immediately with zero loading flicker.
			try {
				attachCorridorProfilesNow(
					input.map,
					input.marks,
					input.rampMode,
					cached,
					input.paint,
					corridorKey,
					buildToken,
					false,
				);
			} catch {
				handleCorridorFailure(input.map, input.marks, corridorKey, buildToken);
			}
			return;
		}

		// Uncached 3D corridor build: surface loading state and yield one paint frame first.
		const token = buildToken;
		const { map, marks, speedLayer, rampMode } = input;
		setBuilding(true);
		pendingFrame = port.scheduleFrame(() => {
			pendingFrame = null;
			if (disposed || token !== buildToken) return;
			try {
				const profiles = computeAndCacheCorridorProfiles(marks, speedLayer, rampMode);
				attachCorridorProfilesNow(
					map,
					marks,
					rampMode,
					profiles,
					latestPaint ?? input.paint,
					corridorKey,
					token,
					true,
				);
			} catch {
				handleCorridorFailure(map, marks, corridorKey, token);
			}
		});
	}

	function updatePaint(paint: RecordMeshPaint): void {
		if (disposed) return;
		latestPaint = paint;
		if (activePointMap && activePointColumns.length) {
			port.updatePointColumnPaint(
				activePointMap,
				buildPointColumnColours(activePointColumns, paint.ramp),
				paint.outlineRgb,
			);
		}
		if (activeCorridorMap && activeCorridorHasMesh && activeCorridorMarks.length) {
			port.updateCorridorMeshColours(
				activeCorridorMap,
				buildCorridorColours(activeCorridorMarks, paint.ramp, activeCorridorRampMode),
			);
		}
	}

	function dispose(): void {
		disposed = true;
		cancelPendingBuild();
		teardownPoint();
		teardownCorridor();
	}

	return {
		get hasCorridorMesh() {
			return activeCorridorHasMesh;
		},
		sync,
		updatePaint,
		dispose,
	};
}
