import type { Map as MapLibreMap } from 'maplibre-gl';
import { expect, it, vi } from 'vitest';
import { type RecordFeatures } from './recordMap';
import {
	attachRecordMap,
	RECORD_CORRIDOR_DETAIL_LAYER,
	RECORD_CORRIDOR_DETAIL_SOURCE,
	setRecordMeasuredLinesHidden,
	updateRecordMapPaint,
} from './recordMapLayers';

it('lets the overview paint before attaching the full detail at full colour for every zoom', () => {
	const sources = new Map<string, { data: RecordFeatures }>();
	const layers = new Map<
		string,
		{ id: string; minzoom?: number; paint?: Record<string, unknown> }
	>();
	const handlers = new Map<string, Set<(event?: unknown) => void>>();
	let overviewLoaded = false;
	const queryRenderedFeatures = vi.fn(() => [{ properties: { id: '1' } }]);
	const map = {
		isStyleLoaded: () => true,
		isSourceLoaded: () => overviewLoaded,
		getZoom: () => 8,
		getSource: (id: string) => sources.get(id),
		getLayer: (id: string) => layers.get(id),
		addSource: vi.fn((id: string, source: { data: RecordFeatures }) => sources.set(id, source)),
		addLayer: (layer: { id: string; minzoom?: number; paint?: Record<string, unknown> }) =>
			layers.set(layer.id, layer),
		removeSource: (id: string) => sources.delete(id),
		removeLayer: (id: string) => layers.delete(id),
		queryRenderedFeatures,
		on: (name: string, run: (event?: unknown) => void) => {
			const group = handlers.get(name) ?? new Set();
			group.add(run);
			handlers.set(name, group);
		},
		off: (name: string, run: (event?: unknown) => void) => {
			handlers.get(name)?.delete(run);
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
	const emit = (name: string, payload?: unknown) => {
		for (const run of handlers.get(name) ?? []) run(payload);
	};
	const onpick = vi.fn();
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, onpick, {
		network: true,
		waits: false,
		outline: '#fff',
		corridorOverview: true,
	});
	const overview = sources.get('record-map');
	expect(overview?.data.features).toEqual([features.features[0]]);
	emit('idle');
	expect(sources.size).toBe(1);

	overviewLoaded = true;
	emit('idle');
	const detail = sources.get(RECORD_CORRIDOR_DETAIL_SOURCE);
	expect(detail?.data.features).toEqual([features.features[1]]);
	const detailMeasured = layers.get('record-map-measured-detail');
	expect(detailMeasured?.minzoom).toBeUndefined();
	expect(detailMeasured?.paint?.['line-opacity']).toBe(1);
	expect(layers.has('record-map-underlay-lines')).toBe(false);
	const widthExpr = detailMeasured?.paint?.['line-width'] as unknown[];
	expect(widthExpr?.[3]).toBe(6);

	// Detail layers are clickable even at far overview zoom (zoom 8).
	emit('click', { point: { x: 100, y: 100 } });
	expect(queryRenderedFeatures).toHaveBeenCalledWith(
		[100, 100],
		expect.objectContaining({
			layers: expect.arrayContaining(['record-map-measured-detail']),
		}),
	);
	expect(onpick).toHaveBeenCalledWith('1');

	emit('idle');
	expect(map.addSource).toHaveBeenCalledTimes(2);
	expect(sources.get('record-map')).toBe(overview);
	expect(sources.get(RECORD_CORRIDOR_DETAIL_SOURCE)).toBe(detail);
	detach();
	expect(sources.size).toBe(0);
	expect(handlers.get('idle')?.size).toBe(0);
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

	const frames = new Map<number, FrameRequestCallback>();
	let nextFrameId = 1;
	vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
		const id = nextFrameId++;
		frames.set(id, cb);
		return id;
	});
	vi.stubGlobal('cancelAnimationFrame', (id: number) => {
		frames.delete(id);
	});
	const flushFrames = () => {
		const pending = [...frames.entries()];
		frames.clear();
		for (const [, cb] of pending) cb(16);
	};

	try {
		// Multiple mousemove events within one animation frame coalesce to a single pick on the latest point.
		emit('mousemove', { point: { x: 100, y: 160 } });
		emit('mousemove', { point: { x: 120, y: 180 } });
		expect(map.queryRenderedFeatures).not.toHaveBeenCalled();
		flushFrames();
		expect(map.queryRenderedFeatures).toHaveBeenCalledTimes(1);
		expect(canvas.style.cursor).toBe('pointer');
		expect(onhover).toHaveBeenLastCalledWith({ id: 'MR1', point: { x: 120, y: 180 } });

		emit('movestart');
		expect(canvas.style.cursor).toBe('');
		expect(onhover).toHaveBeenLastCalledWith(null);

		canvas.dispatchEvent(Object.assign(new Event('pointerdown'), { pointerType: 'touch' }));
		onhover.mockClear();
		emit('mousemove', { point: { x: 120, y: 180 } });
		flushFrames();
		expect(onhover).not.toHaveBeenCalled();

		canvas.dispatchEvent(Object.assign(new Event('pointermove'), { pointerType: 'mouse' }));
		emit('mousemove', { point: { x: 140, y: 200 } });
		flushFrames();
		expect(onhover).toHaveBeenLastCalledWith({ id: 'MR1', point: { x: 140, y: 200 } });

		canvas.dispatchEvent(new Event('mouseleave'));
		expect(canvas.style.cursor).toBe('');
		expect(onhover).toHaveBeenLastCalledWith(null);
		detach();
	} finally {
		vi.unstubAllGlobals();
	}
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

	// Leaving the canvas or moving the mouse while pinned keeps the card open so links/buttons work.
	onhover.mockClear();
	canvas.dispatchEvent(new Event('mouseleave'));
	emit('mousemove', { point: { x: 185, y: 325 } });
	expect(onhover).not.toHaveBeenCalled();
	expect(hostPinnedId).toBe('MR1');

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

it('applies the latest setRecordMeasuredLinesHidden state to deferred style.load and detail draws', () => {
	const sources = new Map<string, unknown>();
	const layers = new Map<string, { id: string; filter?: unknown }>();
	const handlers = new Map<string, Set<(event?: unknown) => void>>();
	const map = {
		isStyleLoaded: () => false,
		isSourceLoaded: () => true,
		getZoom: () => 12,
		getSource: (id: string) => sources.get(id),
		getLayer: (id: string) => layers.get(id),
		addSource: (id: string, source: unknown) => sources.set(id, source),
		addLayer: (layer: { id: string; filter?: unknown }) => layers.set(layer.id, layer),
		setFilter: (id: string, filter: unknown) => {
			const layer = layers.get(id);
			if (layer) layer.filter = filter;
		},
		removeSource: (id: string) => sources.delete(id),
		removeLayer: (id: string) => layers.delete(id),
		on: (name: string, run: (event?: unknown) => void) => {
			const group = handlers.get(name) ?? new Set();
			group.add(run);
			handlers.set(name, group);
		},
		off: (name: string, run: (event?: unknown) => void) => {
			handlers.get(name)?.delete(run);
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
			properties: { id: String(index), state: 3, step: 2, offset: 0, colour: '#f00', overview },
		})),
	};
	const emit = (name: string) => {
		for (const run of handlers.get(name) ?? []) run();
	};
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, vi.fn(), {
		network: true,
		waits: false,
		outline: '#fff',
		corridorOverview: true,
		hideShapedMeasuredLines: false,
	});

	// Toggle 3D on before the deferred style.load and detail draws fire.
	setRecordMeasuredLinesHidden(map as unknown as MapLibreMap, true);
	emit('style.load');
	emit('idle');

	const hiddenFilter = [
		'all',
		['==', ['geometry-type'], 'LineString'],
		['==', ['get', 'state'], 3],
		['==', ['get', 'approximate'], true],
	];
	expect(layers.get('record-map-measured')?.filter).toEqual(hiddenFilter);
	expect(layers.get(RECORD_CORRIDOR_DETAIL_LAYER)?.filter).toEqual(hiddenFilter);
	detach();
});

it('omits measured Point features from GeoJSON when owned by 3D columns and retints in-place via updateRecordMapPaint', () => {
	const sources = new Map<string, { data: RecordFeatures }>();
	const layers = new Map<string, { id: string; paint?: Record<string, unknown> }>();
	const setPaintProperty = vi.fn((id: string, prop: string, value: unknown) => {
		const layer = layers.get(id);
		if (layer) layer.paint = { ...layer.paint, [prop]: value };
	});
	const map = {
		isStyleLoaded: () => true,
		isSourceLoaded: () => true,
		getZoom: () => 13,
		getSource: (id: string) => sources.get(id),
		getLayer: (id: string) => layers.get(id),
		addSource: vi.fn((id: string, source: { data: RecordFeatures }) => sources.set(id, source)),
		addLayer: (layer: { id: string; paint?: Record<string, unknown> }) =>
			layers.set(layer.id, layer),
		setPaintProperty,
		removeSource: (id: string) => sources.delete(id),
		removeLayer: (id: string) => layers.delete(id),
		on: vi.fn(),
		off: vi.fn(),
	};
	const features: RecordFeatures = {
		type: 'FeatureCollection',
		features: [
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [-73.6, 45.5] },
				properties: { id: 'measured-stop', state: 3, step: 2, offset: 0, colour: 'rgb(1,1,1)' },
			},
			{
				type: 'Feature',
				geometry: { type: 'Point', coordinates: [-73.59, 45.5] },
				properties: { id: 'unmeasured-stop', state: 0, step: null, offset: 0, colour: '#555' },
			},
		],
	};
	const lightPaint = {
		css: ['rgb(1,1,1)', 'rgb(2,2,2)', 'rgb(3,3,3)', 'rgb(4,4,4)', 'rgb(5,5,5)'],
		mutedInk: '#555',
		outline: '#111',
	};
	const darkPaint = {
		css: ['rgb(10,10,10)', 'rgb(20,20,20)', 'rgb(30,30,30)', 'rgb(40,40,40)', 'rgb(50,50,50)'],
		mutedInk: '#aaa',
		outline: '#eee',
	};
	const detach = attachRecordMap(map as unknown as MapLibreMap, features, vi.fn(), {
		network: false,
		waits: false,
		outline: lightPaint.outline,
		paint: lightPaint,
		hideMeasuredPoints: true,
	});
	// Measured stop was stripped before uploading to MapLibre's GeoJSON worker.
	expect(sources.get('record-map')?.data.features.map((f) => f.properties.id)).toEqual([
		'unmeasured-stop',
	]);
	expect(map.addSource).toHaveBeenCalledTimes(1);

	updateRecordMapPaint(map as unknown as MapLibreMap, darkPaint);
	expect(map.addSource).toHaveBeenCalledTimes(1);
	expect(setPaintProperty).toHaveBeenCalledWith(
		'record-map-corridor-outline',
		'line-color',
		'#eee',
	);
	expect(setPaintProperty).toHaveBeenCalledWith('record-map-stop-centres', 'circle-color', '#aaa');
	expect(layers.get('record-map-measured')?.paint?.['line-color']).toContain('rgb(30,30,30)');
	detach();
});
