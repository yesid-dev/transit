import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { settled, tick, type Component } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type {
	VehicleMotionController,
	VehicleOverlay,
	VehicleSpriteReceipt,
} from '#lib/components/map/index.ts';
import type { PublicProvider } from '#lib/providers/providers.ts';
import type { IsoUtc, Vehicle } from '#lib/schemas/index.ts';
import MapHero from './__fixtures__/MapHeroRailHarness.svelte';
import MapHeroNavigationHarness from '../../../routes/__fixtures__/MapHeroNavigationHarness.svelte';
import { mapHeroReceiptSignals } from './__fixtures__/MapHeroReceiptSignals.svelte';
import MapStageStub from './__fixtures__/MapStageStub.svelte';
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

	function navigateTo(target: string): Promise<void> {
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
		goto: navigateTo,
		reset() {
			locale = 'en';
			isDesktop = false;
			provider = undefined;
			currentHref = 'http://localhost/map';
			visitedUrls.length = 0;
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
	goto: (target: string) => envState.goto(target),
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

function createStubPorts() {
	let activeLeases = 0;
	let liveRunning = false;
	const focusedCoords: Array<{ coord: [number, number]; minZoom: number }> = [];
	const basePort = createMapLibreSessionPort();

	const mapPort: MapSessionMapPort = {
		...basePort,
		retint(map) {
			const raw = map as unknown as {
				addSource(id: string, source: { setData: (data: unknown) => void }): void;
			};
			raw.addSource('route-lines', { setData: () => {} });
			raw.addSource('stops', { setData: () => {} });
			return {
				sprites: {} as VehicleSpriteReceipt,
				pin: { width: 44, height: 60 } as ImageData,
			};
		},
		createLayerFeed() {
			return {
				feed(_map, ctx) {
					if (ctx.vehicles.motion) {
						ctx.vehicles.draw(
							ctx.vehicles.motion,
							ctx.vehicles.filter,
							ctx.vehicles.alertIds,
							ctx.vehicles.selectedId,
						);
					}
				},
			};
		},
		createMotionController(publish) {
			return {
				set(features) {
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
		focusCoordinate(_map: MapLibreMap | null, coord: [number, number], minZoom: number) {
			focusedCoords.push({ coord, minZoom });
			return true;
		},
		fitRouteBounds: () => true,
	};

	const liveStore: MapSessionLivePort['live'] = {
		sourceDate: null,
		vehicles: { generated_utc: UTC, vehicles: [FIXTURE_VEHICLE] },
		alerts: { generated_utc: UTC, alerts: [] },
		index: {
			byVehicleId: new Map([[FIXTURE_VEHICLE.id, FIXTURE_VEHICLE]]),
			byTripId: new Map(),
			byStopId: new Map(),
			vehiclesByRoute: new Map([['24', new Set([FIXTURE_VEHICLE.id])]]),
			vehiclesByStop: new Map([['stop-1', new Set([FIXTURE_VEHICLE.id])]]),
		},
		familyStates: {
			vehicles: {
				phase: 'ready',
				active: true,
				lastGoodAt: Date.parse('2026-06-20T12:00:30Z'),
				retainedGeneration: UTC,
				health: { state: 'live', age: { seconds: 30, timestamp: null, source: 'publication' } },
				error: null,
				successRevision: 1,
			},
			trips: {
				phase: 'idle',
				active: false,
				lastGoodAt: null,
				retainedGeneration: null,
				health: { state: 'never-loaded' },
				error: null,
				successRevision: 0,
			},
			departures: {
				phase: 'idle',
				active: false,
				lastGoodAt: null,
				retainedGeneration: null,
				health: { state: 'never-loaded' },
				error: null,
				successRevision: 0,
			},
			alerts: {
				phase: 'ready',
				active: true,
				lastGoodAt: Date.parse('2026-06-20T12:00:30Z'),
				retainedGeneration: UTC,
				health: { state: 'live', age: { seconds: 30, timestamp: null, source: 'publication' } },
				error: null,
				successRevision: 1,
			},
			network: {
				phase: 'idle',
				active: false,
				lastGoodAt: null,
				retainedGeneration: null,
				health: { state: 'never-loaded' },
				error: null,
				successRevision: 0,
			},
		},
		start() {
			liveRunning = true;
		},
		stop() {
			liveRunning = false;
		},
		setTripScope() {},
		subscribeFamilies() {
			activeLeases += 1;
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				activeLeases = Math.max(0, activeLeases - 1);
			};
		},
	};

	const livePort: Partial<MapSessionLivePort> = {
		live: liveStore,
		clock: mapHeroReceiptSignals.clock,
		repositories: {
			getRoute: async () => null,
			getRoutesIndex: async () => ({ generated_utc: UTC, routes: [] }),
			getStopsIndexSlim: async () => ({ generated_utc: UTC, stops: FIXTURE_STOPS }),
			getMapRoutes: async () => [],
			getMapRouteDirections: async () => ({}),
			getBasemap: async () => null,
		},
	};

	return {
		stage: MapStageStub as unknown as Component<Record<string, unknown>>,
		mapPort,
		livePort,
		focusedCoords,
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

	it('opens compact vehicle detail in place with live links and keeps click ripple off controls and sheet', async () => {
		envState.isDesktop = true;
		const ports = createStubPorts();
		render(MapHero, {
			props: { stage: ports.stage, mapPort: ports.mapPort, livePort: ports.livePort },
		});

		expect(
			screen.getByRole('button', { name: 'Stops near me' }).closest('[data-ripple-exempt]'),
		).not.toBeNull();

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
});
