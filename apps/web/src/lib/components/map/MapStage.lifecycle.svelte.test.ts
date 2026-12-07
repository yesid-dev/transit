import { cleanup, render, waitFor } from '@testing-library/svelte';
import { tick, type Component } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapStageFailure, MapStageImporters } from './mapBoot';
import MapStage, { collapsePopulatedAttribution } from './MapStage.svelte';

const STAGE_BOUNDS = [-74, 45, -73, 46] as const;

class DomMapAdapter {
	readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();
	readonly canvas = document.createElement('canvas');
	readonly container: HTMLElement;
	readonly controls: Array<{ onRemove(): void }> = [];
	readonly painter = { destroy() {} };
	removed = false;

	constructor(readonly options: Record<string, unknown>) {
		this.container = options.container as HTMLElement;
		this.canvas.tabIndex = 0;
		this.container.append(this.canvas);
	}

	getCanvas() {
		return this.canvas;
	}
	getContainer() {
		return this.container;
	}
	getCenter() {
		return { lng: -73.61, lat: 45.53 };
	}
	getZoom() {
		return 11;
	}
	getBearing() {
		return 0;
	}
	getPitch() {
		return 0;
	}
	getRoll() {
		return 0;
	}
	getPadding() {
		return { top: 0, right: 0, bottom: 0, left: 0 };
	}
	getLayer() {
		return undefined;
	}
	setPaintProperty() {}
	setStyle() {}
	resize() {}
	setMaxBounds() {}
	setMinZoom() {}
	fitBounds() {}
	jumpTo() {}
	addControl(control: { onAdd(map: unknown): HTMLElement; onRemove(): void }) {
		const el = control.onAdd(this);
		this.controls.push(control);
		this.container.append(el);
		return this;
	}
	removeControl(control: { onRemove(): void }) {
		const idx = this.controls.indexOf(control);
		if (idx !== -1) this.controls.splice(idx, 1);
		control.onRemove();
		return this;
	}
	on(type: string, handler: (...args: unknown[]) => void) {
		const set = this.handlers.get(type) ?? new Set();
		set.add(handler);
		this.handlers.set(type, set);
		return { unsubscribe: () => this.off(type, handler) };
	}
	off(type: string, handler: (...args: unknown[]) => void) {
		this.handlers.get(type)?.delete(handler);
		return this;
	}
	emit(type: string, payload: Record<string, unknown> = {}) {
		for (const handler of [...(this.handlers.get(type) ?? [])]) handler(payload);
	}
	remove() {
		for (const control of this.controls) control.onRemove();
		this.controls.length = 0;
		this.container.replaceChildren();
		this.removed = true;
	}
}

class DomAttributionControl {
	container: HTMLDetailsElement | null = null;
	constructor(readonly options: { compact?: boolean; customAttribution?: string } = {}) {}
	onAdd() {
		const details = document.createElement('details');
		details.className =
			'maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show maplibregl-attrib-empty';
		details.setAttribute('open', '');
		const summary = document.createElement('summary');
		summary.className = 'maplibregl-ctrl-attrib-button';
		summary.tabIndex = 0;
		const link = document.createElement('a');
		link.href = 'https://maplibre.org/';
		link.textContent = this.options.customAttribution ?? 'MapLibre';
		details.append(summary, link);
		this.container = details;
		return details;
	}
	onRemove() {
		this.container?.remove();
		this.container = null;
	}
}

class DomResizeObserver {
	connected = false;
	observe() {
		this.connected = true;
	}
	disconnect() {
		this.connected = false;
	}
}

function createStageImporters(
	maps: DomMapAdapter[],
	failFirstConstruct = false,
): MapStageImporters {
	let constructRemainingFailures = failFirstConstruct ? 1 : 0;
	class BoundDomMap extends DomMapAdapter {
		constructor(options: Record<string, unknown>) {
			super(options);
			if (constructRemainingFailures > 0) {
				constructRemainingFailures -= 1;
				throw new Error('constructor failed');
			}
			maps.push(this);
		}
	}
	return {
		maplibre: async () => ({
			Map: BoundDomMap as unknown as typeof import('maplibre-gl').Map,
			AttributionControl:
				DomAttributionControl as unknown as typeof import('maplibre-gl').AttributionControl,
			addProtocol: () => {},
		}),
		css: async () => {},
		pmtiles: async () =>
			({
				Protocol: class {
					readonly tile = () => Promise.resolve({ data: new Uint8Array() });
					get() {
						return undefined;
					}
					add() {}
				},
				PMTiles: class {
					getHeader() {
						return Promise.resolve({});
					}
				},
			}) as unknown as typeof import('pmtiles'),
	};
}

const Stage = MapStage as unknown as Component<Record<string, unknown>>;

beforeEach(() => {
	vi.stubGlobal('ResizeObserver', DomResizeObserver);
	vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
		() =>
			({
				getExtension: () => ({ loseContext: () => {} }),
				isContextLost: () => false,
			}) as unknown as RenderingContext,
	);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('MapStage DOM bindings', () => {
	it('mounts a runtime container, remounts cleanly on retry, and cleans DOM on unmount', async () => {
		const maps: DomMapAdapter[] = [];
		const failures: Array<MapStageFailure | null> = [];
		const view = render(Stage, {
			props: {
				importers: createStageImporters(maps, true),
				bounds: STAGE_BOUNDS,
				basemapLoader: async () => null,
				onerror: (failure: MapStageFailure | null) => failures.push(failure),
			},
		});

		await waitFor(() => expect(failures.at(-1)?.kind).toBe('construct'));
		const stageHost = view.container.querySelector('[data-slot="map-stage"]')!;
		expect(stageHost.querySelector('[data-map-runtime]')).toBeNull();

		await failures.at(-1)!.retry();
		await waitFor(() => expect(maps).toHaveLength(1));
		expect(view.container.querySelector('[data-map-runtime] canvas')).toBe(maps[0]!.canvas);

		view.unmount();
		expect(maps[0]!.removed).toBe(true);
		expect(view.container.querySelector('[data-map-runtime]')).toBeNull();
	});

	it.each(['summary', 'a'] as const)(
		'restores DOM focus on the attribution %s element across trusted WebGL recovery',
		async (selector) => {
			const maps: DomMapAdapter[] = [];
			render(Stage, {
				props: {
					importers: createStageImporters(maps),
					bounds: STAGE_BOUNDS,
					basemapLoader: async () => null,
				},
			});
			await waitFor(() => expect(maps).toHaveLength(1));
			const first = maps[0]!;
			first.emit('load');
			const target = first.container.querySelector<HTMLElement>(selector)!;
			target.focus();
			expect(document.activeElement).toBe(target);

			first.emit('webglcontextrestored', {
				originalEvent: { isTrusted: true, target: first.canvas },
			});
			await waitFor(() => expect(maps).toHaveLength(2));
			const second = maps[1]!;
			second.emit('load');
			second.emit('idle');
			await tick();
			expect(document.activeElement).toBe(second.container.querySelector(selector));
		},
	);

	it('leaves a newly focused external control alone when recovery finishes', async () => {
		const maps: DomMapAdapter[] = [];
		const outside = document.createElement('button');
		outside.textContent = 'Outside control';
		document.body.append(outside);
		try {
			render(Stage, {
				props: {
					importers: createStageImporters(maps),
					bounds: STAGE_BOUNDS,
					basemapLoader: async () => null,
				},
			});
			await waitFor(() => expect(maps).toHaveLength(1));
			const first = maps[0]!;
			first.emit('load');
			first.canvas.focus();

			first.emit('webglcontextrestored', {
				originalEvent: { isTrusted: true, target: first.canvas },
			});
			await waitFor(() => expect(maps).toHaveLength(2));
			outside.focus();
			const second = maps[1]!;
			second.emit('load');
			second.emit('idle');
			await tick();
			expect(document.activeElement).toBe(outside);
		} finally {
			outside.remove();
		}
	});

	it('collapses populated attribution once and preserves native keyboard reopening', () => {
		const host = document.createElement('div');
		host.innerHTML =
			'<details class="maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show maplibregl-attrib-empty" open><summary></summary><a href="https://example.com">Source</a></details>';
		const details = host.querySelector('details')!;

		expect(collapsePopulatedAttribution(host)).toBe(false);
		details.classList.remove('maplibregl-attrib-empty');
		expect(collapsePopulatedAttribution(host)).toBe(true);
		expect(details.open).toBe(false);
		expect(details.classList.contains('maplibregl-compact-show')).toBe(false);

		const summary = details.querySelector('summary') as HTMLElement;
		summary.click();
		expect(details.open).toBe(true);
		summary.click();
		expect(details.open).toBe(false);
	});

	it('preserves an in-flight style.load listener across unrelated prop changes', async () => {
		const maps: DomMapAdapter[] = [];
		const styleLoads: unknown[] = [];
		const baseProps = {
			importers: createStageImporters(maps),
			bounds: STAGE_BOUNDS,
			basemap: null as { url: string; attribution: string; generated_utc: `${string}Z` } | null,
			theme: 'dark' as const,
			customAttribution: null as string | null,
			onstyleload: (map: unknown) => styleLoads.push(map),
		};
		const view = render(Stage, { props: baseProps });
		await waitFor(() => expect(maps).toHaveLength(1));
		const instance = maps[0]!;
		instance.emit('load');
		instance.emit('idle');
		await tick();

		const nextBasemap = {
			url: 'https://example.com/city.pmtiles',
			attribution: 'Example',
			generated_utc: '2026-07-31T00:00:00Z' as const,
		};
		await view.rerender({ ...baseProps, basemap: nextBasemap });
		await tick();
		expect(instance.handlers.get('style.load')?.size).toBe(1);

		// Unrelated prop updates (attribution, bounds) must not tear down the pending style.load listener.
		await view.rerender({
			...baseProps,
			basemap: nextBasemap,
			customAttribution: 'Updated licence line',
			bounds: [-74.1, 45.1, -73.1, 45.9],
		});
		await tick();
		expect(instance.handlers.get('style.load')?.size).toBe(1);

		instance.emit('style.load');
		expect(styleLoads).toEqual([instance]);
		expect(instance.handlers.get('style.load')?.size).toBe(0);
	});
});
