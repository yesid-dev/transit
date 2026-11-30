import type { Map as MapLibreMap } from 'maplibre-gl';
import { expect, it, vi } from 'vitest';
import { type RecordFeatures } from './recordMap';
import { attachRecordMap, RECORD_CORRIDOR_DETAIL_SOURCE } from './recordMapLayers';

it('lets the overview paint before attaching the full detail and keeps both sources on idle', () => {
	const sources = new Map<string, { data: RecordFeatures }>();
	const layers = new Set<string>();
	const idle = new Set<() => void>();
	let overviewLoaded = false;
	const map = {
		isStyleLoaded: () => true,
		isSourceLoaded: () => overviewLoaded,
		getSource: (id: string) => sources.get(id),
		getLayer: (id: string) => layers.has(id),
		addSource: vi.fn((id: string, source: { data: RecordFeatures }) => sources.set(id, source)),
		addLayer: ({ id }: { id: string }) => layers.add(id),
		removeSource: (id: string) => sources.delete(id),
		removeLayer: (id: string) => layers.delete(id),
		on: (name: string, run: () => void) => {
			if (name === 'idle') idle.add(run);
		},
		off: (name: string, run: () => void) => {
			if (name === 'idle') idle.delete(run);
		},
	};
	const features: RecordFeatures = {
		type: 'FeatureCollection',
		features: [true, false].map((overview, index) => ({
			type: 'Feature',
			geometry: {
				type: 'LineString',
				coordinates: [
					[0, 0],
					[0, 1],
				],
			},
			properties: { id: String(index), state: 3, step: 0, offset: 0, colour: '#000', overview },
		})),
	};
	const raiseIdle = () => {
		for (const run of idle) run();
	};
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, vi.fn(), {
		network: true,
		waits: false,
		outline: '#fff',
		corridorOverview: true,
	});
	const overview = sources.get('record-map');
	expect(overview?.data.features).toEqual([features.features[0]]);
	raiseIdle();
	expect(sources.size).toBe(1);

	overviewLoaded = true;
	raiseIdle();
	const detail = sources.get(RECORD_CORRIDOR_DETAIL_SOURCE);
	expect(detail?.data.features).toEqual([features.features[1]]);
	raiseIdle();
	expect(map.addSource).toHaveBeenCalledTimes(2);
	expect(sources.get('record-map')).toBe(overview);
	expect(sources.get(RECORD_CORRIDOR_DETAIL_SOURCE)).toBe(detail);
	detach();
	expect(sources.size).toBe(0);
	expect(idle.size).toBe(0);
});

it('tracks hover hits with pointer cursor, clears on leave or move, and ignores touch pointers', () => {
	const handlers = new Map<string, Set<(event: unknown) => void>>();
	const canvas = Object.assign(new EventTarget(), { style: { cursor: '' } });
	const layers = new Set<string>(['record-map-stops']);
	const map = {
		isStyleLoaded: () => true,
		isSourceLoaded: () => true,
		getZoom: () => 13,
		getCanvas: () => canvas,
		getSource: () => undefined,
		getLayer: (id: string) => layers.has(id),
		addSource: vi.fn(),
		addLayer: vi.fn(),
		removeSource: vi.fn(),
		removeLayer: vi.fn(),
		queryRenderedFeatures: vi.fn(() => [{ properties: { id: 'MR1' } }]),
		on: (name: string, run: (event: unknown) => void) => {
			const group = handlers.get(name) ?? new Set();
			group.add(run);
			handlers.set(name, group);
		},
		off: (name: string, run: (event: unknown) => void) => {
			handlers.get(name)?.delete(run);
		},
	};
	const onhover = vi.fn();
	const features: RecordFeatures = {
		type: 'FeatureCollection',
		features: [
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [-73.58, 45.51] },
				properties: { id: 'MR1', state: 3, step: 2, offset: 0, colour: '#f00' },
			},
		],
	};
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, vi.fn(), {
		network: false,
		waits: false,
		outline: '#fff',
		onhover,
	});
	const emit = (name: string, payload?: unknown) => {
		for (const run of handlers.get(name) ?? []) run(payload);
	};

	emit('mousemove', { point: { x: 120, y: 180 } });
	expect(canvas.style.cursor).toBe('pointer');
	expect(onhover).toHaveBeenLastCalledWith({ id: 'MR1', point: { x: 120, y: 180 } });

	emit('movestart');
	expect(canvas.style.cursor).toBe('');
	expect(onhover).toHaveBeenLastCalledWith(null);

	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	onhover.mockClear();
	emit('mousemove', { point: { x: 120, y: 180 } });
	expect(onhover).not.toHaveBeenCalled();

	canvas.dispatchEvent(Object.assign(new Event('pointermove'), { pointerType: 'mouse' }));
	emit('mousemove', { point: { x: 140, y: 200 } });
	expect(onhover).toHaveBeenLastCalledWith({ id: 'MR1', point: { x: 140, y: 200 } });

	canvas.dispatchEvent(new Event('mouseleave'));
	expect(canvas.style.cursor).toBe('');
	expect(onhover).toHaveBeenLastCalledWith(null);
	detach();
});

it('filters measured 2D stops and shaped 2D corridors out when owned by 3D layers', () => {
	const added: { id: string; filter?: unknown }[] = [];
	const sources = new Map<string, unknown>();
	const map = {
		isStyleLoaded: () => true,
		isSourceLoaded: () => true,
		getZoom: () => 13,
		getSource: (id: string) => sources.get(id),
		getLayer: (id: string) => added.some((layer) => layer.id === id),
		addSource: (id: string, source: unknown) => sources.set(id, source),
		addLayer: (layer: { id: string; filter?: unknown }) => added.push(layer),
		removeSource: (id: string) => sources.delete(id),
		removeLayer: vi.fn(),
		on: vi.fn(),
		off: vi.fn(),
	};
	const features: RecordFeatures = {
		type: 'FeatureCollection',
		features: [],
	};
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, vi.fn(), {
		network: false,
		waits: false,
		outline: '#fff',
		hideMeasuredPoints: true,
		hideShapedMeasuredLines: true,
	});
	const stopsLayer = added.find(({ id }) => id === 'record-map-stops');
	const measuredLine = added.find(({ id }) => id === 'record-map-measured');
	const measuredOutline = added.find(({ id }) => id === 'record-map-corridor-outline');
	const noDataLine = added.find(({ id }) => id === 'record-map-no-data');

	expect(stopsLayer?.filter).toEqual([
		'all',
		['==', ['geometry-type'], 'Point'],
		['!=', ['get', 'state'], 3],
	]);
	expect(measuredLine?.filter).toEqual([
		'all',
		['==', ['geometry-type'], 'LineString'],
		['==', ['get', 'state'], 3],
		['==', ['get', 'approximate'], true],
	]);
	expect(measuredOutline?.filter).toEqual(measuredLine?.filter);
	expect(noDataLine?.filter).toEqual([
		'all',
		['==', ['geometry-type'], 'LineString'],
		['==', ['get', 'state'], 0],
	]);
	detach();
});

it('pins Record Map peek on touch tap, toggles on same feature, and dismisses on empty tap or drag', () => {
	const handlers = new Map<string, Set<(event: unknown) => void>>();
	const canvas = Object.assign(new EventTarget(), { style: { cursor: '' } });
	const layers = new Set<string>(['record-map-stops']);
	let hitFeature: { properties: { id: string } } | null = { properties: { id: 'MR1' } };
	const map = {
		isStyleLoaded: () => true,
		isSourceLoaded: () => true,
		getZoom: () => 13,
		getCanvas: () => canvas,
		getSource: () => undefined,
		getLayer: (id: string) => layers.has(id),
		addSource: vi.fn(),
		addLayer: vi.fn(),
		removeSource: vi.fn(),
		removeLayer: vi.fn(),
		queryRenderedFeatures: vi.fn(() => (hitFeature ? [hitFeature] : [])),
		on: (name: string, run: (event: unknown) => void) => {
			const group = handlers.get(name) ?? new Set();
			group.add(run);
			handlers.set(name, group);
		},
		off: (name: string, run: (event: unknown) => void) => {
			handlers.get(name)?.delete(run);
		},
	};
	let hostPinnedId: string | null = null;
	const onpick = vi.fn();
	const onhover = vi.fn((hit: { id: string; pinned?: boolean } | null) => {
		hostPinnedId = hit?.pinned ? hit.id : null;
	});
	const features: RecordFeatures = {
		type: 'FeatureCollection',
		features: [
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [-73.58, 45.51] },
				properties: { id: 'MR1', state: 3, step: 2, offset: 0, colour: '#f00' },
			},
		],
	};
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, onpick, {
		network: false,
		waits: false,
		outline: '#fff',
		onhover,
		pinnedId: () => hostPinnedId,
	});
	const emit = (name: string, payload?: unknown) => {
		for (const run of handlers.get(name) ?? []) run(payload);
	};

	// First touch tap on MR1 opens a pinned peek and notifies onpick.
	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	emit('click', { point: { x: 180, y: 320 }, originalEvent: { pointerType: '' } });
	expect(onpick).toHaveBeenCalledWith('MR1');
	expect(onhover).toHaveBeenLastCalledWith({
		id: 'MR1',
		point: { x: 180, y: 320 },
		pinned: true,
	});

	// Re-tapping the same feature toggles the pinned peek closed.
	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	emit('click', { point: { x: 180, y: 320 }, originalEvent: { pointerType: '' } });
	expect(onhover).toHaveBeenLastCalledWith(null);

	// Tapping again opens; external host close (e.g. Close button) lets the next tap re-open immediately.
	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	emit('click', { point: { x: 180, y: 320 }, originalEvent: { pointerType: 'touch' } });
	expect(onhover).toHaveBeenLastCalledWith({
		id: 'MR1',
		point: { x: 180, y: 320 },
		pinned: true,
	});
	hostPinnedId = null;
	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	emit('click', { point: { x: 180, y: 320 }, originalEvent: { pointerType: 'touch' } });
	expect(onhover).toHaveBeenLastCalledWith({
		id: 'MR1',
		point: { x: 180, y: 320 },
		pinned: true,
	});

	// Tapping empty space clears the pinned peek.
	hitFeature = null;
	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	emit('click', { point: { x: 50, y: 50 }, originalEvent: { pointerType: 'touch' } });
	expect(onhover).toHaveBeenLastCalledWith(null);

	// Re-open, then drag clears the pinned peek.
	hitFeature = { properties: { id: 'MR1' } };
	canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
	emit('click', { point: { x: 180, y: 320 }, originalEvent: { pointerType: 'touch' } });
	expect(onhover).toHaveBeenLastCalledWith({
		id: 'MR1',
		point: { x: 180, y: 320 },
		pinned: true,
	});
	emit('dragstart');
	expect(onhover).toHaveBeenLastCalledWith(null);
	detach();
});
