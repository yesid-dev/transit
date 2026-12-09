import type { Map as MapLibreMap } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
import type { RecordMark } from './recordMap';
import { createRecordMeshLifecycle, type RecordMeshPaint } from './recordMeshLifecycle';

const paint: RecordMeshPaint = {
	ramp: [
		[10, 20, 30],
		[40, 50, 60],
		[70, 80, 90],
		[100, 110, 120],
		[130, 140, 150],
	],
	outlineRgb: [0.1, 0.2, 0.3],
};

function makeCorridorMarks(): RecordMark[] {
	return [
		{
			id: 'ab',
			name: 'Alpha -> Bravo',
			fromStop: 'a',
			toStop: 'b',
			direction: 0,
			lines: ['1'],
			value: 45,
			sample: 20,
			state: 3,
			geometry: {
				type: 'LineString',
				coordinates: [
					[-73.6, 45.5],
					[-73.58, 45.5],
				],
			},
		},
	];
}

function makeMockMap(): MapLibreMap {
	return {
		isStyleLoaded: () => true,
		triggerRepaint: vi.fn(),
	} as unknown as MapLibreMap;
}

describe('createRecordMeshLifecycle', () => {
	it('yields a paint frame before building uncached 3D corridors, clears on first frame, and caches across 3D toggles', () => {
		const frames: Array<() => void> = [];
		const buildingHistory: boolean[] = [];
		let firstFrameCallback: (() => void) | undefined;
		const detach = vi.fn();
		const computeProfiles = vi
			.fn()
			.mockReturnValue([
				{ id: 'ab', step: 2, maxHeight: 45, stations: [], startJoined: false, endJoined: false },
			]);
		const attachCorridor = vi.fn((_map, _profiles, _colours, opts) => {
			firstFrameCallback = opts?.onFirstFrame;
			return detach;
		});
		const setLinesHidden = vi.fn();

		const lifecycle = createRecordMeshLifecycle({
			onBuildingChange: (state) => buildingHistory.push(state),
			port: {
				corridorProfiles: computeProfiles,
				attachCorridorMesh: attachCorridor,
				setRecordMeasuredLinesHidden: setLinesHidden,
				scheduleFrame: (cb) => frames.push(cb),
				cancelFrame: vi.fn(),
			},
		});

		const map = makeMockMap();
		const marks = makeCorridorMarks();

		// Activate 3D on uncached marks: signals building immediately and defers geometry build.
		lifecycle.sync({
			map,
			layer: 'corridors',
			marks,
			mapped: marks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: false,
			rampMode: false,
			corridorMeshActive: true,
			paint,
		});
		expect(buildingHistory).toEqual([true]);
		expect(computeProfiles).not.toHaveBeenCalled();
		expect(attachCorridor).not.toHaveBeenCalled();
		expect(frames).toHaveLength(1);

		// Paint frame fires -> builds profiles, attaches mesh, hides flat lines, awaits first frame.
		frames.shift()!();
		expect(computeProfiles).toHaveBeenCalledTimes(1);
		expect(attachCorridor).toHaveBeenCalledTimes(1);
		expect(setLinesHidden).toHaveBeenLastCalledWith(map, true);
		expect(buildingHistory).toEqual([true]);

		// First WebGL frame renders -> clears building indicator.
		firstFrameCallback?.();
		expect(buildingHistory).toEqual([true, false]);

		// Toggle 3D off -> detaches mesh and restores flat lines.
		lifecycle.sync({
			map,
			layer: 'corridors',
			marks,
			mapped: marks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: false,
			rampMode: false,
			corridorMeshActive: false,
			paint,
		});
		expect(detach).toHaveBeenCalledTimes(1);
		expect(setLinesHidden).toHaveBeenLastCalledWith(map, false);

		// Toggle 3D back on with same marks -> instant WeakMap cache hit, zero loading flash!
		lifecycle.sync({
			map,
			layer: 'corridors',
			marks,
			mapped: marks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: false,
			rampMode: false,
			corridorMeshActive: true,
			paint,
		});
		expect(computeProfiles).toHaveBeenCalledTimes(1);
		expect(attachCorridor).toHaveBeenCalledTimes(2);
		expect(buildingHistory).toEqual([true, false]);

		lifecycle.dispose();
	});

	it('cancels a pending 3D build cleanly when toggled off or disposed before the frame fires', () => {
		const frames = new Map<number, () => void>();
		let nextHandle = 1;
		const cancelFrame = vi.fn((handle: number) => {
			frames.delete(handle);
		});
		const buildingHistory: boolean[] = [];
		const computeProfiles = vi.fn();

		const lifecycle = createRecordMeshLifecycle({
			onBuildingChange: (state) => buildingHistory.push(state),
			port: {
				corridorProfiles: computeProfiles,
				attachCorridorMesh: vi.fn(() => () => {}),
				setRecordMeasuredLinesHidden: vi.fn(),
				scheduleFrame: (cb) => {
					const handle = nextHandle++;
					frames.set(handle, cb);
					return handle;
				},
				cancelFrame,
			},
		});

		const map = makeMockMap();
		const marks = makeCorridorMarks();

		lifecycle.sync({
			map,
			layer: 'corridors',
			marks,
			mapped: marks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: false,
			rampMode: false,
			corridorMeshActive: true,
			paint,
		});
		expect(buildingHistory).toEqual([true]);

		lifecycle.sync({
			map,
			layer: 'corridors',
			marks,
			mapped: marks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: false,
			rampMode: false,
			corridorMeshActive: false,
			paint,
		});
		expect(cancelFrame).toHaveBeenCalledOnce();
		expect(computeProfiles).not.toHaveBeenCalled();
		expect(buildingHistory).toEqual([true, false]);
	});

	it('tears down the previous mesh, restores 2D lines, and skips retrying a throwing build for the same marks', () => {
		const frames: Array<() => void> = [];
		const buildingHistory: boolean[] = [];
		const detachPrevious = vi.fn();
		const setLinesHidden = vi.fn();
		const computeProfiles = vi
			.fn()
			.mockReturnValueOnce([
				{ id: 'ab', step: 2, maxHeight: 45, stations: [], startJoined: false, endJoined: false },
			])
			.mockImplementation(() => {
				throw new Error('corridor geometry failure');
			});
		const attachCorridor = vi.fn(() => detachPrevious);

		const lifecycle = createRecordMeshLifecycle({
			onBuildingChange: (state) => buildingHistory.push(state),
			port: {
				corridorProfiles: computeProfiles,
				attachCorridorMesh: attachCorridor,
				setRecordMeasuredLinesHidden: setLinesHidden,
				scheduleFrame: (cb) => frames.push(cb),
				cancelFrame: vi.fn(),
			},
		});

		const map = makeMockMap();
		const firstMarks = makeCorridorMarks();
		const brokenMarks = makeCorridorMarks();

		lifecycle.sync({
			map,
			layer: 'corridors',
			marks: firstMarks,
			mapped: firstMarks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: false,
			rampMode: false,
			corridorMeshActive: true,
			paint,
		});
		frames.shift()!();
		expect(lifecycle.hasCorridorMesh).toBe(true);

		// Switching to a layer whose corridor build throws removes the stale mesh and restores 2D lines.
		lifecycle.sync({
			map,
			layer: 'speed',
			marks: brokenMarks,
			mapped: brokenMarks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: true,
			rampMode: 'speed',
			corridorMeshActive: true,
			paint,
		});
		frames.shift()!();
		expect(detachPrevious).toHaveBeenCalledTimes(1);
		expect(lifecycle.hasCorridorMesh).toBe(false);
		expect(setLinesHidden).toHaveBeenLastCalledWith(map, false);
		expect(buildingHistory.at(-1)).toBe(false);
		expect(computeProfiles).toHaveBeenCalledTimes(2);

		// Re-syncing the exact same failing marks does not spin retry loops.
		lifecycle.sync({
			map,
			layer: 'speed',
			marks: brokenMarks,
			mapped: brokenMarks,
			pointLayer: false,
			waitLayer: false,
			speedLayer: true,
			rampMode: 'speed',
			corridorMeshActive: true,
			paint,
		});
		expect(frames).toHaveLength(0);
		expect(computeProfiles).toHaveBeenCalledTimes(2);

		lifecycle.dispose();
	});
});
