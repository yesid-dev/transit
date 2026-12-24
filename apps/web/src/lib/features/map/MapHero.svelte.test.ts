import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { settled, tick } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type {
	MapStage,
	VehicleMotionController,
	VehicleOverlay,
	VehicleSpriteReceipt,
} from '#lib/components/map/index.ts';
import { createVehicleMotionController } from '#lib/components/map/index.ts';
import type { FilterState } from '#lib/filters/index.ts';
import type { PublicProvider } from '#lib/providers/providers.ts';
import type { IsoUtc, RouteFile, Vehicle } from '#lib/schemas/index.ts';
import { motionMode } from '#lib/stores/index.ts';
import MapHero from './__fixtures__/MapHeroRailHarness.svelte';
import MapHeroNavigationHarness from '../../../routes/__fixtures__/MapHeroNavigationHarness.svelte';
import { mapHeroReceiptSignals } from './__fixtures__/MapHeroReceiptSignals.svelte';
import MapStageStub from './__fixtures__/MapStageStub.svelte';
import { createMapLayerFeedController } from './mapLayerModules';
import {
	createMapLibreSessionPort,
	type MapSessionLivePort,
	type MapSessionMapPort,
} from './mapSession';
import { parseMapViewHint } from './mapViewHint';

const UTC = '2026-06-20T12:00:00Z' as IsoUtc;

const envState = vi.hoisted(() => {
	let locale: 'en' | 'fr' = 'en';
	let isDesktop = false;
	let provider: PublicProvider | undefined;
	let currentHref = 'http://localhost/map';
	const visitedUrls: string[] = [];
	let publishPage: (href: string, state: Readonly<Record<string, unknown>>) => void = () => {};
	let gotoOverride: ((target: string, options?: unknown) => Promise<void>) | null = null;

	function navigateTo(target: string, options?: unknown): Promise<void> {
		if (gotoOverride) {
			const handler = gotoOverride;
			gotoOverride = null;
			return handler(target, options);
		}
		const next = new URL(target, currentHref).href;
		currentHref = next;
		visitedUrls.push(next);
		publishPage(next, {});
		return Promise.resolve();
	}

	return {
		get locale() {
			return locale;
		},
		set locale(next: 'en' | 'fr') {
			locale = next;
		},
		get isDesktop() {
			return isDesktop;
		},
		set isDesktop(next: boolean) {
			isDesktop = next;
		},
		get provider() {
			return provider;
		},
		set provider(next: PublicProvider | undefined) {
			provider = next;
		},
		get currentHref() {
			return currentHref;
		},
		get visitedUrls() {
			return visitedUrls;
		},
		setPageUrl(href: string) {
			currentHref = href;
			publishPage(href, {});
		},
		installPublisher(fn: (href: string, state: Readonly<Record<string, unknown>>) => void) {
			publishPage = fn;
		},
		setNextGoto(fn: ((target: string, options?: unknown) => Promise<void>) | null) {
			gotoOverride = fn;
		},
		goto: navigateTo,
		reset() {
			locale = 'en';
			isDesktop = false;
			provider = undefined;
			currentHref = 'http://localhost/map';
			visitedUrls.length = 0;
			gotoOverride = null;
			publishPage(currentHref, {});
		},
	};
});

vi.mock('$app/state', async () => {
	const { createPageState } = await import('../../../tests/pageState.svelte.ts');
	const pageValue = (url: URL, state: Readonly<Record<string, unknown>> = {}) => ({
		url,
		params: {},
		route: { id: '/map' },
		status: 200,
		error: null,
		data: {},
		form: null,
		state,
	});
	const page = createPageState(pageValue(new URL('http://localhost/map')));
	envState.installPublisher((href, state) => page.set(pageValue(new URL(href), state)));
	return { page: page.page };
});

vi.mock('$app/navigation', () => ({
	goto: (target: string, options?: unknown) => envState.goto(target, options),
	beforeNavigate: () => () => {},
	onNavigate: () => () => {},
	afterNavigate: () => () => {},
}));

vi.mock('$app/env/public', async () => ({
	...(await import('../../../tests/publicEnv.ts')).PUBLIC_ENV,
}));

vi.mock('#lib/i18n/index.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/i18n/index.ts')>();
	return { ...actual, getLocale: () => envState.locale };
});

vi.mock('@yesid/ui/state', async (importOriginal) => ({
	...(await importOriginal<typeof import('@yesid/ui/state')>()),
	clock: (await import('./__fixtures__/MapHeroReceiptSignals.svelte')).mapHeroReceiptSignals.clock,
	desktop: {
		get current() {
			return envState.isDesktop;
		},
	},
	theme: { current: 'dark' },
}));

vi.mock('#lib/live/boot.ts', () => ({
	getV1Context: () => ({
		provider: envState.provider,
		manifest: {
			provider: 'fixture',
			city: 'Fixture City',
			bbox: [-74.1, 45.25, -73.2, 45.75],
			tz: 'America/Toronto',
			files: { live: { ttl_s: 30 } },
		},
		labels: {},
		lang: envState.locale,
	}),
}));

const FIXTURE_VEHICLE: Vehicle = {
	id: 'bus-1',
	trip: 'assigned-trip',
	lat: 45.51,
	lon: -73.57,
	status: 'on_time',
	updated_utc: UTC,
	route: '24',
	next_stop: 'stop-1',
};

const SECOND_GENERATION_VEHICLE: Vehicle = {
	id: 'bus-2',
	trip: 'second-trip',
	lat: 45.52,
	lon: -73.58,
	status: 'late',
	updated_utc: '2026-06-20T12:00:30Z' as IsoUtc,
	route: '55',
	next_stop: 'stop-2',
};

const FIXTURE_STOPS = [
	{
		id: 'stop-1',
		name: 'Sherbrooke / Saint-Denis',
		code: '52618',
		lat: 45.51,
		lon: -73.57,
		routes: ['24'],
	},
	{
		id: 'stop-2',
		name: 'Clark / Rachel',
		code: '52619',
		lat: 45.512,
		lon: -73.572,
		routes: ['24'],
	},
];

function fixtureRouteFile(id: string): RouteFile {
	return {
		id,
		generated_utc: UTC,
		directions: [
			{
				dir: 0,
				shape: {
					type: 'LineString',
					coordinates: [
						[-73.58, 45.51],
						[-73.56, 45.51],
					],
				},
			},
		],
	};
}

interface StubPortOptions {
	readonly useRealMotionController?: boolean;
	readonly deferStopsIndex?: boolean;
	readonly initialAlerts?: MapSessionLivePort['live']['alerts'];
}

function createStubPorts(options: StubPortOptions = {}) {
	let activeLeases = 0;
	let leaseSubscriptions = 0;
	let liveRunning = false;
	let liveStopError: Error | null = null;
	let leaseReleaseError: Error | null = null;
	let overlayDraws = 0;
	let lastMotionOptions: { animate?: boolean } | null = null;
	let lastFilter: FilterState | null = null;
	const bulkFeeds = { routes: 0, stops: 0, vehicles: 0 };
	const requestedRoutes: Array<{ id: string; via: 'selection' | 'prefetch' }> = [];
	const routeCache = new Map<string, RouteFile>();
	const focusedCoords: Array<{
		coord: [number, number];
		minZoom: number;
		animate?: boolean;
		insets?: unknown;
	}> = [];
	const basePort = createMapLibreSessionPort();

	let resolveDeferredStops: (() => void) | null = null;
	const stopsGate = options.deferStopsIndex
		? new Promise<void>((resolve) => {
				resolveDeferredStops = resolve;
			})
		: null;

	const mapPort: MapSessionMapPort = {
		...basePort,
		retint(map) {
			const raw = map as unknown as {
				addSource(id: string, source: { setData: (data: unknown) => void }): void;
			};
			raw.addSource('route-lines', {
				setData: () => {
					bulkFeeds.routes += 1;
				},
			});
			raw.addSource('stops', {
				setData: () => {
					bulkFeeds.stops += 1;
				},
			});
			return {
				sprites: {} as VehicleSpriteReceipt,
				pin: { width: 44, height: 60 } as ImageData,
			};
		},
		createLayerFeed() {
			const realFeed = createMapLayerFeedController();
			return {
				feed(map, ctx, revision) {
					lastFilter = ctx.vehicles.filter;
					realFeed.feed(map, ctx, revision);
				},
			};
		},
		createMotionController(publish) {
			if (options.useRealMotionController) {
				const real = createVehicleMotionController({}, publish);
				return {
					set(features, opts) {
						bulkFeeds.vehicles += 1;
						lastMotionOptions = opts ? { animate: opts.animate } : null;
						real.set(features, opts);
					},
					destroy() {
						real.destroy();
					},
				} as VehicleMotionController;
			}
			return {
				set(features, opts) {
					bulkFeeds.vehicles += 1;
					lastMotionOptions = opts ? { animate: opts.animate } : null;
					publish(features);
				},
				destroy() {},
			} as VehicleMotionController;
		},
		createOverlay(map, _sprites, _pin, onPaint) {
			const receipt = {
				generation: 1,
				drawSequence: 0,
				projectedCount: 0,
				paintedBodyCount: 0,
				transform: '',
				drawable: false,
				destroyed: false,
			};
			return {
				receipt,
				draw(features: Parameters<VehicleOverlay['draw']>[0]) {
					overlayDraws += 1;
					receipt.drawSequence += 1;
					receipt.drawable = true;
					receipt.projectedCount = features.features.length;
					onPaint?.(receipt);
				},
				redraw() {
					receipt.drawSequence += 1;
				},
				setScene() {
					return false;
				},
				setSprites() {},
				pick() {
					return (map as unknown as { overlayPick?: () => string | null }).overlayPick?.() ?? null;
				},
				hold() {},
				resume() {},
				destroy() {},
			} as unknown as VehicleOverlay;
		},
		focusCoordinate(
			_map: MapLibreMap | null,
			coord: [number, number],
			minZoom: number,
			focusOptions?: { readonly animate?: boolean; readonly insets?: unknown },
		) {
			focusedCoords.push({
				coord,
				minZoom,
				...(focusOptions?.animate !== undefined ? { animate: focusOptions.animate } : {}),
				...(focusOptions?.insets !== undefined ? { insets: focusOptions.insets } : {}),
			});
			return true;
		},
		fitRouteBounds: () => true,
	};

	const currentVehicles = (): Vehicle[] =>
		mapHeroReceiptSignals.vehiclesGeneration === UTC
			? [FIXTURE_VEHICLE]
			: [
					{
						...FIXTURE_VEHICLE,
						lat: 45.51,
						lon: -73.568,
						updated_utc: mapHeroReceiptSignals.vehiclesGeneration as IsoUtc,
					},
					SECOND_GENERATION_VEHICLE,
				];

	const liveStore: MapSessionLivePort['live'] = {
		sourceDate: null,
		get vehicles() {
			return {
				generated_utc: mapHeroReceiptSignals.vehiclesGeneration as IsoUtc,
				vehicles: currentVehicles(),
			};
		},
		alerts: options.initialAlerts ?? { generated_utc: UTC, alerts: [] },
		get index() {
			const list = currentVehicles();
			return {
				byVehicleId: new Map(list.map((v) => [v.id, v])),
				byTripId: new Map(),
				byStopId: new Map(),
				vehiclesByRoute: new Map([
					['24', new Set([FIXTURE_VEHICLE.id])],
					...(list.length > 1 ? ([['55', new Set([SECOND_GENERATION_VEHICLE.id])]] as const) : []),
				]),
				vehiclesByStop: new Map([['stop-1', new Set([FIXTURE_VEHICLE.id])]]),
			};
		},
		get familyStates() {
			return {
				vehicles: {
					phase: 'ready' as const,
					active: true,
					lastGoodAt: Date.parse('2026-06-20T12:00:30Z'),
					retainedGeneration: mapHeroReceiptSignals.vehiclesGeneration as IsoUtc,
					health: {
						state: 'live' as const,
						age: { seconds: 30, timestamp: null, source: 'publication' as const },
					},
					error: null,
					successRevision: 1,
				},
				trips: {
					phase: 'idle' as const,
					active: false,
					lastGoodAt: null,
					retainedGeneration: null,
					health: { state: 'never-loaded' as const },
					error: null,
					successRevision: 0,
				},
				departures: {
					phase: 'idle' as const,
					active: false,
					lastGoodAt: null,
					retainedGeneration: null,
					health: { state: 'never-loaded' as const },
					error: null,
					successRevision: 0,
				},
				alerts: {
					phase: 'ready' as const,
					active: true,
					lastGoodAt: Date.parse('2026-06-20T12:00:30Z'),
					retainedGeneration: UTC,
					health: {
						state: 'live' as const,
						age: { seconds: 30, timestamp: null, source: 'publication' as const },
					},
					error: null,
					successRevision: 1,
				},
				network: {
					phase: 'idle' as const,
					active: false,
					lastGoodAt: null,
					retainedGeneration: null,
					health: { state: 'never-loaded' as const },
					error: null,
					successRevision: 0,
				},
			};
		},
		start() {
			liveRunning = true;
		},
		stop() {
			liveRunning = false;
			if (liveStopError) {
				const err = liveStopError;
				liveStopError = null;
				throw err;
			}
		},
		setTripScope() {},
		subscribeFamilies() {
			activeLeases += 1;
			leaseSubscriptions += 1;
			let active = true;
			return () => {
				if (!active) return;
				if (leaseReleaseError) {
					const err = leaseReleaseError;
					leaseReleaseError = null;
					throw err;
				}
				active = false;
				activeLeases = Math.max(0, activeLeases - 1);
			};
		},
	};

	const livePort: Partial<MapSessionLivePort> = {
		live: liveStore,
		clock: mapHeroReceiptSignals.clock,
		repositories: {
			getRoute: async (id) => {
				const cached = routeCache.get(id);
				if (cached) return cached;
				requestedRoutes.push({ id, via: 'selection' });
				const route = fixtureRouteFile(id);
				routeCache.set(id, route);
				return route;
			},
			getRoutesIndex: async () => ({
				generated_utc: UTC,
				routes: [
					{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
					{ id: '55', short: '55', long: 'Saint-Laurent', type: 3 },
				],
			}),
			getStopsIndexSlim: async () => {
				if (stopsGate) await stopsGate;
				return { generated_utc: UTC, stops: FIXTURE_STOPS };
			},
			getMapRoutes: async (ids) =>
				ids.map((id) => {
					const cached = routeCache.get(id);
					if (cached) return cached;
					requestedRoutes.push({ id, via: 'prefetch' });
					const route = fixtureRouteFile(id);
					routeCache.set(id, route);
					return route;
				}),
			getMapRouteDirections: async () => ({}),
			getBasemap: async () => null,
		},
	};

	return {
		stage: MapStageStub as unknown as typeof MapStage,
		mapPort,
		livePort,
		focusedCoords,
		requestedRoutes,
		bulkFeeds,
		resolveStops: () => resolveDeferredStops?.(),
		setLiveStopError(err: Error | null) {
			liveStopError = err;
		},
		setLeaseReleaseError(err: Error | null) {
			leaseReleaseError = err;
		},
		get overlayDraws() {
			return overlayDraws;
		},
		get lastMotionOptions() {
			return lastMotionOptions;
		},
		get lastFilter() {
			return lastFilter;
		},
		get leaseSubscriptions() {
			return leaseSubscriptions;
		},
		get activeLeases() {
			return activeLeases;
		},
		get liveRunning() {
			return liveRunning;
		},
	};
}

const originalSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
const originalGeolocation = Object.getOwnPropertyDescriptor(navigator, 'geolocation');

function peekText(container: HTMLElement): string {
	return container.querySelector('.map-peek')?.textContent?.replace(/\s+/gu, ' ').trim() ?? '';
}

beforeEach(() => {
	envState.reset();
	mapHeroReceiptSignals.reset();
	motionMode.set('raw');
});

afterEach(async () => {
	await settled();
	await tick();
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
	cleanup();
	await tick();
	document.body.innerHTML = '';
	localStorage.removeItem('transit:detail-rail');
	localStorage.removeItem('transit:detail-panel-width');
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	if (originalSecureContext) {
		Object.defineProperty(window, 'isSecureContext', originalSecureContext);
	} else {
		Reflect.deleteProperty(window, 'isSecureContext');
	}
	if (originalGeolocation) {
		Object.defineProperty(navigator, 'geolocation', originalGeolocation);
	} else {
		Reflect.deleteProperty(navigator, 'geolocation');
	}
});

describe('MapHero UI state and DOM bindings', () => {
	it('renders the English and French MapLibre locale dictionaries and full-surface retry notices on stage failure', async () => {
		const ports = createStubPorts();
		const view = render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});

		expect(screen.getByTestId('map-stage-stub').getAttribute('data-locale')).toBe(
			JSON.stringify({
				'Map.Title': 'Interactive map',
				'AttributionControl.ToggleAttribution': 'Toggle attribution',
			}),
		);
		expect(screen.queryByRole('alert')).toBeNull();

		await fireEvent.click(screen.getByTestId('map-stage-stub-error'));
		expect(await screen.findByRole('alert')).toHaveTextContent('Map unavailable');
		expect(screen.getByRole('alert')).toHaveTextContent('The map could not start. Try again.');
		expect(screen.queryByRole('button', { name: 'Stops near me' })).toBeNull();

		const retry = screen.getByRole('button', { name: 'Retry map' });
		expect(retry).toHaveClass('min-h-11');
		await fireEvent.click(retry);
		await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
		expect(screen.getByRole('button', { name: 'Stops near me' })).toBeTruthy();
		view.unmount();

		envState.locale = 'fr';
		const frPorts = createStubPorts();
		render(MapHero, {
			props: { stage: frPorts.stage, mapPort: frPorts.mapPort, livePort: frPorts.livePort },
		});
		expect(screen.getByTestId('map-stage-stub').getAttribute('data-locale')).toBe(
			JSON.stringify({
				'Map.Title': 'Carte interactive',
				'AttributionControl.ToggleAttribution': 'Afficher ou masquer les attributions',
			}),
		);
		await fireEvent.click(screen.getByTestId('map-stage-stub-error'));
		expect(await screen.findByRole('alert')).toHaveTextContent('Carte indisponible');
		expect(screen.getByRole('button', { name: 'Réessayer la carte' })).toBeTruthy();
	});

	it('opens compact vehicle detail in place with live links', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});

		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		const vehicleLink = await screen.findByRole('link', { name: 'Vehicle bus-1' });
		const lineLink = screen.getByRole('link', { name: 'Line 24 now' });
		expect(new URL(vehicleLink.getAttribute('href')!, 'http://localhost').pathname).toBe(
			'/vehicle/bus-1',
		);
		expect(new URL(lineLink.getAttribute('href')!, 'http://localhost').pathname).toBe('/lines/24');
		expect(screen.queryByRole('tab', { name: 'Overview' })).not.toBeInTheDocument();
		expect(new URL(envState.currentHref).searchParams.get('selectedVehicle')).toBe('bus-1');
		expect(ports.focusedCoords).toEqual([]);

		await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
		await waitFor(() =>
			expect(screen.queryByRole('button', { name: 'Clear selection' })).not.toBeInTheDocument(),
		);
		expect(new URL(envState.currentHref).searchParams.has('selectedVehicle')).toBe(false);
	});

	it('shows hover peek on desktop, hides it while detail shows the same entity, and restores it after close', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		const { container } = render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await tick();

		await fireEvent.click(screen.getByTestId('map-stage-stub-hover-vehicle'));
		await tick();
		const before = peekText(container);
		expect(before).not.toBe('');

		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		await screen.findByRole('button', { name: 'Clear selection' });
		expect(peekText(container)).toBe('');

		await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
		await waitFor(() => expect(peekText(container)).toBe(before));
	});

	it('pins device geolocation without writing coordinates to URL and retires URL-adopted origin when near params drop', async () => {
		envState.isDesktop = true;
		const position: GeolocationPosition = {
			coords: {
				latitude: 45.525686,
				longitude: -73.594764,
				accuracy: 12,
				altitude: null,
				altitudeAccuracy: null,
				heading: null,
				speed: null,
				toJSON: () => ({}),
			},
			timestamp: Date.parse('2026-06-20T12:00:30Z'),
			toJSON: () => ({}),
		};
		Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
		Object.defineProperty(navigator, 'geolocation', {
			configurable: true,
			value: {
				getCurrentPosition: (success: PositionCallback) => success(position),
			},
		});

		const ports = createStubPorts();
		const view = render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Stops near me' }));
		await waitFor(() =>
			expect(screen.getByRole('button', { name: 'Clear location' })).toBeTruthy(),
		);
		for (const href of envState.visitedUrls) {
			const params = new URL(href).searchParams;
			expect(params.has('near')).toBe(false);
			expect(params.has('nearLabel')).toBe(false);
		}

		// Device fix survives a navigation that drops near params.
		envState.setPageUrl('http://localhost/map?routes=55');
		await tick();
		expect(screen.getByRole('button', { name: 'Clear location' })).toBeTruthy();
		view.unmount();

		// URL-adopted origin retires when URL drops near params.
		envState.setPageUrl('http://localhost/map?near=45.525686,-73.594764&nearLabel=Central+Square');
		const adoptedPorts = createStubPorts();
		render(MapHero, {
			props: {
				stage: adoptedPorts.stage,
				mapPort: adoptedPorts.mapPort,
				livePort: adoptedPorts.livePort,
			},
		});
		await waitFor(() =>
			expect(screen.getByRole('button', { name: 'Clear location' })).toBeTruthy(),
		);
		envState.setPageUrl('http://localhost/map');
		await tick();
		expect(screen.queryByRole('button', { name: 'Clear location' })).toBeNull();
	});

	it('restores owned control focus after recovery idle and leaves outside focus untouched', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Map filters' }));
		const estimated = screen.getAllByTestId('map-motion-switch')[0] as HTMLElement;
		estimated.focus();
		expect(document.activeElement).toBe(estimated);

		await fireEvent.click(screen.getByTestId('map-stage-stub-begin-recovery'));
		expect(document.activeElement).toBe(document.body);
		await fireEvent.click(screen.getByTestId('map-stage-stub-complete-recovery'));
		await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
		await tick();
		expect(document.activeElement).toBe(estimated);

		const outside = document.createElement('button');
		outside.textContent = 'Outside focus';
		document.body.append(outside);
		try {
			await fireEvent.click(screen.getByTestId('map-stage-stub-begin-recovery'));
			outside.focus();
			await fireEvent.click(screen.getByTestId('map-stage-stub-complete-recovery'));
			await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
			await tick();
			expect(document.activeElement).toBe(outside);
		} finally {
			outside.remove();
		}
	});

	it('updates the copied live-view link immediately after moveend settles', async () => {
		envState.isDesktop = true;
		const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
		let copied = '';
		Object.defineProperty(navigator, 'clipboard', {
			configurable: true,
			value: {
				writeText: async (text: string) => {
					copied = text;
				},
			},
		});
		try {
			const ports = createStubPorts();
			render(MapHero, {
				props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
			});
			await tick();
			await fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
			expect(parseMapViewHint(new URL(copied, 'http://localhost').searchParams)?.center).toEqual([
				-73.57, 45.51,
			]);

			await fireEvent.click(screen.getByTestId('map-stage-stub-moveend'));
			await tick();
			await fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
			expect(parseMapViewHint(new URL(copied, 'http://localhost').searchParams)?.center).toEqual([
				-73.61, 45.49,
			]);
		} finally {
			if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
			else Reflect.deleteProperty(navigator, 'clipboard');
		}
	});

	it('switches phone sheets cleanly between in-view, detail, and unified controls with focus return', async () => {
		const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
		Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
		try {
			const ports = createStubPorts();
			const { container } = render(MapHero, {
				props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
			});
			await tick();
			const controlsButton = container.querySelector<HTMLElement>(
				'[data-slot="map-mobile-controls-trigger"]',
			)!;
			const listButton = container.querySelector<HTMLElement>(
				'[data-slot="map-mobile-primary-trigger"]',
			)!;
			const railHost = container.querySelector<HTMLElement>('[data-harness-controls-sheet-open]')!;

			await fireEvent.click(listButton);
			const sheet = await waitFor(() => {
				const el = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
				expect(el).not.toBeNull();
				return el!;
			});
			expect(sheet).toHaveAttribute('data-map-sheet-mode', 'in-view');
			expect(
				within(sheet)
					.getAllByRole('tab')
					.map((tab) => tab.textContent?.trim()),
			).toEqual(['Vehicles', 'Legend']);

			await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
			await waitFor(() => expect(sheet).toHaveAttribute('data-map-sheet-mode', 'detail'));

			await fireEvent.click(controlsButton);
			await waitFor(() => {
				expect(railHost).toHaveAttribute('data-harness-controls-sheet-open', 'true');
				expect(document.querySelector('[data-slot="map-mobile-sheet"]')).toBeNull();
			});

			await fireEvent.click(screen.getByTestId('harness-close-controls-sheet'));
			await waitFor(() =>
				expect(railHost).toHaveAttribute('data-harness-controls-sheet-open', 'false'),
			);
			expect(document.activeElement).toBe(controlsButton);
		} finally {
			if (originalInnerWidth) Object.defineProperty(window, 'innerWidth', originalInnerWidth);
		}
	});

	it('reaches physical zero on listeners, sources, feature state, and live leases when navigating away from map', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHeroNavigationHarness, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		await screen.findByRole('button', { name: 'Clear selection' });
		await fireEvent.click(screen.getByTestId('map-stage-stub-hover-stop'));
		await tick();

		expect(ports.liveRunning).toBe(true);
		expect(ports.activeLeases).toBe(1);
		expect(mapHeroReceiptSignals.mapStageFeatureStateCount).toBe(1);
		expect(mapHeroReceiptSignals.mapStageSourceCounts).toEqual({
			'route-lines': 1,
			stops: 1,
		});

		envState.setPageUrl('http://localhost/lines');
		await settled();
		await tick();

		expect(screen.getByRole('heading', { level: 1, name: 'Lines' })).toBeInTheDocument();
		expect(document.querySelector('.map-hero')).toBeNull();
		expect(ports.liveRunning).toBe(false);
		expect(ports.activeLeases).toBe(0);
		expect(mapHeroReceiptSignals.mapStageFeatureStateCount).toBe(0);
		expect(mapHeroReceiptSignals.mapStageSourceCounts).toEqual({});
		for (const count of Object.values(mapHeroReceiptSignals.mapStageListenerCounts)) {
			expect(count).toBe(0);
		}
	});

	it('covers all five motion prefetch rules across raw, smooth, selected route reuse, newly polled route, and raw linework', async () => {
		envState.isDesktop = true;

		// 1. Cold raw map never prefetches shapes for a non-empty routed fleet.
		const coldPorts = createStubPorts();
		const coldView = render(MapHero, {
			props: { stage: coldPorts.stage, mapPort: coldPorts.mapPort, livePort: coldPorts.livePort },
		});
		await tick();
		expect(coldPorts.requestedRoutes).toEqual([]);

		// 2. Toggling raw -> smooth prefetches route 24 immediately without a vehicle poll.
		motionMode.set('smooth');
		await waitFor(() => expect(coldPorts.requestedRoutes).toEqual([{ id: '24', via: 'prefetch' }]));

		// 4. Newly polled route 55 prefetches while smooth mode is active.
		mapHeroReceiptSignals.setVehiclesGeneration('2026-06-20T12:00:30Z');
		await waitFor(() =>
			expect(coldPorts.requestedRoutes).toEqual([
				{ id: '24', via: 'prefetch' },
				{ id: '55', via: 'prefetch' },
			]),
		);
		coldView.unmount();

		// 3 & 5. Raw mode fetches selected route linework independently and reuses it after closing and enabling smooth.
		motionMode.set('raw');
		mapHeroReceiptSignals.reset();
		const reusePorts = createStubPorts();
		render(MapHero, {
			props: {
				stage: reusePorts.stage,
				mapPort: reusePorts.mapPort,
				livePort: reusePorts.livePort,
			},
		});
		await tick();
		expect(reusePorts.requestedRoutes).toEqual([]);

		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		await waitFor(() =>
			expect(reusePorts.requestedRoutes).toEqual([{ id: '24', via: 'selection' }]),
		);
		await settled();
		await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
		await settled();

		motionMode.set('smooth');
		await tick();
		await settled();
		// Route 24 was already cached by selection, so smooth prefetch issues no duplicate request.
		expect(reusePorts.requestedRoutes).toEqual([{ id: '24', via: 'selection' }]);
	});

	it('waits for each new map to reach first idle before resuming saved smooth motion', async () => {
		motionMode.set('smooth');
		for (let visit = 0; visit < 2; visit += 1) {
			const ports = createStubPorts();
			const view = render(MapHero, {
				props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
			});
			await tick();
			expect(ports.lastMotionOptions).toEqual({ animate: false });
			expect(motionMode.current).toBe('smooth');

			await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
			await tick();
			expect(ports.lastMotionOptions).toEqual({ animate: true });
			view.unmount();
		}
	});

	it('updates motion only on a live generation and never re-feeds on clock ticks', async () => {
		motionMode.set('smooth');
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
		await tick();
		const beforeClock = { ...ports.bulkFeeds };

		for (let second = 0; second < 5; second += 1) {
			mapHeroReceiptSignals.advanceClock(1_000);
			await tick();
		}
		expect(ports.bulkFeeds).toEqual(beforeClock);

		mapHeroReceiptSignals.setVehiclesGeneration('2026-06-20T12:00:30Z');
		await tick();
		expect(ports.bulkFeeds).toEqual({
			routes: beforeClock.routes,
			stops: beforeClock.stops,
			vehicles: beforeClock.vehicles + 1,
		});
	});

	it('keeps a settled hover storm off bulk feeds, route reads, and live-family leases', async () => {
		motionMode.set('smooth');
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
		await settled();
		await tick();

		const before = {
			feeds: { ...ports.bulkFeeds },
			routes: ports.requestedRoutes.length,
			leases: ports.leaseSubscriptions,
		};

		for (let i = 0; i < 4; i += 1) {
			await fireEvent.click(screen.getByTestId('map-stage-stub-hover-vehicle'));
			await fireEvent.click(screen.getByTestId('map-stage-stub-hover-stop'));
		}
		await fireEvent.click(screen.getByTestId('map-stage-stub-mouseleave'));
		await tick();

		expect(ports.bulkFeeds).toEqual(before.feeds);
		expect(ports.requestedRoutes.length).toBe(before.routes);
		expect(ports.leaseSubscriptions).toBe(before.leases);
	});

	it('reacts to reduced motion by snapping and cancelling the pending animated upload', async () => {
		const originalMatchMedia = window.matchMedia;
		let reduced = false;
		const listeners = new Set<(event: MediaQueryListEvent) => void>();
		const frames = new Map<number, FrameRequestCallback>();
		let nextFrame = 0;
		vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
			const id = ++nextFrame;
			frames.set(id, cb);
			return id;
		});
		vi.stubGlobal('cancelAnimationFrame', (id: number) => {
			frames.delete(id);
		});
		Object.defineProperty(window, 'matchMedia', {
			configurable: true,
			value: (query: string) =>
				({
					matches: query === '(prefers-reduced-motion: reduce)' ? reduced : false,
					media: query,
					addEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => {
						if (query === '(prefers-reduced-motion: reduce)') listeners.add(fn);
					},
					removeEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => {
						listeners.delete(fn);
					},
				}) as unknown as MediaQueryList,
		});
		try {
			motionMode.set('smooth');
			const ports = createStubPorts({ useRealMotionController: true });
			render(MapHero, {
				props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
			});
			await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
			await settled();
			await tick();
			mapHeroReceiptSignals.setVehiclesGeneration('2026-06-20T12:00:30Z');
			await tick();
			expect(ports.lastMotionOptions).toEqual({ animate: true });
			const pendingEntry = [...frames.entries()][0];
			expect(pendingEntry).toBeDefined();

			reduced = true;
			for (const listener of listeners) {
				listener({ matches: true } as MediaQueryListEvent);
			}
			await tick();
			expect(ports.lastMotionOptions).toEqual({ animate: false });
			const drawsAfterSnap = ports.overlayDraws;
			pendingEntry![1](0);
			expect(ports.overlayDraws).toBe(drawsAfterSnap);
		} finally {
			Object.defineProperty(window, 'matchMedia', {
				configurable: true,
				value: originalMatchMedia,
			});
		}
	});

	it('isolates throwing live.stop and throwing selection-lease release without skipping sibling teardown owners', async () => {
		envState.isDesktop = true;
		const consoleErrors: unknown[][] = [];
		const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
			consoleErrors.push(args);
		});
		try {
			// Case 1: live.stop throws.
			const stopError = new Error('live stop failed');
			const stopPorts = createStubPorts();
			stopPorts.setLiveStopError(stopError);
			const first = render(MapHeroNavigationHarness, {
				props: { stage: stopPorts.stage, mapPort: stopPorts.mapPort, livePort: stopPorts.livePort },
			});
			await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
			await screen.findByRole('button', { name: 'Clear selection' });
			envState.setPageUrl('http://localhost/lines');
			await settled();
			await tick();

			expect(screen.getByRole('heading', { level: 1, name: 'Lines' })).toBeInTheDocument();
			expect(stopPorts.activeLeases).toBe(0);
			expect(mapHeroReceiptSignals.mapStageSourceCounts).toEqual({});
			expect(consoleErrors).toContainEqual(['MapHero cleanup failed', stopError]);
			first.unmount();

			// Case 2: selection lease release throws on first try, sibling live.stop runs and lease retries to zero.
			consoleErrors.length = 0;
			envState.setPageUrl('http://localhost/map');
			const leaseError = new Error('selection lease release failed');
			const leasePorts = createStubPorts();
			leasePorts.setLeaseReleaseError(leaseError);
			render(MapHeroNavigationHarness, {
				props: {
					stage: leasePorts.stage,
					mapPort: leasePorts.mapPort,
					livePort: leasePorts.livePort,
				},
			});
			await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
			await screen.findByRole('button', { name: 'Clear selection' });
			envState.setPageUrl('http://localhost/lines');
			await settled();
			await tick();

			expect(screen.getByRole('heading', { level: 1, name: 'Lines' })).toBeInTheDocument();
			expect(leasePorts.liveRunning).toBe(false);
			expect(leasePorts.activeLeases).toBe(0);
			expect(mapHeroReceiptSignals.mapStageSourceCounts).toEqual({});
			expect(consoleErrors).toContainEqual(['MapHero cleanup failed', leaseError]);
		} finally {
			spy.mockRestore();
		}
	});

	it('keeps a device fix alive across later navigation, ignores post-destroy callbacks, replays device focus after recovery, and opens nearby stop without a stop filter', async () => {
		envState.isDesktop = true;
		const position = {
			coords: {
				latitude: 45.5105,
				longitude: -73.5705,
				accuracy: 12,
				altitude: null,
				altitudeAccuracy: null,
				heading: null,
				speed: null,
				toJSON: () => ({}),
			},
			timestamp: Date.parse('2026-06-20T12:00:30Z'),
			toJSON: () => ({}),
		} as GeolocationPosition;
		Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });

		// 1. Device callback delivered after owner destruction is ignored.
		let deliverLate!: PositionCallback;
		Object.defineProperty(navigator, 'geolocation', {
			configurable: true,
			value: {
				getCurrentPosition: (success: PositionCallback) => {
					deliverLate = success;
				},
			},
		});
		const destroyedPorts = createStubPorts();
		const destroyedView = render(MapHero, {
			props: {
				stage: destroyedPorts.stage,
				mapPort: destroyedPorts.mapPort,
				livePort: destroyedPorts.livePort,
			},
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Stops near me' }));
		const beforeDestroyFocus = destroyedPorts.focusedCoords.length;
		const beforeDestroyUrls = envState.visitedUrls.length;
		destroyedView.unmount();
		deliverLate(position);
		await tick();
		expect(destroyedPorts.focusedCoords.length).toBe(beforeDestroyFocus);
		expect(envState.visitedUrls.length).toBe(beforeDestroyUrls);

		// 2. Device fix survives a later navigation dropping near params, and nearby-stop pick writes no stop filter.
		Object.defineProperty(navigator, 'geolocation', {
			configurable: true,
			value: { getCurrentPosition: (success: PositionCallback) => success(position) },
		});
		const livePorts = createStubPorts();
		const liveView = render(MapHero, {
			props: { stage: livePorts.stage, mapPort: livePorts.mapPort, livePort: livePorts.livePort },
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Stops near me' }));
		await waitFor(() =>
			expect(screen.getByRole('button', { name: 'Clear location' })).toBeTruthy(),
		);
		// Nearby-stop pick opens detail and focuses without writing a stop filter.
		await fireEvent.click(await screen.findByRole('link', { name: /Sherbrooke \/ Saint-Denis/u }));
		await waitFor(() => {
			expect(
				screen
					.getAllByRole('heading', { level: 2 })
					.some((heading) => /Sherbrooke/u.test(heading.textContent ?? '')),
			).toBe(true);
		});
		expect(livePorts.focusedCoords.at(-1)?.coord).toEqual([-73.57, 45.51]);
		for (const visited of envState.visitedUrls) {
			expect(new URL(visited).searchParams.has('stop')).toBe(false);
		}
		// Closing detail returns to nearby stops; later navigation dropping near params keeps the device fix alive.
		await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
		envState.setPageUrl('http://localhost/map?route=55');
		await tick();
		expect(screen.getByRole('button', { name: 'Clear location' })).toBeTruthy();
		liveView.unmount();

		// 3. Device-origin focus requested while map is absent replays on recovery without writing near params.
		envState.reset();
		envState.isDesktop = true;
		const recoveryPorts = createStubPorts();
		render(MapHero, {
			props: {
				stage: recoveryPorts.stage,
				mapPort: recoveryPorts.mapPort,
				livePort: recoveryPorts.livePort,
			},
		});
		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		recoveryPorts.focusedCoords.length = 0;
		await fireEvent.click(screen.getByTestId('map-stage-stub-begin-recovery'));
		await fireEvent.click(screen.getByRole('button', { name: 'Stops near me' }));
		await tick();
		expect(recoveryPorts.focusedCoords).toEqual([]);

		await fireEvent.click(screen.getByTestId('map-stage-stub-complete-recovery'));
		await tick();
		expect(recoveryPorts.focusedCoords).toEqual([{ coord: [-73.5705, 45.5105], minZoom: 14 }]);
		for (const visited of envState.visitedUrls) {
			expect(new URL(visited).searchParams.has('near')).toBe(false);
		}
	});

	it('waits for the stop index before focusing once and stripping the one-shot focus param', async () => {
		envState.setPageUrl('http://localhost/map?focus=stop:stop-1');
		const ports = createStubPorts({ deferStopsIndex: true });
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await tick();
		expect(ports.focusedCoords).toEqual([]);
		expect(envState.visitedUrls).toEqual([]);

		ports.resolveStops();
		await waitFor(() => expect(ports.focusedCoords).toHaveLength(1));
		expect(ports.focusedCoords[0]!.coord).toEqual([-73.57, 45.51]);
		expect(envState.visitedUrls).toHaveLength(1);
		expect(new URL(envState.visitedUrls[0]!).search).toBe('');

		await tick();
		expect(ports.focusedCoords).toHaveLength(1);
	});

	it('selects a stop focused by the address in Live, as a tap on that stop does', async () => {
		envState.isDesktop = true;
		envState.setPageUrl('http://localhost/map?frameMode=live&focus=stop:stop-1');
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await screen.findByRole('button', { name: 'Clear selection' });
		expect(
			screen
				.getAllByRole('heading', { level: 2 })
				.some((heading) => /Sherbrooke/u.test(heading.textContent ?? '')),
		).toBe(true);
		expect(ports.focusedCoords.map(({ coord }) => coord)).toEqual([[-73.57, 45.51]]);
		expect(new URL(envState.currentHref).search).toBe('?frameMode=live');
	});

	it.each(['line=24', 'line=24&lineTrip=trip-1', 'selectedVehicle=bus-1'])(
		'ends on the focused stop when the link also carries %s, even if the map settles mid-rewrite',
		async (choice) => {
			envState.isDesktop = true;
			envState.setPageUrl(`http://localhost/map?frameMode=live&${choice}&focus=stop:stop-1`);
			const rewrites: string[] = [];
			envState.setNextGoto((target) => {
				rewrites.push(target);
				return new Promise(() => {});
			});
			const ports = createStubPorts();
			render(MapHero, {
				props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
			});
			await waitFor(() => expect(rewrites).toEqual(['/map?frameMode=live']));

			// The map settles while the page still has the old address, then the address arrives.
			await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
			await tick();
			envState.setPageUrl('http://localhost/map?frameMode=live');
			await tick();

			expect(await screen.findByRole('link', { name: 'Stop now' })).toBeVisible();
			expect(
				screen
					.getAllByRole('heading', { level: 2 })
					.some((heading) => /Sherbrooke/u.test(heading.textContent ?? '')),
			).toBe(true);
			expect(ports.focusedCoords.map(({ coord }) => coord)).toEqual([[-73.57, 45.51]]);
			expect(envState.visitedUrls).toEqual([]);
		},
	);

	it.each(['frameMode=live', 'frameMode=record&mapLayer=stops'])(
		'opens the phone panel for a focused stop, and only drops the focus of an unknown one (%s)',
		async (view) => {
			vi.stubGlobal(
				'fetch',
				vi.fn(() => new Promise(() => {})),
			);
			vi.stubGlobal('innerWidth', 390);
			const follow = async (stop: string) => {
				envState.reset();
				envState.setPageUrl(`http://localhost/map?${view}&focus=stop:${stop}`);
				const ports = createStubPorts();
				const rendered = render(MapHero, {
					props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
				});
				await waitFor(() => expect(envState.visitedUrls).toHaveLength(1));
				await settled();
				await tick();
				const result = {
					search: new URL(envState.currentHref).search,
					panel: document.querySelector('[data-slot="map-mobile-sheet"]') !== null,
					focused: ports.focusedCoords.length,
				};
				rendered.unmount();
				return { ...result, leases: ports.leaseSubscriptions };
			};
			expect(await follow('stop-1')).toMatchObject({ search: `?${view}`, panel: true, focused: 1 });
			expect(await follow('gone')).toEqual({
				search: `?${view}`,
				panel: false,
				focused: 0,
				leases: 0,
			});
		},
	);

	it.each(['frameMode=live', 'frameMode=record&mapLayer=stops'])(
		'focuses a phone stop without animation behind the poster, refocuses for the mounted sheet, marks it detail, and keeps initial focus off the handle (%s)',
		async (view) => {
			vi.stubGlobal(
				'fetch',
				vi.fn(() => new Promise(() => {})),
			);
			vi.stubGlobal('innerWidth', 390);
			envState.setPageUrl(`http://localhost/map?${view}&focus=stop:stop-1`);
			const ports = createStubPorts();
			const rendered = render(MapHero, {
				props: {
					controlsVisible: false,
					stage: ports.stage,
					mapPort: ports.mapPort,
					livePort: ports.livePort,
				},
			});
			await waitFor(() => expect(envState.visitedUrls).toHaveLength(1));
			await settled();
			await tick();
			expect(ports.focusedCoords).toEqual([
				{ coord: [-73.57, 45.51], minZoom: 16, animate: false, insets: 0 },
			]);
			expect(document.querySelector('[data-slot="map-mobile-sheet"]')).toBeNull();

			await rendered.rerender({
				controlsVisible: true,
				stage: ports.stage,
				mapPort: ports.mapPort,
				livePort: ports.livePort,
			});
			const sheet = await waitFor(() => {
				const el = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
				expect(el).not.toBeNull();
				return el!;
			});
			expect(sheet).toHaveAttribute('data-map-sheet-mode', 'detail');
			expect(ports.focusedCoords).toEqual([
				{ coord: [-73.57, 45.51], minZoom: 16, animate: false, insets: 0 },
				{ coord: [-73.57, 45.51], minZoom: 16, animate: false },
			]);
			const handle = sheet.querySelector<HTMLElement>('[data-sheet-handle]');
			expect(handle).not.toBeNull();
			await waitFor(() => expect(document.activeElement).toBe(sheet));
			expect(document.activeElement).not.toBe(handle);
		},
	);

	it('still applies the second non-animated phone stop focus after WebGL recovery between initial focus and sheet mount', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(() => new Promise(() => {})),
		);
		vi.stubGlobal('innerWidth', 390);
		envState.setPageUrl('http://localhost/map?frameMode=live&focus=stop:stop-1');
		const ports = createStubPorts();
		const rendered = render(MapHero, {
			props: {
				controlsVisible: false,
				stage: ports.stage,
				mapPort: ports.mapPort,
				livePort: ports.livePort,
			},
		});
		await waitFor(() => expect(ports.focusedCoords).toHaveLength(1));
		expect(ports.focusedCoords[0]).toMatchObject({
			coord: [-73.57, 45.51],
			minZoom: 16,
			animate: false,
			insets: 0,
		});

		// Context loss happens after the behind-the-poster focus and before controls appear.
		await fireEvent.click(screen.getByTestId('map-stage-stub-begin-recovery'));
		await rendered.rerender({
			controlsVisible: true,
			stage: ports.stage,
			mapPort: ports.mapPort,
			livePort: ports.livePort,
		});
		await tick();
		// Still recovering: wait for the restored map before applying the sheet-offset refocus.
		expect(ports.focusedCoords).toHaveLength(1);

		await fireEvent.click(screen.getByTestId('map-stage-stub-complete-recovery'));
		await waitFor(() => expect(ports.focusedCoords).toHaveLength(2));
		expect(ports.focusedCoords[1]).toEqual({
			coord: [-73.57, 45.51],
			minZoom: 16,
			animate: false,
		});
	});

	it('holds Live phone oninitialdata until delayed stops arrive and focuses with zero inset before signaling ready', async () => {
		vi.stubGlobal('innerWidth', 390);
		envState.setPageUrl('http://localhost/map?frameMode=live&focus=stop:stop-1');
		const ports = createStubPorts({ deferStopsIndex: true });
		const order: string[] = [];
		const baseFocus = ports.mapPort.focusCoordinate;
		ports.mapPort.focusCoordinate = (map, coord, minZoom, focusOptions) => {
			order.push(`focus:${String(focusOptions?.insets)}`);
			return baseFocus(map, coord, minZoom, focusOptions);
		};
		const settledEvents: boolean[] = [];
		render(MapHero, {
			props: {
				controlsVisible: false,
				oninitialdata: (settled) => {
					settledEvents.push(settled);
					if (settled) order.push('initialdata:true');
				},
				stage: ports.stage,
				mapPort: ports.mapPort,
				livePort: ports.livePort,
			},
		});
		await tick();
		expect(settledEvents.at(-1)).toBe(false);
		expect(ports.focusedCoords).toEqual([]);

		ports.resolveStops();
		await waitFor(() => expect(settledEvents.at(-1)).toBe(true));
		expect(order).toEqual(['focus:0', 'initialdata:true']);
	});

	it('keeps manual phone opens and first-line filter picks on the handle while leaving desktop stop focus animated', async () => {
		vi.stubGlobal('innerWidth', 390);
		const phonePorts = createStubPorts();
		const phoneView = render(MapHero, {
			props: {
				stage: phonePorts.stage,
				mapPort: phonePorts.mapPort,
				livePort: phonePorts.livePort,
			},
		});
		await tick();
		const listButton = phoneView.container.querySelector<HTMLElement>(
			'[data-slot="map-mobile-primary-trigger"]',
		)!;
		await fireEvent.click(listButton);
		const sheet = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
			expect(el).not.toBeNull();
			return el!;
		});
		const handle = sheet.querySelector<HTMLElement>('[data-sheet-handle]')!;
		await waitFor(() => expect(document.activeElement).toBe(handle));

		// Adding a first line in Live map controls is a user action and keeps normal handle focus.
		await fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
		await waitFor(() =>
			expect(document.querySelector('[data-slot="map-mobile-sheet"]')).toBeNull(),
		);
		await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
		await fireEvent.click(screen.getByRole('button', { name: /Map filters/i }));
		const lineInput = screen.getByRole('combobox', { name: 'Add a line filter' });
		await fireEvent.click(lineInput);
		await fireEvent.click(await screen.findByRole('option', { name: /24/u }));
		const lineSheet = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
			expect(el).not.toBeNull();
			return el!;
		});
		const lineHandle = lineSheet.querySelector<HTMLElement>('[data-sheet-handle]')!;
		await waitFor(() => expect(document.activeElement).toBe(lineHandle));
		phoneView.unmount();

		// A URL-loaded vehicle link still opens automatically without focusing the handle.
		envState.reset();
		vi.stubGlobal('innerWidth', 390);
		envState.setPageUrl('http://localhost/map?frameMode=live&selectedVehicle=bus-1');
		const vehiclePorts = createStubPorts();
		const vehicleView = render(MapHero, {
			props: {
				stage: vehiclePorts.stage,
				mapPort: vehiclePorts.mapPort,
				livePort: vehiclePorts.livePort,
			},
		});
		await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
		const vehicleSheet = await waitFor(() => {
			const el = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
			expect(el).not.toBeNull();
			return el!;
		});
		const vehicleHandle = vehicleSheet.querySelector<HTMLElement>('[data-sheet-handle]')!;
		await waitFor(() => expect(document.activeElement).toBe(vehicleSheet));
		expect(document.activeElement).not.toBe(vehicleHandle);
		vehicleView.unmount();

		envState.reset();
		envState.isDesktop = true;
		vi.stubGlobal('innerWidth', 1280);
		envState.setPageUrl('http://localhost/map?frameMode=live&focus=stop:stop-1');
		const desktopPorts = createStubPorts();
		render(MapHero, {
			props: {
				controlsVisible: false,
				stage: desktopPorts.stage,
				mapPort: desktopPorts.mapPort,
				livePort: desktopPorts.livePort,
			},
		});
		await waitFor(() =>
			expect(desktopPorts.focusedCoords).toEqual([{ coord: [-73.57, 45.51], minZoom: 16 }]),
		);
	});

	it('keeps the line in the address when the focused stop is unknown', async () => {
		envState.isDesktop = true;
		envState.setPageUrl('http://localhost/map?frameMode=live&line=24&focus=stop:gone');
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await waitFor(() => expect(envState.visitedUrls).toHaveLength(1));
		expect(new URL(envState.currentHref).search).toBe('?frameMode=live&line=24');
		await fireEvent.click(screen.getByTestId('map-stage-stub-idle'));
		expect(await screen.findByRole('link', { name: 'Line Record' })).toBeVisible();
	});

	it('keeps a superseded explicit detail filter after its stale-token rejection and preserves it when detail closes', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		const close = await screen.findByRole('button', { name: 'Clear selection' });

		// Simulate a filter write whose goto rejects as aborted, followed by the committed route URL.
		let rejectedTarget = '';
		envState.setNextGoto((target) => {
			rejectedTarget = target;
			return Promise.reject(new Error('navigation aborted'));
		});
		await fireEvent.click(screen.getByRole('button', { name: 'Map filters' }));
		await fireEvent.click(screen.getByRole('checkbox', { name: 'Late' }));
		await tick();
		expect(rejectedTarget).toContain('status=late');

		envState.setPageUrl('http://localhost/map?selectedVehicle=bus-1&route=24');
		await tick();
		await fireEvent.click(close);
		await tick();

		await waitFor(() => {
			expect(ports.lastFilter?.routes.has('24')).toBe(true);
			expect(ports.lastFilter?.vehicles.has('bus-1')).toBe(false);
		});
		expect(new URL(envState.currentHref).searchParams.has('selectedVehicle')).toBe(false);
	});

	it('reaches physical zero on listeners, sources, feature state, and live leases across three map-to-lines round trips', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHeroNavigationHarness, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});

		for (let round = 0; round < 3; round += 1) {
			if (round > 0) {
				envState.setPageUrl('http://localhost/map');
				await settled();
				await tick();
			}
			await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
			await screen.findByRole('button', { name: 'Clear selection' });
			expect(ports.liveRunning).toBe(true);
			expect(ports.activeLeases).toBe(1);
			expect(mapHeroReceiptSignals.mapStageSourceCounts).toEqual({
				'route-lines': 1,
				stops: 1,
			});

			envState.setPageUrl('http://localhost/lines');
			await settled();
			await tick();
			expect(screen.getByRole('heading', { level: 1, name: 'Lines' })).toBeInTheDocument();
			expect(ports.liveRunning).toBe(false);
			expect(ports.activeLeases).toBe(0);
			expect(mapHeroReceiptSignals.mapStageSourceCounts).toEqual({});
			expect(mapHeroReceiptSignals.mapStageFeatureStateCount).toBe(0);
			for (const count of Object.values(mapHeroReceiptSignals.mapStageListenerCounts)) {
				expect(count).toBe(0);
			}
		}
	});

	it('keeps a provider without an alert feed unavailable even when a snapshot contains alerts', async () => {
		envState.provider = {
			id: 'fixture',
			labels: {
				en: { city: 'Fixture City', operator: 'Fixture Transit' },
				fr: { city: 'Ville Test', operator: 'Transport Test' },
			},
			inputs: { i3_alerts: false, service_alerts: false },
			lines_without_live_data: [],
			alert_links: {},
		} as unknown as PublicProvider;
		envState.setPageUrl('http://localhost/map?provider=fixture&alert=has_alert');
		const ports = createStubPorts({
			initialAlerts: {
				generated_utc: UTC,
				alerts: [
					{
						id: 'alert-1',
						header_en: 'Detour',
						header_fr: 'Detour',
						routes: ['24'],
						stops: ['stop-1'],
					} as unknown as MapSessionLivePort['live']['alerts'] extends {
						alerts: (infer A)[];
					} | null
						? A
						: never,
				],
			},
		});
		const { container } = render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});

		await waitFor(() =>
			expect(new URL(envState.currentHref).searchParams.has('alert')).toBe(false),
		);
		expect(screen.queryByRole('button', { name: /With notices/i })).toBeNull();
		await waitFor(() =>
			expect(container.querySelector('.map-hero')).toHaveAttribute(
				'data-motion-vehicle-count',
				'1',
			),
		);
		await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
		expect(await screen.findByRole('link', { name: 'Vehicle bus-1' })).toBeVisible();
		expect(screen.queryByText('No alerts attached')).not.toBeInTheDocument();
	});

	it('keeps mobile vehicle selection alive when closing the sheet or opening controls, and clears it on empty map tap', async () => {
		const originalInnerWidth = Object.getOwnPropertyDescriptor(window, 'innerWidth');
		Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true });
		try {
			const ports = createStubPorts();
			const { container } = render(MapHero, {
				props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
			});
			await tick();
			const listButton = container.querySelector<HTMLElement>(
				'[data-slot="map-mobile-primary-trigger"]',
			)!;
			const controlsButton = container.querySelector<HTMLElement>(
				'[data-slot="map-mobile-controls-trigger"]',
			)!;

			// Picking a vehicle opens the mobile detail sheet and writes selectedVehicle.
			await fireEvent.click(screen.getByTestId('map-stage-stub-pick-vehicle'));
			const sheet = await waitFor(() => {
				const el = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]');
				expect(el).not.toBeNull();
				return el!;
			});
			expect(sheet).toHaveAttribute('data-map-sheet-mode', 'detail');
			expect(new URL(envState.currentHref).searchParams.get('selectedVehicle')).toBe('bus-1');

			// Closing the sheet via its Close button keeps the selection active.
			await fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
			await waitFor(() =>
				expect(document.querySelector('[data-slot="map-mobile-sheet"]')).toBeNull(),
			);
			expect(new URL(envState.currentHref).searchParams.get('selectedVehicle')).toBe('bus-1');

			// Opening Controls also keeps the selection active.
			await fireEvent.click(controlsButton);
			await fireEvent.click(screen.getByTestId('harness-close-controls-sheet'));
			expect(new URL(envState.currentHref).searchParams.get('selectedVehicle')).toBe('bus-1');

			// Re-opening the list sheet shows the same vehicle detail again, and switching to Legend keeps selection intact.
			await fireEvent.click(listButton);
			await waitFor(() =>
				expect(document.querySelector('[data-slot="map-mobile-sheet"]')).toHaveAttribute(
					'data-map-sheet-mode',
					'detail',
				),
			);
			const reopenedSheet = document.querySelector<HTMLElement>('[data-slot="map-mobile-sheet"]')!;
			await fireEvent.click(within(reopenedSheet).getByRole('tab', { name: 'Legend' }));
			expect(new URL(envState.currentHref).searchParams.get('selectedVehicle')).toBe('bus-1');
			await fireEvent.click(within(reopenedSheet).getByRole('tab', { name: 'Vehicles' }));
			expect(reopenedSheet).toHaveAttribute('data-map-sheet-mode', 'detail');
			await fireEvent.click(within(reopenedSheet).getByRole('button', { name: 'Close' }));

			// Clicking empty map outside any mark clears the selection cleanly.
			await fireEvent.click(screen.getByTestId('map-stage-stub-click-empty'));
			await waitFor(() =>
				expect(new URL(envState.currentHref).searchParams.has('selectedVehicle')).toBe(false),
			);

			// Selecting a line and removing it from Map filters clears the selection cleanly.
			envState.setPageUrl('http://localhost/map?line=24');
			await tick();
			await fireEvent.click(controlsButton);
			const filtersToggle = screen.getByRole('button', { name: /Map filters/i });
			if (filtersToggle.getAttribute('aria-expanded') !== 'true') {
				await fireEvent.click(filtersToggle);
			}
			await fireEvent.click(await screen.findByRole('button', { name: /Remove line 24/i }));
			await waitFor(() =>
				expect(new URL(envState.currentHref).searchParams.has('line')).toBe(false),
			);
		} finally {
			if (originalInnerWidth) Object.defineProperty(window, 'innerWidth', originalInnerWidth);
		}
	});

	it('exposes the 3D view switch in Live mode and toggles pitched perspective', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});
		await tick();
		const toggle = screen.getByRole('switch', { name: '3D view' });
		expect(toggle).toHaveAttribute('aria-checked', 'false');
		await fireEvent.click(toggle);
		expect(toggle).toHaveAttribute('aria-checked', 'true');
		await fireEvent.click(toggle);
		expect(toggle).toHaveAttribute('aria-checked', 'false');
	});
});
