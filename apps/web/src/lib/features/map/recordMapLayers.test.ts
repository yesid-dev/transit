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
