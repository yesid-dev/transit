import type { StyleSpecification } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
import { createMapCamera } from '#lib/features/map/mapCamera.ts';
import type { BasemapFile, IsoUtc } from '#lib/schemas/index.ts';
import {
	collapsePopulatedAttribution,
	createMapBoot,
	createPmtilesProtocolRegistry,
	retryClassFor,
	type MapBootEnvironment,
	type MapBootPropsSnapshot,
	type MapStageFailure,
	type MapStageImporters,
	type RecoveryFocus,
} from './mapBoot';
import type { BasemapTheme } from './basemap';

const STAGE_BOUNDS = [-74, 45, -73, 46] as const;
const MAP_LISTENER_TYPES = [
	'load',
	'idle',
	'styledata',
	'sourcedata',
	'movestart',
	'boxzoomend',
] as const;

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((next, fail) => {
		resolve = next;
		reject = fail;
	});
	return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 16): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

interface FakeAttributionControl {
	readonly options: { compact?: boolean; customAttribution?: string | string[] };
	container: HTMLDetailsElement | null;
	onAdd(map: FakeMapInstance): HTMLElement;
	onRemove(): void;
}

class FakeMapInstance {
	readonly handlers = new Map<string, Set<(...args: unknown[]) => void>>();
	readonly registrations: Array<[string, (...args: unknown[]) => void]> = [];
	readonly offHistory: Array<[string, (...args: unknown[]) => void]> = [];
	readonly controls: FakeAttributionControl[] = [];
	readonly controlPositions: Array<{ control: FakeAttributionControl; position?: string }> = [];
	readonly canvas = document.createElement('canvas');
	readonly container: HTMLElement;
	readonly paintProperties = new Map<string, Record<string, unknown>>();
	readonly styleHistory: Array<unknown> = [];
	readonly cameraOps: Array<{ kind: string; payload: unknown }> = [];
	styleAttached = true;
	removed = false;
	resizeCount = 0;
	center = { lng: -73.61, lat: 45.53 };
	zoom = 11;
	bearing = 31;
	pitch = 22;
	roll = 7;
	padding = { top: 10, right: 20, bottom: 30, left: 40 };

	constructor(
		readonly options: Record<string, unknown>,
		private readonly faults: FakeBootState,
	) {
		this.faults.constructorAttempts += 1;
		this.container = options.container as HTMLElement;
		this.canvas.tabIndex = 0;
		this.container.append(this.canvas);
		if (this.faults.constructFailures > 0) {
			this.faults.constructFailures -= 1;
			throw new Error('constructor failed');
		}
		this.faults.maps.push(this);
	}

	getCanvas(): HTMLCanvasElement {
		return this.canvas;
	}

	getContainer(): HTMLElement {
		return this.container;
	}

	getCenter() {
		return this.center;
	}

	getZoom(): number {
		return this.zoom;
	}

	getBearing(): number {
		return this.bearing;
	}

	getPitch(): number {
		return this.pitch;
	}

	getRoll(): number {
		return this.roll;
	}

	getPadding() {
		return this.padding;
	}

	getLayer(id: string) {
		return id === 'background' ? { id } : undefined;
	}

	setPaintProperty(layer: string, property: string, value: unknown): void {
		const next = this.paintProperties.get(layer) ?? {};
		next[property] = value;
		this.paintProperties.set(layer, next);
	}

	getStyle() {
		return { version: 8, sources: {}, layers: [] };
	}

	getSource(_id: string) {
		return { type: 'geojson' };
	}

	addControl(control: FakeAttributionControl, position?: string): this {
		const element = control.onAdd(this);
		this.controls.push(control);
		this.controlPositions.push({ control, position });
		this.container.append(element);
		return this;
	}

	removeControl(control: FakeAttributionControl): this {
		const index = this.controls.indexOf(control);
		if (index !== -1) this.controls.splice(index, 1);
		control.onRemove();
		return this;
	}

	on(type: string, handler: (...args: unknown[]) => void) {
		const set = this.handlers.get(type) ?? new Set();
		set.add(handler);
		this.handlers.set(type, set);
		this.registrations.push([type, handler]);
		this.faults.onListenerRegistered?.(this, type);
		if (this.faults.setupFailure === `on:${type}`) throw new Error(`listener ${type} failed`);
		return { unsubscribe: () => this.off(type, handler) };
	}

	off(type: string, handler: (...args: unknown[]) => void): this {
		this.offHistory.push([type, handler]);
		if (
			this.faults.offCleanupFailure?.type === type &&
			(this.faults.offCleanupFailure.phase ?? 'after') === 'before'
		) {
			const { error } = this.faults.offCleanupFailure;
			this.faults.offCleanupFailure = null;
			throw error;
		}
		this.handlers.get(type)?.delete(handler);
		if (
			this.faults.offCleanupFailure?.type === type &&
			(this.faults.offCleanupFailure.phase ?? 'after') === 'after'
		) {
			const { error } = this.faults.offCleanupFailure;
			this.faults.offCleanupFailure = null;
			throw error;
		}
		return this;
	}

	emit(type: string, payload: Record<string, unknown> = {}): void {
		for (const handler of [...(this.handlers.get(type) ?? [])]) handler(payload);
	}

	setStyle(style: unknown): void {
		this.styleHistory.push(style);
		this.styleAttached = style != null;
		if (style == null && this.faults.setStyleCleanupFailure) {
			throw this.faults.setStyleCleanupFailure;
		}
	}

	resize(): void {
		this.resizeCount += 1;
		this.emit('movestart', {});
	}

	setMaxBounds(bounds: unknown): void {
		this.cameraOps.push({ kind: 'setMaxBounds', payload: bounds });
	}

	setMinZoom(minZoom: number): void {
		this.cameraOps.push({ kind: 'setMinZoom', payload: minZoom });
	}

	fitBounds(bounds: unknown, options?: Record<string, unknown>): void {
		this.cameraOps.push({ kind: 'fitBounds', payload: { bounds, options } });
		this.emit('movestart', {});
	}

	jumpTo(options?: Record<string, unknown>): void {
		this.cameraOps.push({ kind: 'jumpTo', payload: options });
		this.emit('movestart', {});
	}

	easeTo(options?: Record<string, unknown>): void {
		this.cameraOps.push({ kind: 'easeTo', payload: options });
		this.emit('movestart', {});
	}

	flyTo(options?: Record<string, unknown>): void {
		this.cameraOps.push({ kind: 'flyTo', payload: options });
		this.emit('movestart', {});
	}

	remove(): void {
		for (const control of this.controls) control.onRemove();
		this.controls.length = 0;
		this.container.replaceChildren();
		this.removed = true;
		this.faults.events.push('map:remove');
		if (this.faults.removeCleanupFailure) {
			const err = this.faults.removeCleanupFailure;
			this.faults.removeCleanupFailure = null;
			throw err;
		}
	}

	listenerCount(type: string): number {
		return this.handlers.get(type)?.size ?? 0;
	}
}

class FakeObserver {
	connected = false;
	constructor(
		readonly callback: () => void,
		private readonly faults: FakeBootState,
	) {
		if (faults.observerConstructorFailure) throw new Error('observer failed');
		faults.observers.push(this);
	}
	observe(): void {
		this.connected = true;
		if (this.faults.observerObserveFailure) throw new Error('observe failed');
	}
	disconnect(): void {
		this.connected = false;
		if (this.faults.observerDisconnectFailure) throw this.faults.observerDisconnectFailure;
	}
}

interface FakeBootState {
	runtime: ReturnType<typeof deferred<void>>;
	css: ReturnType<typeof deferred<void>>;
	pmtiles: ReturnType<typeof deferred<void>>;
	runtimeError: Error | null;
	cssError: Error | null;
	pmtilesImportError: Error | null;
	protocolConstructorFailures: number;
	addProtocolFailures: number;
	styleError: boolean;
	webglAvailable: boolean;
	constructFailures: number;
	setupFailure: string | null;
	observerConstructorFailure: boolean;
	observerObserveFailure: boolean;
	observerDisconnectFailure: Error | null;
	offCleanupFailure: { type: string; error: Error; phase?: 'before' | 'after' } | null;
	setStyleCleanupFailure: Error | null;
	removeCleanupFailure: Error | null;
	controlCleanupFailure: { error: Error; phase: 'before' | 'after' } | null;
	controlListenerCount: number;
	maps: FakeMapInstance[];
	observers: FakeObserver[];
	constructorAttempts: number;
	successfulRegistrations: number;
	preflightChecks: number;
	lostRuntimeContexts: number;
	reloads: number;
	events: string[];
	focus: RecoveryFocus;
	restoredFocuses: RecoveryFocus[];
	onListenerRegistered?: (map: FakeMapInstance, type: string) => void;
}

function createBootHarness(initialProps: Partial<MapBootPropsSnapshot> = {}) {
	const state: FakeBootState = {
		runtime: deferred<void>(),
		css: deferred<void>(),
		pmtiles: deferred<void>(),
		runtimeError: null,
		cssError: null,
		pmtilesImportError: null,
		protocolConstructorFailures: 0,
		addProtocolFailures: 0,
		styleError: false,
		webglAvailable: true,
		constructFailures: 0,
		setupFailure: null,
		observerConstructorFailure: false,
		observerObserveFailure: false,
		observerDisconnectFailure: null,
		offCleanupFailure: null,
		setStyleCleanupFailure: null,
		removeCleanupFailure: null,
		controlCleanupFailure: null,
		controlListenerCount: 0,
		maps: [],
		observers: [],
		constructorAttempts: 0,
		successfulRegistrations: 0,
		preflightChecks: 0,
		lostRuntimeContexts: 0,
		reloads: 0,
		events: [],
		focus: null,
		restoredFocuses: [],
	};

	class FakeAttribution implements FakeAttributionControl {
		container: HTMLDetailsElement | null = null;
		constructor(
			readonly options: { compact?: boolean; customAttribution?: string | string[] } = {},
		) {}
		onAdd(): HTMLElement {
			const details = document.createElement('details');
			details.className =
				'maplibregl-ctrl-attrib maplibregl-compact maplibregl-compact-show maplibregl-attrib-empty';
			details.setAttribute('open', '');
			const summary = document.createElement('summary');
			summary.className = 'maplibregl-ctrl-attrib-button';
			const link = document.createElement('a');
			link.href = 'https://maplibre.org/';
			details.append(summary, link);
			this.container = details;
			state.controlListenerCount += 5;
			return details;
		}
		onRemove(): void {
			if (state.controlCleanupFailure?.phase === 'before') {
				const { error } = state.controlCleanupFailure;
				state.controlCleanupFailure = null;
				throw error;
			}
			this.container?.remove();
			this.container = null;
			state.controlListenerCount = Math.max(0, state.controlListenerCount - 5);
			if (state.controlCleanupFailure?.phase === 'after') {
				const { error } = state.controlCleanupFailure;
				state.controlCleanupFailure = null;
				throw error;
			}
		}
	}

	const importers: MapStageImporters = {
		maplibre: async () => {
			await state.runtime.promise;
			if (state.runtimeError) throw state.runtimeError;
			class BoundFakeMap extends FakeMapInstance {
				constructor(options: Record<string, unknown>) {
					super(options, state);
				}
			}
			return {
				Map: BoundFakeMap as unknown as typeof import('maplibre-gl').Map,
				AttributionControl:
					FakeAttribution as unknown as typeof import('maplibre-gl').AttributionControl,
				addProtocol: () => {
					if (state.addProtocolFailures > 0) {
						state.addProtocolFailures -= 1;
						throw new Error('addProtocol failed');
					}
					state.successfulRegistrations += 1;
				},
			};
		},
		css: async () => {
			await state.css.promise;
			if (state.cssError) throw state.cssError;
		},
		pmtiles: async () => {
			await state.pmtiles.promise;
			if (state.pmtilesImportError) throw state.pmtilesImportError;
			return {
				Protocol: class {
					readonly tile = () => Promise.resolve({ data: new Uint8Array() });
					get() {
						return undefined;
					}
					add() {}
					constructor() {
						if (state.protocolConstructorFailures > 0) {
							state.protocolConstructorFailures -= 1;
							throw new Error('Protocol failed');
						}
					}
				},
				PMTiles: class {
					getHeader() {
						return Promise.resolve({});
					}
				},
			} as unknown as typeof import('pmtiles');
		},
	};

	const camera = initialProps.camera ?? createMapCamera();
	let hostContainer = document.createElement('div');
	let bounds: readonly number[] | undefined = STAGE_BOUNDS;
	let maxBounds: readonly number[] | undefined;
	let fitPadding: MapBootPropsSnapshot['cameraValues'] extends () => infer T
		? T extends { fitPadding?: infer P }
			? P
			: number
		: number = 40;
	let center: [number, number] | undefined;
	let zoom = 11;

	const failures: Array<MapStageFailure | null> = [];
	const cleanupErrors: unknown[] = [];
	const readyEvents: Array<{ map: FakeMapInstance; reportSetupFailure: () => void }> = [];
	const idleMaps: FakeMapInstance[] = [];
	const styleLoadMaps: FakeMapInstance[] = [];
	const themeRepaintMaps: FakeMapInstance[] = [];
	let recoveringCount = 0;

	const propsState: {
		-readonly [K in keyof MapBootPropsSnapshot]: MapBootPropsSnapshot[K];
	} & {
		basemap: BasemapFile | null | undefined;
		theme: BasemapTheme;
		customAttribution: string | null;
	} = {
		camera,
		basemap: undefined,
		basemapLoader: async () => null,
		importers,
		theme: 'dark',
		interactive: true,
		customAttribution: null,
		locale: undefined,
		cameraValues: () => ({ center, zoom, bounds, maxBounds, fitPadding }),
		cameraInputs: () => ({ center, zoom, bounds, maxBounds, fitPadding }),
		onready: (map, reportSetupFailure) => {
			readyEvents.push({ map: map as unknown as FakeMapInstance, reportSetupFailure });
		},
		onrecovering: () => {
			recoveringCount += 1;
		},
		onidle: (map) => {
			idleMaps.push(map as unknown as FakeMapInstance);
		},
		onstyleload: (map) => {
			styleLoadMaps.push(map as unknown as FakeMapInstance);
		},
		onthemerepaint: (map) => {
			themeRepaintMaps.push(map as unknown as FakeMapInstance);
		},
		onerror: (failure) => {
			failures.push(failure);
		},
		oncleanupfailure: (error) => {
			cleanupErrors.push(error);
		},
		...initialProps,
	};

	const environment: MapBootEnvironment = {
		pmtilesRegistry: createPmtilesProtocolRegistry(),
		resolveStyle: (_manifest, basemap, theme) => {
			if (state.styleError) throw new Error('style failed');
			return {
				version: 8,
				name: basemap ? `vector-${basemap.url}-${theme}` : `minimal-${theme}`,
				sources: {},
				layers: [],
			} as StyleSpecification;
		},
		constructMap: (MapCtor, options) => new MapCtor(options),
		preflightWebgl: () => {
			state.preflightChecks += 1;
			if (!state.webglAvailable) throw new Error('WebGL2 is unavailable');
		},
		loseRuntimeContexts: () => {
			state.lostRuntimeContexts += 1;
		},
		createResizeObserver: (callback) => new FakeObserver(callback, state),
		captureRecoveryFocus: () => state.focus,
		restoreRecoveryFocus: (_runtime, _instance, focus) => {
			state.restoredFocuses.push(focus);
		},
		isTrustedContextRestored: (instance, value) => {
			const original = (
				value as { originalEvent?: { isTrusted?: boolean; target?: unknown } } | null
			)?.originalEvent;
			return Boolean(original?.isTrusted && original.target === instance.getCanvas());
		},
		reloadPage: () => {
			state.reloads += 1;
		},
		afterAttemptBump: async () => {
			hostContainer = document.createElement('div');
			await Promise.resolve();
		},
	};

	const boot = createMapBoot({
		readProps: () => propsState,
		readContainer: () => hostContainer,
		environment,
	});

	function releaseImports(): void {
		state.runtime.resolve();
		state.css.resolve();
		state.pmtiles.resolve();
	}

	async function bootToMap(): Promise<FakeMapInstance> {
		boot.mount();
		releaseImports();
		await flushMicrotasks();
		expect(state.maps.length).toBeGreaterThan(0);
		return state.maps.at(-1)!;
	}

	function setCameraProps(next: {
		bounds?: readonly number[];
		maxBounds?: readonly number[];
		fitPadding?: typeof fitPadding;
		center?: [number, number];
		zoom?: number;
	}): void {
		if ('bounds' in next) bounds = next.bounds;
		if ('maxBounds' in next) maxBounds = next.maxBounds;
		if ('fitPadding' in next) fitPadding = next.fitPadding!;
		if ('center' in next) center = next.center;
		if ('zoom' in next) zoom = next.zoom!;
		boot.syncCameraInputs(propsState.cameraValues(), propsState.cameraInputs);
	}

	return {
		boot,
		state,
		propsState,
		failures,
		cleanupErrors,
		readyEvents,
		idleMaps,
		styleLoadMaps,
		themeRepaintMaps,
		get recoveringCount() {
			return recoveringCount;
		},
		get hostContainer() {
			return hostContainer;
		},
		releaseImports,
		bootToMap,
		setCameraProps,
	};
}

describe('mapBoot retry classification and PMTiles protocol registry', () => {
	it('classifies importer and bounds failures as reload retries and all other faults as in-place', () => {
		expect(retryClassFor('importer')).toBe('reload');
		expect(retryClassFor('bounds')).toBe('reload');
		expect(retryClassFor('protocol')).toBe('in-place');
		expect(retryClassFor('style')).toBe('in-place');
		expect(retryClassFor('construct')).toBe('in-place');
		expect(retryClassFor('setup')).toBe('in-place');
	});

	it('shares one pending PMTiles registration across concurrent callers and clears only rejected attempts', async () => {
		const registry = createPmtilesProtocolRegistry();
		const gate = deferred<void>();
		let loads = 0;
		let registeredTile: unknown = null;
		const tile = () => Promise.resolve({ data: new Uint8Array() });
		const load = async () => {
			loads += 1;
			await gate.promise;
			return {
				Protocol: class {
					readonly tile = tile;
				},
				PMTiles: class {},
			} as unknown as typeof import('pmtiles');
		};
		let failuresRemaining = 1;
		const add = (_scheme: string, handler: unknown) => {
			if (failuresRemaining > 0) {
				failuresRemaining -= 1;
				throw new Error('register failed');
			}
			registeredTile = handler;
		};

		const first = registry.register(add, load);
		const second = registry.register(add, load);
		expect(loads).toBe(1);
		expect(registeredTile).toBeNull();
		gate.resolve();
		await expect(Promise.all([first, second])).rejects.toThrow('register failed');

		await registry.register(add, load);
		await registry.register(add, load);
		expect(loads).toBe(2);
		expect(registeredTile).toBe(tile);
	});
});

describe('mapBoot barrier order and failure recovery', () => {
	it('starts the abort-aware basemap load before vendor settlement and constructs only after every barrier', async () => {
		const basemapGate = deferred<BasemapFile | null>();
		let basemapSignal: AbortSignal | null = null;
		const h = createBootHarness({
			basemapLoader: ({ signal }) => {
				basemapSignal = signal;
				return basemapGate.promise;
			},
			locale: {
				'Map.Title': 'Interactive map',
				'AttributionControl.ToggleAttribution': 'Toggle attribution',
			},
		});

		h.boot.mount();
		await flushMicrotasks();
		expect(basemapSignal).toBeInstanceOf(AbortSignal);
		expect(h.boot.map).toBeNull();

		h.state.runtime.resolve();
		await flushMicrotasks();
		expect(h.boot.map).toBeNull();

		h.state.css.resolve();
		await flushMicrotasks();
		expect(h.boot.map).toBeNull();

		h.state.pmtiles.resolve();
		await flushMicrotasks();
		expect(h.boot.map).toBeNull();

		basemapGate.resolve(null);
		await flushMicrotasks();
		expect(h.boot.map).not.toBeNull();
		expect(h.state.maps[0]?.options.locale).toEqual({
			'Map.Title': 'Interactive map',
			'AttributionControl.ToggleAttribution': 'Toggle attribution',
		});
		expect(h.state.preflightChecks).toBe(1);
	});

	it('keeps a rejected basemap fail-soft and constructs with the minimal style', async () => {
		const h = createBootHarness({
			basemapLoader: async () => Promise.reject(new Error('offline')),
		});
		await h.bootToMap();
		expect(h.boot.activeFailure).toBeNull();
		expect(h.boot.activeStyleKey).toBe('minimal');
		expect(h.boot.map).not.toBeNull();
	});

	it('aborts an in-flight basemap on fatal importer failure and reloads once on guarded retry', async () => {
		const basemapGate = deferred<BasemapFile | null>();
		let basemapSignal: AbortSignal | null = null;
		const h = createBootHarness({
			basemapLoader: ({ signal }) => {
				basemapSignal = signal;
				return basemapGate.promise;
			},
		});
		h.state.runtimeError = new Error('runtime failed');
		h.boot.mount();
		await flushMicrotasks();
		expect(basemapSignal!.aborted).toBe(false);

		h.releaseImports();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('importer');
		expect(basemapSignal!.aborted).toBe(true);
		expect(h.state.maps).toHaveLength(0);

		const failure = h.failures.at(-1)!;
		await Promise.all([failure.retry(), failure.retry()]);
		expect(h.state.reloads).toBe(1);
		expect(h.state.constructorAttempts).toBe(0);
	});

	it('classifies protocol faults across import, Protocol ctor, and addProtocol, then succeeds on retry', async () => {
		const signals: AbortSignal[] = [];
		const h = createBootHarness({
			basemapLoader: ({ signal }) => {
				signals.push(signal);
				return Promise.resolve(null);
			},
		});
		h.state.pmtilesImportError = new Error('pmtiles import failed');
		h.boot.mount();
		h.releaseImports();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('protocol');
		expect(signals[0]?.aborted).toBe(true);

		h.state.pmtilesImportError = null;
		h.state.protocolConstructorFailures = 1;
		await h.failures.at(-1)!.retry();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('protocol');
		expect(signals[1]?.aborted).toBe(true);

		h.state.addProtocolFailures = 1;
		await h.failures.at(-1)!.retry();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('protocol');
		expect(signals[2]?.aborted).toBe(true);

		await h.failures.at(-1)!.retry();
		await flushMicrotasks();
		expect(h.boot.activeFailure).toBeNull();
		expect(h.boot.map).not.toBeNull();
		expect(signals[3]?.aborted).toBe(false);
		expect(h.state.successfulRegistrations).toBe(1);
	});

	it('gates out WebGL1-only contexts and clears partial constructor DOM before guarded retry', async () => {
		const h = createBootHarness();
		h.state.webglAvailable = false;
		h.boot.mount();
		h.releaseImports();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('construct');
		expect(h.state.constructorAttempts).toBe(0);
		expect(h.hostContainer.childElementCount).toBe(0);

		h.state.webglAvailable = true;
		h.state.constructFailures = 1;
		await h.failures.at(-1)!.retry();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('construct');
		expect(h.state.lostRuntimeContexts).toBe(1);
		expect(h.hostContainer.childElementCount).toBe(0);

		const failure = h.failures.at(-1)!;
		await Promise.all([failure.retry(), failure.retry()]);
		await flushMicrotasks();
		expect(h.boot.activeFailure).toBeNull();
		expect(h.state.maps).toHaveLength(1);
	});

	it('never starts importers on invalid bounds, recovers in-place when bounds arrive, and tears down if bounds vanish', async () => {
		const h = createBootHarness();
		h.setCameraProps({ bounds: [] });
		h.boot.mount();
		h.releaseImports();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('bounds');
		expect(h.state.constructorAttempts).toBe(0);

		h.setCameraProps({ bounds: [-123.3, 49.0, -122.5, 49.4] });
		await flushMicrotasks();
		expect(h.boot.activeFailure).toBeNull();
		expect(h.state.maps).toHaveLength(1);
		const first = h.state.maps[0]!;

		h.setCameraProps({ bounds: [] });
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('bounds');
		expect(first.removed).toBe(true);
		expect(h.boot.map).toBeNull();

		h.setCameraProps({ bounds: [138.9, 35.4, 140.1, 36.0] });
		await flushMicrotasks();
		expect(h.boot.activeFailure).toBeNull();
		expect(h.state.maps).toHaveLength(2);
		expect(h.state.maps[1]!.options.bounds).toEqual([
			[138.9, 35.4],
			[140.1, 36.0],
		]);
	});

	it('routes setup failures and generation-bound reporters through cleanup without letting stale reporters fire', async () => {
		let failReady = true;
		const h = createBootHarness({
			onready: (map, reportSetupFailure) => {
				h.readyEvents.push({ map: map as unknown as FakeMapInstance, reportSetupFailure });
				if (failReady) throw new Error('foreground unavailable');
			},
		});
		const first = await h.bootToMap();
		first.emit('load');
		expect(h.boot.activeFailure?.kind).toBe('setup');
		expect(first.removed).toBe(true);

		failReady = false;
		await h.failures.at(-1)!.retry();
		await flushMicrotasks();
		const second = h.state.maps[1]!;
		second.emit('load');
		expect(h.boot.activeFailure).toBeNull();

		// Stale reporter from generation 0 is ignored; current reporter fails generation 1.
		h.readyEvents[0]!.reportSetupFailure();
		expect(h.boot.activeFailure).toBeNull();
		h.readyEvents[1]!.reportSetupFailure();
		expect(h.boot.activeFailure?.kind).toBe('setup');
		expect(second.removed).toBe(true);
	});

	it('suppresses consumer onready when webglcontextrestored listener registration fails during load', async () => {
		const h = createBootHarness();
		const map = await h.bootToMap();
		h.state.setupFailure = 'on:webglcontextrestored';

		map.emit('load');
		expect(h.readyEvents).toHaveLength(0);
		expect(h.boot.activeFailure?.kind).toBe('setup');
		expect(map.removed).toBe(true);
		expect(map.listenerCount('webglcontextrestored')).toBe(0);
	});
});

describe('mapBoot teardown order, fault isolation, and style/theme updates', () => {
	it('releases consumer before stage listeners, style reset, and map removal even under simultaneous faults', async () => {
		const errors = {
			observer: new Error('observer disconnect failed'),
			owner: new Error('owner release failed'),
			listener: new Error('styledata off failed'),
			control: new Error('control remove failed'),
			style: new Error('style reset failed'),
			remove: new Error('map remove failed'),
		};
		const order: string[] = [];
		const h = createBootHarness({
			onbeforeremove: () => {
				order.push('consumer');
				throw errors.owner;
			},
		});
		const map = await h.bootToMap();
		h.state.observerDisconnectFailure = errors.observer;
		h.state.offCleanupFailure = { type: 'styledata', error: errors.listener };
		h.state.controlCleanupFailure = { error: errors.control, phase: 'before' };
		h.state.setStyleCleanupFailure = errors.style;
		h.state.removeCleanupFailure = errors.remove;

		h.boot.unmount();

		expect(order[0]).toBe('consumer');
		expect(h.state.events).toContain('map:remove');
		expect(h.state.observers[0]?.connected).toBe(false);
		expect(map.controls).toHaveLength(0);
		expect(h.state.controlListenerCount).toBe(0);
		for (const type of MAP_LISTENER_TYPES) expect(map.listenerCount(type)).toBe(0);
		expect(map.styleAttached).toBe(false);
		expect(map.removed).toBe(true);
		expect(h.cleanupErrors).toEqual([
			errors.observer,
			errors.owner,
			errors.control,
			errors.listener,
			errors.style,
			errors.remove,
		]);
	});

	it('separates theme repaint from genuine basemap style swaps and cleans pending style.load listeners', async () => {
		const h = createBootHarness();
		const map = await h.bootToMap();

		// Theme change with undefined basemap repaints without setStyle.
		h.propsState.theme = 'light';
		h.boot.syncStyle(undefined, 'light');
		expect(h.boot.activeTheme).toBe('light');
		expect(map.styleHistory).toHaveLength(0);
		expect(h.themeRepaintMaps).toEqual([map]);
		expect(h.styleLoadMaps).toEqual([]);

		// Genuine basemap swap calls setStyle and waits for style.load.
		const nextBasemap: BasemapFile = {
			url: 'https://example.com/city.pmtiles',
			attribution: 'Example',
			generated_utc: '2026-07-31T00:00:00Z' as IsoUtc,
		};
		const releasePending = h.boot.syncStyle(nextBasemap, 'light');
		expect(map.styleHistory).toHaveLength(1);
		expect(map.listenerCount('style.load')).toBe(1);
		expect(h.styleLoadMaps).toEqual([]);

		map.emit('style.load');
		expect(h.styleLoadMaps).toEqual([map]);
		expect(map.listenerCount('style.load')).toBe(0);
		releasePending?.();
	});

	it('updates custom attribution in place without rebuilding the map and collapses populated attribution once', async () => {
		const h = createBootHarness({ customAttribution: 'Last update: unknown.' });
		const map = await h.bootToMap();
		expect(map.controlPositions[0]?.position).toBe('bottom-right');
		expect(map.controls[0]?.options.customAttribution).toBe('Last update: unknown.');

		h.boot.syncAttribution('Updates & notices: 2026-11-24.');
		expect(h.state.maps).toEqual([map]);
		expect(map.controls).toHaveLength(1);
		expect(map.controls[0]?.options.customAttribution).toBe('Updates &amp; notices: 2026-11-24.');
		expect(h.state.controlListenerCount).toBe(5);

		const details = map.controls[0]!.container!;
		expect(collapsePopulatedAttribution(h.hostContainer)).toBe(false);
		details.classList.remove('maplibregl-attrib-empty');
		map.emit('sourcedata');
		expect(details.open).toBe(false);
		expect(details.classList.contains('maplibregl-compact-show')).toBe(false);
		expect(map.listenerCount('styledata')).toBe(0);
		expect(map.listenerCount('sourcedata')).toBe(0);
	});
});

describe('mapBoot trusted native recovery and camera ownership', () => {
	function restoreEvent(map: FakeMapInstance, trusted = true) {
		return { originalEvent: { isTrusted: trusted, target: map.canvas } };
	}

	it('ignores untrusted context events, awaits one consumer release, preserves recovery view and focus, and suppresses stale idle', async () => {
		const releaseGate = deferred<void>();
		let consumerReleases = 0;
		const h = createBootHarness({
			onbeforeremove: () => {
				consumerReleases += 1;
				return releaseGate.promise;
			},
		});
		const first = await h.bootToMap();
		first.emit('load');
		first.emit('movestart', { cameraIntent: 'focus' });
		h.state.focus = { kind: 'canvas' };

		// Untrusted or malformed events do nothing.
		first.emit('webglcontextrestored', {});
		first.emit('webglcontextrestored', restoreEvent(first, false));
		await flushMicrotasks();
		expect(h.recoveringCount).toBe(0);
		expect(h.state.maps).toHaveLength(1);

		// Trusted event queues one recovery and awaits consumer release.
		first.emit('webglcontextrestored', restoreEvent(first, true));
		first.emit('webglcontextrestored', restoreEvent(first, true));
		await flushMicrotasks();
		expect(h.recoveringCount).toBe(1);
		expect(consumerReleases).toBe(1);
		expect(h.boot.activeRecoveryView).toMatchObject({
			center: [-73.61, 45.53],
			zoom: 11,
			bearing: 31,
			pitch: 22,
			roll: 7,
			owner: 'focus',
			focus: { kind: 'canvas' },
		});

		// Old map idle while recovery is pending must be ignored.
		first.emit('idle');
		expect(h.idleMaps).toEqual([]);

		releaseGate.resolve();
		await flushMicrotasks(12);
		expect(first.removed).toBe(true);
		expect(h.state.maps).toHaveLength(2);
		const second = h.state.maps[1]!;
		expect(second.cameraOps).toContainEqual({
			kind: 'jumpTo',
			payload: {
				center: [-73.61, 45.53],
				zoom: 11,
				bearing: 31,
				pitch: 22,
				roll: 7,
				padding: { top: 10, right: 20, bottom: 30, left: 40 },
			},
		});

		second.emit('load');
		second.emit('idle');
		await flushMicrotasks();
		expect(h.idleMaps).toEqual([second]);
		expect(h.boot.activeRecoveryView).toBeNull();
		expect(h.state.restoredFocuses).toEqual([{ kind: 'canvas' }]);
	});

	it('retains the recovery view across a consumer setup failure before idle and aborts recovery if unmounted during release', async () => {
		const h = createBootHarness();
		const first = await h.bootToMap();
		first.emit('load');
		first.emit('webglcontextrestored', restoreEvent(first, true));
		await flushMicrotasks(12);
		const second = h.state.maps[1]!;
		second.emit('load');

		// Setup fails before idle: activeRecoveryView must survive into retry.
		h.readyEvents[1]!.reportSetupFailure();
		expect(h.boot.activeFailure?.kind).toBe('setup');
		expect(h.boot.activeRecoveryView).not.toBeNull();

		await h.failures.at(-1)!.retry();
		await flushMicrotasks(12);
		expect(h.state.maps).toHaveLength(3);
		expect(h.state.maps[2]!.cameraOps).toContainEqual({
			kind: 'jumpTo',
			payload: {
				center: [-73.61, 45.53],
				zoom: 11,
				bearing: 31,
				pitch: 22,
				roll: 7,
				padding: { top: 10, right: 20, bottom: 30, left: 40 },
			},
		});

		// Unmount during async consumer release creates no late map.
		const releaseGate = deferred<void>();
		h.propsState.onbeforeremove = () => releaseGate.promise;
		const third = h.state.maps[2]!;
		third.emit('load');
		third.emit('webglcontextrestored', restoreEvent(third, true));
		await flushMicrotasks();
		h.boot.unmount();
		releaseGate.resolve();
		await flushMicrotasks(12);
		expect(h.state.maps).toHaveLength(3);
	});

	it('respects camera ownership across fit-owned layout updates versus user/focus moves', async () => {
		const h = createBootHarness();
		const map = await h.bootToMap();
		// First sync after boot skips redundant refit; second applies changed fitPadding.
		h.setCameraProps({ fitPadding: 40 });
		expect(map.cameraOps.filter((op) => op.kind === 'fitBounds')).toHaveLength(0);

		h.setCameraProps({ fitPadding: 64 });
		expect(map.cameraOps.filter((op) => op.kind === 'fitBounds')).toHaveLength(1);

		// User wheel move claims camera; subsequent layout change must not fitBounds.
		map.emit('movestart', { originalEvent: { type: 'wheel' } });
		h.setCameraProps({ fitPadding: 96 });
		expect(map.cameraOps.filter((op) => op.kind === 'fitBounds')).toHaveLength(1);
	});

	it('carries provider licence attribution byte-for-byte and omits the attribution key without a licence', async () => {
		const licence = 'Open Data Licence - City Transit, CC BY 4.0 (2026)';
		const withLicence = createBootHarness({ customAttribution: licence });
		const mapWithLicence = await withLicence.bootToMap();
		expect(mapWithLicence.controlPositions).toHaveLength(1);
		expect(mapWithLicence.controlPositions[0]!.position).toBe('bottom-right');
		expect(mapWithLicence.controls[0]!.options).toEqual({
			compact: true,
			customAttribution: licence,
		});

		const withoutLicence = createBootHarness({ customAttribution: null });
		const mapWithoutLicence = await withoutLicence.bootToMap();
		expect(mapWithoutLicence.controlPositions[0]!.position).toBe('bottom-right');
		expect('customAttribution' in mapWithoutLicence.controls[0]!.options).toBe(false);
	});

	it('keeps a copied ResizeObserver callback inert after teardown', async () => {
		const h = createBootHarness();
		const map = await h.bootToMap();
		const observer = h.state.observers[0]!;
		const copiedCallback = observer.callback;
		h.boot.unmount();

		expect(observer.connected).toBe(false);
		copiedCallback();
		expect(map.resizeCount).toBe(0);
		expect(map.cameraOps).toEqual([]);
	});

	it('uses the normalized constructor viewport as the first fit with zero boot fitBounds and requests a desynchronized canvas without overriding native DPR', async () => {
		const h = createBootHarness();
		h.setCameraProps({
			bounds: STAGE_BOUNDS,
			fitPadding: { top: 12, right: 24, bottom: 36, left: 48 },
		});
		const map = await h.bootToMap();
		map.emit('load');
		map.emit('idle');
		await flushMicrotasks();

		expect(map.options.bounds).toEqual([
			[-74, 45],
			[-73, 46],
		]);
		expect(map.options.fitBoundsOptions).toMatchObject({
			padding: { top: 12, right: 24, bottom: 36, left: 48 },
		});
		expect(map.cameraOps.filter((op) => op.kind === 'fitBounds')).toHaveLength(0);
		expect(map.options.canvasContextAttributes).toMatchObject({ desynchronized: true });
		expect('pixelRatio' in map.options).toBe(false);
	});

	it('re-derives constructor viewport and fit padding from retry-time props after a failure', async () => {
		const h = createBootHarness();
		h.state.constructFailures = 1;
		h.setCameraProps({ bounds: [-74, 45, -73, 46], fitPadding: 20 });
		h.boot.mount();
		h.releaseImports();
		await flushMicrotasks();
		expect(h.boot.activeFailure?.kind).toBe('construct');

		h.setCameraProps({ bounds: [-123.3, 49.0, -122.5, 49.4], fitPadding: 72 });
		await h.failures.at(-1)!.retry();
		await flushMicrotasks();

		expect(h.state.maps).toHaveLength(1);
		expect(h.state.maps[0]!.options.bounds).toEqual([
			[-123.3, 49.0],
			[-122.5, 49.4],
		]);
		expect(h.state.maps[0]!.options.fitBoundsOptions).toMatchObject({ padding: 72 });
	});

	it('disposes camera ownership listeners with the owning boot attempt', async () => {
		const h = createBootHarness();
		const map = await h.bootToMap();
		expect(map.listenerCount('movestart')).toBe(1);
		expect(map.listenerCount('boxzoomend')).toBe(1);

		h.boot.unmount();
		expect(map.listenerCount('movestart')).toBe(0);
		expect(map.listenerCount('boxzoomend')).toBe(0);
	});

	it('keeps a user-owned camera through changed fit inputs during trusted recovery', async () => {
		const h = createBootHarness();
		const first = await h.bootToMap();
		first.emit('load');
		first.emit('idle');
		// User claims camera via wheel interaction and moves to a custom view.
		first.emit('movestart', { originalEvent: { type: 'wheel' } });
		first.center = { lng: -73.55, lat: 45.5 };
		first.zoom = 14.5;
		first.bearing = 42;
		first.pitch = 18;

		const releaseGate = deferred<void>();
		h.propsState.onbeforeremove = () => releaseGate.promise;
		first.emit('webglcontextrestored', restoreEvent(first, true));
		await flushMicrotasks();

		// Fit inputs change while recovery is awaiting consumer release (same provider bounds).
		h.setCameraProps({ fitPadding: 96, center: [-73.5, 45.55], zoom: 12 });
		releaseGate.resolve();
		await flushMicrotasks(16);

		expect(h.state.maps).toHaveLength(2);
		const recovered = h.state.maps[1]!;
		expect(recovered.cameraOps).toContainEqual({
			kind: 'jumpTo',
			payload: {
				center: [-73.55, 45.5],
				zoom: 14.5,
				bearing: 42,
				pitch: 18,
				roll: 7,
				padding: { top: 10, right: 20, bottom: 30, left: 40 },
			},
		});
		expect(recovered.cameraOps.filter((op) => op.kind === 'fitBounds')).toHaveLength(0);
	});

	it('retries the exact listener receipt when registration and the first rollback both throw', async () => {
		const h = createBootHarness();
		const rollbackError = new Error('load off failed before removal');
		h.state.setupFailure = 'on:load';
		h.state.offCleanupFailure = { type: 'load', error: rollbackError, phase: 'before' };

		h.boot.mount();
		h.releaseImports();
		await flushMicrotasks();

		expect(h.boot.activeFailure?.kind).toBe('setup');
		const map = h.state.maps[0]!;
		const registeredLoad = map.registrations.find(([type]) => type === 'load');
		expect(registeredLoad).toBeDefined();
		expect(map.listenerCount('load')).toBe(0);
		expect(map.offHistory.filter(([type]) => type === 'load')).toEqual([
			registeredLoad,
			registeredLoad,
		]);
		expect(map.removed).toBe(true);
	});

	it('observes a rejected consumer teardown thenable and contains synchronous and rejected cleanup reporter faults', async () => {
		// 1. Rejected thenable from onbeforeremove.
		const releaseError = new Error('async consumer release failed');
		const rejectedThenable = {
			then(
				_onfulfilled?: ((value: unknown) => unknown) | null,
				onrejected?: ((reason: unknown) => unknown) | null,
			) {
				onrejected?.(releaseError);
			},
		};
		const h1 = createBootHarness({
			onbeforeremove: () => rejectedThenable as unknown as Promise<void>,
		});
		const map1 = await h1.bootToMap();
		h1.boot.unmount();
		await flushMicrotasks();
		expect(h1.cleanupErrors).toEqual([releaseError]);
		expect(map1.removed).toBe(true);
		expect(map1.styleAttached).toBe(false);
		for (const type of MAP_LISTENER_TYPES) expect(map1.listenerCount(type)).toBe(0);

		// 2. Synchronous cleanup reporter throw and rejected cleanup reporter promise both fall back cleanly.
		const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const syncRelease = new Error('owner release failed sync');
			const syncReporter = new Error('cleanup reporter threw');
			const h2 = createBootHarness({
				onbeforeremove: () => {
					throw syncRelease;
				},
				oncleanupfailure: () => {
					throw syncReporter;
				},
			});
			const map2 = await h2.bootToMap();
			expect(() => h2.boot.unmount()).not.toThrow();
			expect(map2.removed).toBe(true);
			expect(map2.styleAttached).toBe(false);
			const syncCall = consoleSpy.mock.calls.find(
				(call) => call[0] === 'MapStage cleanup reporter failed',
			);
			expect(syncCall?.[1]).toBeInstanceOf(AggregateError);
			expect((syncCall?.[1] as AggregateError).errors).toEqual([syncRelease, syncReporter]);

			consoleSpy.mockClear();
			const asyncRelease = new Error('owner release failed async');
			const asyncReporter = new Error('cleanup reporter rejected');
			const reporterGate = deferred<void>();
			void reporterGate.promise.catch(() => {});
			const h3 = createBootHarness({
				onbeforeremove: () => {
					throw asyncRelease;
				},
				oncleanupfailure: () => reporterGate.promise,
			});
			const map3 = await h3.bootToMap();
			expect(() => h3.boot.unmount()).not.toThrow();
			reporterGate.reject(asyncReporter);
			await flushMicrotasks();
			expect(map3.removed).toBe(true);
			const asyncCall = consoleSpy.mock.calls.find(
				(call) => call[0] === 'MapStage cleanup reporter failed',
			);
			expect(asyncCall?.[1]).toBeInstanceOf(AggregateError);
			expect((asyncCall?.[1] as AggregateError).errors).toEqual([asyncRelease, asyncReporter]);
		} finally {
			consoleSpy.mockRestore();
		}
	});

	it('contains and reports style-load disposer faults both inside the callback and on a superseding swap', async () => {
		const basemap = (suffix: string): BasemapFile => ({
			url: `https://example.com/city-${suffix}.pmtiles`,
			attribution: 'Example',
			generated_utc: '2026-07-31T00:00:00Z' as IsoUtc,
		});

		// Case A: style.load callback disposer throws after mutation; onstyleload still delivers.
		const hA = createBootHarness();
		const mapA = await hA.bootToMap();
		hA.boot.syncStyle(null, 'dark');
		hA.boot.syncStyle(basemap('a'), 'dark');
		expect(mapA.listenerCount('style.load')).toBe(1);
		const callbackFault = new Error('style.load off failed in callback');
		hA.state.offCleanupFailure = { type: 'style.load', error: callbackFault };
		expect(() => mapA.emit('style.load')).not.toThrow();
		expect(hA.styleLoadMaps).toEqual([mapA]);
		expect(hA.cleanupErrors).toEqual([callbackFault]);
		expect(mapA.listenerCount('style.load')).toBe(0);
		hA.boot.unmount();
		expect(mapA.removed).toBe(true);

		// Case B: pending style.load effect-disposer throws when superseded by a newer swap.
		const hB = createBootHarness();
		const mapB = await hB.bootToMap();
		hB.boot.syncStyle(null, 'dark');
		const cleanupFirstSwap = hB.boot.syncStyle(basemap('first'), 'dark');
		expect(mapB.listenerCount('style.load')).toBe(1);
		const swapFault = new Error('pending style.load off failed on swap');
		hB.state.offCleanupFailure = { type: 'style.load', error: swapFault };
		expect(() => cleanupFirstSwap?.()).not.toThrow();
		expect(hB.cleanupErrors).toEqual([swapFault]);
		expect(mapB.listenerCount('style.load')).toBe(0);

		const cleanupSecondSwap = hB.boot.syncStyle(basemap('second'), 'dark');
		expect(mapB.listenerCount('style.load')).toBe(1);
		mapB.emit('style.load');
		expect(hB.styleLoadMaps).toEqual([mapB]);
		expect(mapB.listenerCount('style.load')).toBe(0);
		cleanupSecondSwap?.();
	});
});
