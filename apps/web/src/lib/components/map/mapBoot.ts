import type {
	addProtocol,
	Map as MapLibreMap,
	MapEventType,
	StyleSpecification,
} from 'maplibre-gl';
import type { BasemapFile } from '#lib/schemas/index.ts';
import type {
	CameraInputs,
	CameraLifecycle,
	CameraRecoveryView,
} from '#lib/features/map/mapCamera.ts';
import { applyBasemapTheme, resolveBasemapStyle, type BasemapTheme } from './basemap';
import { constructRecoverableMap } from './maplibreConstructorCleanup';

export interface MapStageImporters {
	maplibre: () => Promise<
		Pick<typeof import('maplibre-gl'), 'Map' | 'AttributionControl' | 'addProtocol'>
	>;
	css: () => Promise<unknown>;
	pmtiles: () => Promise<typeof import('pmtiles')>;
}

/** `bounds`: no valid published bounds, so no camera and no map is constructed. */
export type MapStageFailureKind =
	| 'bounds'
	| 'importer'
	| 'protocol'
	| 'style'
	| 'construct'
	| 'setup';

export interface MapStageFailure {
	readonly kind: MapStageFailureKind;
	readonly retry: () => Promise<void>;
}

export type MapBootRetryClass = 'reload' | 'in-place';

/** Importer and bounds retries reload the page, which refetches the published metadata. */
export function retryClassFor(kind: MapStageFailureKind): MapBootRetryClass {
	return kind === 'importer' || kind === 'bounds' ? 'reload' : 'in-place';
}

export type RecoveryFocus =
	| { readonly kind: 'canvas' }
	| { readonly kind: 'attribution'; readonly href: string | null; readonly expanded: boolean }
	| null;

export type RecoveryView = CameraRecoveryView & { readonly focus: RecoveryFocus };

export interface PmtilesPreparation {
	readonly protocol: import('pmtiles').Protocol;
	readonly PMTiles: typeof import('pmtiles').PMTiles;
}

export interface PmtilesProtocolRegistry {
	prepare(load: MapStageImporters['pmtiles']): Promise<PmtilesPreparation>;
	register(
		add: typeof addProtocol,
		loadPmtiles: MapStageImporters['pmtiles'],
		prepared?: Promise<PmtilesPreparation>,
	): Promise<void>;
}

export function createPmtilesProtocolRegistry(): PmtilesProtocolRegistry {
	let registration: Promise<void> | null = null;
	let preparation: Promise<PmtilesPreparation> | null = null;

	function prepare(load: MapStageImporters['pmtiles']): Promise<PmtilesPreparation> {
		if (preparation) return preparation;
		const next = (async () => {
			const { Protocol, PMTiles } = await load();
			return { protocol: new Protocol(), PMTiles };
		})();
		preparation = next;
		void next.catch(() => {
			if (preparation === next) preparation = null;
		});
		return next;
	}

	async function register(
		add: typeof addProtocol,
		loadPmtiles: MapStageImporters['pmtiles'],
		prepared?: Promise<PmtilesPreparation>,
	): Promise<void> {
		if (registration) return registration;
		const currentPreparation = prepared ?? prepare(loadPmtiles);
		const attemptPromise = currentPreparation.then(({ protocol }) => {
			add('pmtiles', protocol.tile);
		});
		registration = attemptPromise;
		try {
			await attemptPromise;
		} catch (error) {
			if (registration === attemptPromise) registration = null;
			if (preparation === currentPreparation) preparation = null;
			throw error;
		}
	}

	return { prepare, register };
}

const defaultPmtilesRegistry = createPmtilesProtocolRegistry();

export function registerPmtilesProtocol(
	add: typeof addProtocol,
	loadPmtiles: MapStageImporters['pmtiles'],
	prepared?: Promise<PmtilesPreparation>,
): Promise<void> {
	return defaultPmtilesRegistry.register(add, loadPmtiles, prepared);
}

export function collapsePopulatedAttribution(container: HTMLElement): boolean {
	const attribution = container.querySelector<HTMLDetailsElement>(
		'.maplibregl-ctrl-attrib.maplibregl-compact',
	);
	if (
		!attribution?.classList.contains('maplibregl-compact-show') ||
		attribution.classList.contains('maplibregl-attrib-empty')
	) {
		return false;
	}
	attribution.classList.remove('maplibregl-compact-show');
	attribution.removeAttribute('open');
	return true;
}

function styleKey(file: BasemapFile | null): string {
	return file?.url ?? 'minimal';
}

function escapeAttributionHtml(text: string): string {
	if (typeof document !== 'undefined') {
		const span = document.createElement('span');
		span.textContent = text;
		return span.innerHTML;
	}
	return text
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;');
}

function defaultPreflightWebgl(): void {
	const canvas = document.createElement('canvas');
	const context = canvas.getContext('webgl2');
	if (!context) throw new Error('WebGL2 is unavailable');
	context.getExtension('WEBGL_lose_context')?.loseContext();
}

function defaultLoseRuntimeContexts(runtimeContainer: HTMLElement): void {
	for (const canvas of runtimeContainer.querySelectorAll('canvas')) {
		const context = canvas.getContext('webgl2');
		context?.getExtension('WEBGL_lose_context')?.loseContext();
	}
}

function defaultCaptureRecoveryFocus(
	runtimeContainer: HTMLElement | null,
	instance: MapLibreMap,
): RecoveryFocus {
	if (typeof document === 'undefined') return null;
	const focused = document.activeElement;
	if (focused === instance.getCanvas()) return { kind: 'canvas' };
	if (!(focused instanceof HTMLElement) || !runtimeContainer?.contains(focused)) return null;
	const attribution = focused.closest<HTMLDetailsElement>('.maplibregl-ctrl-attrib');
	if (!attribution) return null;
	return {
		kind: 'attribution',
		href: focused.closest('a[href]')?.getAttribute('href') ?? null,
		expanded: attribution.open,
	};
}

function defaultRestoreRecoveryFocus(
	runtimeContainer: HTMLElement | null,
	instance: MapLibreMap,
	focus: RecoveryFocus,
): void {
	if (!focus || typeof document === 'undefined' || document.activeElement !== document.body) return;
	let target: HTMLElement | null = instance.getCanvas();
	if (focus.kind === 'attribution') {
		const attribution =
			runtimeContainer?.querySelector<HTMLDetailsElement>('.maplibregl-ctrl-attrib');
		if (attribution) {
			attribution.open = focus.expanded;
			attribution.classList.toggle('maplibregl-compact-show', focus.expanded);
			target =
				(focus.href
					? Array.from(attribution.querySelectorAll<HTMLAnchorElement>('a[href]')).find(
							(link) => link.getAttribute('href') === focus.href,
						)
					: null) ?? attribution.querySelector<HTMLElement>('.maplibregl-ctrl-attrib-button');
		}
	}
	if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true });
}

function defaultTrustedContextRestored(instance: MapLibreMap, value: unknown): boolean {
	const original = (value as { originalEvent?: WebGLContextEvent } | null)?.originalEvent;
	if (!original?.isTrusted) return false;
	const canvas = instance.getCanvas();
	if (original.target !== canvas) return false;
	const context = canvas.getContext('webgl2');
	return Boolean(context && !context.isContextLost());
}

export interface MapBootResizeObserver {
	observe(target: Element): void;
	disconnect(): void;
}

export interface MapBootEnvironment {
	readonly pmtilesRegistry?: PmtilesProtocolRegistry;
	readonly resolveStyle?: (
		manifest: { basemap: string | null },
		basemap: BasemapFile | null,
		theme: BasemapTheme,
	) => StyleSpecification;
	readonly applyTheme?: (map: MapLibreMap, theme: BasemapTheme) => void;
	readonly constructMap?: typeof constructRecoverableMap;
	readonly preflightWebgl?: () => void;
	readonly loseRuntimeContexts?: (runtimeContainer: HTMLElement) => void;
	readonly createRuntimeContainer?: (host: HTMLElement) => HTMLDivElement;
	readonly createResizeObserver?: (callback: () => void) => MapBootResizeObserver;
	readonly collapseAttribution?: (container: HTMLElement) => boolean;
	readonly captureRecoveryFocus?: (
		runtimeContainer: HTMLElement | null,
		instance: MapLibreMap,
	) => RecoveryFocus;
	readonly restoreRecoveryFocus?: (
		runtimeContainer: HTMLElement | null,
		instance: MapLibreMap,
		focus: RecoveryFocus,
	) => void;
	readonly isTrustedContextRestored?: (instance: MapLibreMap, event: unknown) => boolean;
	readonly reloadPage?: () => void;
	readonly afterAttemptBump?: () => Promise<void>;
	readonly attachRenderReceipt?: (
		runtimeContainer: HTMLElement,
		instance: MapLibreMap,
	) => () => void;
	readonly exposeCameraProbe?: (instance: MapLibreMap) => () => void;
	readonly enableCameraProbe?: boolean;
}

export interface MapBootPropsSnapshot {
	readonly camera: CameraLifecycle;
	readonly basemap: BasemapFile | null | undefined;
	readonly basemapLoader?: (ctx: { signal: AbortSignal }) => Promise<BasemapFile | null>;
	readonly importers: MapStageImporters;
	readonly theme: BasemapTheme;
	readonly interactive: boolean;
	readonly customAttribution: string | null;
	readonly locale?: Record<string, string>;
	readonly cameraValues: () => CameraInputs;
	readonly cameraInputs: () => CameraInputs;
	readonly onready?: (map: MapLibreMap, reportSetupFailure: () => void) => void;
	readonly onorientation?: (orientation: { bearing: number; pitch: number }) => void;
	readonly onrecovering?: () => void;
	readonly onidle?: (map: MapLibreMap) => void;
	readonly onstyleload?: (map: MapLibreMap) => void;
	readonly onthemerepaint?: (map: MapLibreMap) => void;
	readonly onerror?: (failure: MapStageFailure | null) => void;
	readonly onbeforeremove?: (map: MapLibreMap) => void | PromiseLike<unknown>;
	readonly oncleanupfailure?: (error: unknown) => unknown;
}

export interface MapBootOptions {
	readonly readProps: () => MapBootPropsSnapshot;
	readonly readContainer: () => HTMLDivElement | null;
	readonly onAttemptKeyChange?: (key: number) => void;
	readonly onMapChange?: (map: MapLibreMap | null) => void;
	readonly environment?: MapBootEnvironment;
}

interface BootAttempt {
	readonly generation: number;
	readonly container: HTMLDivElement;
	readonly controller: AbortController;
	runtimeContainer: HTMLDivElement | null;
	map: MapLibreMap | null;
	observer: MapBootResizeObserver | null;
	disposers: Array<() => void>;
	initializing: boolean;
	cleaned: boolean;
	recoveryQueued: boolean;
	consumerReleaseStarted: boolean;
	consumerReleasePromise: Promise<void> | null;
}

export interface MapBootController {
	readonly attemptKey: number;
	readonly map: MapLibreMap | null;
	readonly activeFailure: {
		readonly kind: MapStageFailureKind;
		readonly generation: number;
	} | null;
	readonly activeRecoveryView: RecoveryView | null;
	readonly activeStyleKey: string | null;
	readonly activeTheme: BasemapTheme | null;
	mount(): void;
	unmount(): void;
	syncAttribution(text: string | null): void;
	syncCameraInputs(values: CameraInputs, readMeasuredInputs: () => CameraInputs): void;
	syncStyle(basemap: BasemapFile | null | undefined, theme: BasemapTheme): (() => void) | undefined;
	retry(generation: number, kind: MapStageFailureKind, reload?: boolean): Promise<void>;
}

/**
 * Owns the map boot barrier order, failure classification, retry policy, teardown fault isolation,
 * trusted WebGL context recovery, and style/theme/camera/attribution lifecycle.
 */
export function createMapBoot(options: MapBootOptions): MapBootController {
	const env = options.environment ?? {};
	const pmtilesRegistry = env.pmtilesRegistry ?? defaultPmtilesRegistry;
	const resolveStyle = env.resolveStyle ?? resolveBasemapStyle;
	const applyTheme = env.applyTheme ?? applyBasemapTheme;
	const constructMap = env.constructMap ?? constructRecoverableMap;
	const preflightWebgl = env.preflightWebgl ?? defaultPreflightWebgl;
	const loseRuntimeContexts = env.loseRuntimeContexts ?? defaultLoseRuntimeContexts;
	const createRuntimeContainer =
		env.createRuntimeContainer ??
		((host: HTMLElement) => {
			const runtimeContainer = document.createElement('div');
			runtimeContainer.style.width = '100%';
			runtimeContainer.style.height = '100%';
			runtimeContainer.dataset.mapRuntime = '';
			host.append(runtimeContainer);
			return runtimeContainer;
		});
	const createResizeObserver =
		env.createResizeObserver ?? ((callback: () => void) => new ResizeObserver(() => callback()));
	const collapseAttribution = env.collapseAttribution ?? collapsePopulatedAttribution;
	const captureRecoveryFocus = env.captureRecoveryFocus ?? defaultCaptureRecoveryFocus;
	const restoreRecoveryFocus = env.restoreRecoveryFocus ?? defaultRestoreRecoveryFocus;
	const isTrustedContextRestored = env.isTrustedContextRestored ?? defaultTrustedContextRestored;
	const reloadPage = env.reloadPage ?? (() => window.location.reload());
	const afterAttemptBump = env.afterAttemptBump ?? (() => Promise.resolve());

	let attemptKey = 0;
	let mounted = false;
	let retryPending = false;
	let map: MapLibreMap | null = null;
	let updateAttribution: ((text: string | null) => void) | undefined;
	let styleInited = false;
	let activeStyleKey: string | null = null;
	let activeTheme: BasemapTheme | null = null;
	let activeFailure: { kind: MapStageFailureKind; generation: number } | null = null;
	let activeAttempt: BootAttempt | null = null;
	let activeRecoveryView: RecoveryView | null = null;
	let cameraFollowsInputs: MapLibreMap | null = null;

	function setMap(next: MapLibreMap | null): void {
		map = next;
		options.onMapChange?.(next);
	}

	function bumpAttemptKey(): number {
		attemptKey += 1;
		options.onAttemptKeyChange?.(attemptKey);
		return attemptKey;
	}

	function isCurrentAttempt(attempt: BootAttempt): boolean {
		return (
			mounted &&
			activeAttempt === attempt &&
			attempt.generation === attemptKey &&
			!attempt.controller.signal.aborted
		);
	}

	function reportLastResort(error: unknown): void {
		try {
			globalThis.reportError?.(error);
		} catch {
			// A broken platform reporter cannot reopen a disposal path.
		}
	}

	function reportCleanupReporterFailure(cleanupError: unknown, reporterError: unknown): void {
		const failure = new AggregateError(
			[cleanupError, reporterError],
			'MapStage cleanup reporter failed',
		);
		try {
			console.error('MapStage cleanup reporter failed', failure);
		} catch {
			reportLastResort(failure);
		}
	}

	function reportCleanupFailure(error: unknown): void {
		const { oncleanupfailure } = options.readProps();
		if (!oncleanupfailure) {
			try {
				console.error('MapStage cleanup failed', error);
			} catch {
				reportLastResort(error);
			}
			return;
		}
		try {
			const reported = oncleanupfailure(error);
			if (reported && typeof (reported as PromiseLike<unknown>).then === 'function') {
				void Promise.resolve(reported).catch((reporterError) =>
					reportCleanupReporterFailure(error, reporterError),
				);
			}
		} catch (reporterError) {
			reportCleanupReporterFailure(error, reporterError);
		}
	}

	function releaseWithoutEscape(dispose: () => void): void {
		try {
			dispose();
		} catch (error) {
			reportCleanupFailure(error);
		}
	}

	function cleanupAttempt(attempt: BootAttempt): boolean {
		if (attempt.cleaned) return true;
		attempt.cleaned = true;
		attempt.initializing = false;
		const ownedMap = attempt.map;
		attempt.map = null;
		const runtimeContainer = attempt.runtimeContainer;
		attempt.runtimeContainer = null;
		const disposers = attempt.disposers.splice(0);
		const observer = attempt.observer;
		attempt.observer = null;
		if (activeAttempt === attempt) activeAttempt = null;
		if (map === ownedMap) {
			updateAttribution = undefined;
			setMap(null);
		}

		const { onbeforeremove } = options.readProps();
		const cleanupErrors: unknown[] = [];
		const release = (dispose: () => void): void => {
			try {
				dispose();
			} catch (error) {
				cleanupErrors.push(error);
			}
		};
		release(() => attempt.controller.abort());
		if (observer) release(() => observer.disconnect());
		if (ownedMap && onbeforeremove && !attempt.consumerReleaseStarted) {
			attempt.consumerReleaseStarted = true;
			release(() => {
				void Promise.resolve(onbeforeremove(ownedMap)).catch(reportCleanupFailure);
			});
		}
		let pendingDisposers = disposers;
		for (let pass = 0; pass < 2 && pendingDisposers.length > 0; pass += 1) {
			const retainedDisposers: Array<() => void> = [];
			for (const dispose of pendingDisposers) {
				try {
					dispose();
				} catch (error) {
					cleanupErrors.push(error);
					retainedDisposers.push(dispose);
				}
			}
			pendingDisposers = retainedDisposers;
		}
		if (ownedMap) release(() => ownedMap.setStyle(null));
		if (ownedMap) release(() => ownedMap.remove());
		if (runtimeContainer) release(() => runtimeContainer.remove());
		for (const error of cleanupErrors) reportCleanupFailure(error);
		return cleanupErrors.length === 0 && pendingDisposers.length === 0;
	}

	function releaseConsumerForRecovery(attempt: BootAttempt): Promise<void> {
		if (attempt.consumerReleasePromise) return attempt.consumerReleasePromise;
		const ownedMap = attempt.map;
		const { onbeforeremove } = options.readProps();
		if (!ownedMap || !onbeforeremove) return Promise.resolve();
		attempt.consumerReleaseStarted = true;
		try {
			attempt.consumerReleasePromise = Promise.resolve(onbeforeremove(ownedMap)).then(() => {});
		} catch (error) {
			attempt.consumerReleasePromise = Promise.reject(error);
		}
		return attempt.consumerReleasePromise;
	}

	function ownMapListener(
		attempt: BootAttempt,
		instance: MapLibreMap,
		type: keyof MapEventType,
		listener: (event: unknown) => void,
	): () => void {
		let active = true;
		const dispose = () => {
			if (!active) return;
			instance.off(type, listener);
			active = false;
		};
		attempt.disposers.push(dispose);
		try {
			instance.on(type, listener);
		} catch (error) {
			try {
				dispose();
			} catch {
				// The attempt ledger keeps the disposer active for the teardown retry.
			}
			throw error;
		}
		return dispose;
	}

	function ownMapControl(
		attempt: BootAttempt,
		instance: MapLibreMap,
		control: Parameters<MapLibreMap['addControl']>[0],
		position?: Parameters<MapLibreMap['addControl']>[1],
	): () => void {
		let active = true;
		const dispose = () => {
			if (!active) return;
			instance.removeControl(control);
			active = false;
		};
		attempt.disposers.push(dispose);
		try {
			instance.addControl(control, position);
		} catch (error) {
			try {
				dispose();
			} catch {
				// The attempt ledger retains the exact partial-control receipt.
			}
			throw error;
		}
		return dispose;
	}

	function reportFailure(generation: number, kind: MapStageFailureKind): void {
		activeFailure = { kind, generation };
		options.readProps().onerror?.({ kind, retry: () => retry(generation, kind) });
	}

	function failAttempt(attempt: BootAttempt, kind: MapStageFailureKind): void {
		if (!isCurrentAttempt(attempt)) return;
		activeFailure = { kind, generation: attempt.generation };
		cleanupAttempt(attempt);
		options.readProps().onerror?.({ kind, retry: () => retry(attempt.generation, kind) });
	}

	async function recoverAttempt(attempt: BootAttempt, instance: MapLibreMap): Promise<void> {
		if (!isCurrentAttempt(attempt) || attempt.map !== instance) return;
		const props = options.readProps();
		const view: RecoveryView = {
			...props.camera.capture(instance, props.cameraInputs()),
			focus: captureRecoveryFocus(attempt.runtimeContainer, instance),
		};
		activeRecoveryView = view;
		try {
			props.onrecovering?.();
		} catch (error) {
			reportCleanupFailure(error);
			failAttempt(attempt, 'setup');
			return;
		}
		try {
			await releaseConsumerForRecovery(attempt);
		} catch (error) {
			reportCleanupFailure(error);
			if (isCurrentAttempt(attempt)) failAttempt(attempt, 'setup');
			return;
		}
		if (!isCurrentAttempt(attempt)) return;
		if (!cleanupAttempt(attempt)) {
			reportFailure(attempt.generation, 'setup');
			return;
		}
		const nextGeneration = bumpAttemptKey();
		await afterAttemptBump();
		if (mounted && attemptKey === nextGeneration) await startAttempt(nextGeneration, view);
	}

	function queueRecovery(attempt: BootAttempt, instance: MapLibreMap, value: unknown): void {
		if (!isCurrentAttempt(attempt) || attempt.map !== instance || attempt.recoveryQueued) return;
		if (!isTrustedContextRestored(instance, value)) return;
		attempt.recoveryQueued = true;
		queueMicrotask(() => {
			void recoverAttempt(attempt, instance).catch((error) => {
				reportCleanupFailure(error);
				if (isCurrentAttempt(attempt)) failAttempt(attempt, 'setup');
			});
		});
	}

	async function retry(
		generation: number,
		kind: MapStageFailureKind,
		reload = retryClassFor(kind) === 'reload',
	): Promise<void> {
		if (
			!mounted ||
			retryPending ||
			activeFailure?.generation !== generation ||
			activeFailure.kind !== kind
		) {
			return;
		}
		retryPending = true;
		if (reload) {
			reloadPage();
			return;
		}
		activeFailure = null;
		options.readProps().onerror?.(null);
		const nextGeneration = bumpAttemptKey();
		await afterAttemptBump();
		try {
			if (mounted) await startAttempt(nextGeneration, activeRecoveryView ?? undefined);
		} finally {
			retryPending = false;
		}
	}

	async function startAttempt(generation: number, recoveryView?: RecoveryView): Promise<void> {
		const container = options.readContainer();
		if (!mounted || !container || activeAttempt?.initializing) return;
		const initialProps = options.readProps();
		// Without published bounds there is no camera: import, tiles and constructor all stay idle.
		if (!initialProps.camera.initial(initialProps.cameraValues())) {
			reportFailure(generation, 'bounds');
			return;
		}
		const attempt: BootAttempt = {
			generation,
			container,
			controller: new AbortController(),
			runtimeContainer: null,
			map: null,
			observer: null,
			disposers: [],
			initializing: true,
			cleaned: false,
			recoveryQueued: false,
			consumerReleaseStarted: false,
			consumerReleasePromise: null,
		};
		activeAttempt = attempt;

		const basemapPromise = Promise.resolve()
			.then(() =>
				initialProps.basemapLoader
					? initialProps.basemapLoader({ signal: attempt.controller.signal })
					: (initialProps.basemap ?? null),
			)
			.catch(() => null);

		let failureKind: MapStageFailureKind = 'importer';
		try {
			const prepared = pmtilesRegistry.prepare(initialProps.importers.pmtiles);
			void Promise.all([prepared, basemapPromise])
				.then(([{ protocol, PMTiles }, initialBasemap]) => {
					if (!initialBasemap || !isCurrentAttempt(attempt)) return;
					const url = initialBasemap.url;
					const archive = protocol.get(url) ?? new PMTiles(url);
					protocol.add(archive);
					return archive.getHeader();
				})
				.catch(() => {});
			const [maplibreModule] = await Promise.all([
				initialProps.importers.maplibre(),
				initialProps.importers.css(),
			]);
			if (!isCurrentAttempt(attempt)) return;
			const maplibregl = maplibreModule;
			failureKind = 'protocol';
			await pmtilesRegistry.register(
				maplibregl.addProtocol,
				initialProps.importers.pmtiles,
				prepared,
			);
			if (!isCurrentAttempt(attempt)) return;
			const initialBasemap = await basemapPromise;
			if (!isCurrentAttempt(attempt)) return;

			const currentProps = options.readProps();
			styleInited = true;
			activeStyleKey = styleKey(initialBasemap);
			activeTheme = currentProps.theme;
			failureKind = 'style';
			const style: StyleSpecification = resolveStyle(
				{ basemap: initialBasemap ? '' : null },
				initialBasemap,
				currentProps.theme,
			);

			failureKind = 'bounds';
			// One measurement frames the constructor and the camera attach: the map's own nodes go
			// inside the container and do not move the chrome around it.
			const initialInputs = currentProps.cameraInputs();
			const viewport = currentProps.camera.initial(initialInputs);
			if (!viewport) throw new Error('Published map bounds are unavailable');
			failureKind = 'construct';
			preflightWebgl();
			const runtimeContainer = createRuntimeContainer(attempt.container);
			attempt.runtimeContainer = runtimeContainer;
			let instance: MapLibreMap;
			try {
				instance = constructMap(
					maplibregl.Map,
					{
						container: runtimeContainer,
						style,
						...viewport,
						...(currentProps.interactive ? {} : { interactive: false }),
						// Synchronized swapchain prevents front-buffer flashing under translucent overlays and 30 fps 3D live repaints.
						canvasContextAttributes: { desynchronized: false },
						locale: currentProps.locale,
						attributionControl: false,
					},
					reportCleanupFailure,
				);
			} catch (error) {
				releaseWithoutEscape(() => loseRuntimeContexts(runtimeContainer));
				throw error;
			}
			attempt.map = instance;
			if (env.attachRenderReceipt) {
				attempt.disposers.push(env.attachRenderReceipt(runtimeContainer, instance));
			}
			if (env.enableCameraProbe && env.exposeCameraProbe) {
				attempt.disposers.push(env.exposeCameraProbe(instance));
			}
			currentProps.camera.attach(instance, initialInputs, recoveryView);
			const reportOrientation = () => {
				if (isCurrentAttempt(attempt)) {
					options.readProps().onorientation?.({
						bearing: instance.getBearing(),
						pitch: instance.getPitch(),
					});
				}
			};
			if (currentProps.onorientation) {
				ownMapListener(attempt, instance, 'rotate', reportOrientation);
				ownMapListener(attempt, instance, 'pitch', reportOrientation);
				reportOrientation();
			}
			let currentAttribution: string | null;
			let releaseAttribution: (() => void) | undefined;
			function setAttribution(text: string | null) {
				if (releaseAttribution && text === currentAttribution) return;
				const focus = releaseAttribution
					? captureRecoveryFocus(attempt.runtimeContainer, instance)
					: null;
				if (releaseAttribution) {
					releaseAttribution();
					attempt.disposers.splice(attempt.disposers.indexOf(releaseAttribution), 1);
				}
				releaseAttribution = ownMapControl(
					attempt,
					instance,
					new maplibregl.AttributionControl({
						compact: true,
						...(text ? { customAttribution: escapeAttributionHtml(text) } : {}),
					}),
					'bottom-right',
				);
				currentAttribution = text;
				if (focus?.kind === 'attribution') {
					restoreRecoveryFocus(attempt.runtimeContainer, instance, focus);
				}
			}
			setAttribution(currentProps.customAttribution);
			updateAttribution = (text) => {
				try {
					setAttribution(text);
				} catch (error) {
					reportCleanupFailure(error);
				}
			};
			setMap(instance);

			failureKind = 'setup';
			const handleLoad = () => {
				if (!isCurrentAttempt(attempt)) return;
				const reportSetupFailure = () => {
					if (isCurrentAttempt(attempt)) failAttempt(attempt, 'setup');
				};
				try {
					instance.resize();
					ownMapListener(attempt, instance, 'webglcontextrestored', (event) =>
						queueRecovery(attempt, instance, event),
					);
					options.readProps().onready?.(instance, reportSetupFailure);
					if (!isCurrentAttempt(attempt)) return;
				} catch {
					reportSetupFailure();
				}
			};
			ownMapListener(attempt, instance, 'load', handleLoad);
			let releaseIdle = () => {};
			let idleDelivered = false;
			const handleIdle = () => {
				releaseWithoutEscape(releaseIdle);
				if (idleDelivered || attempt.recoveryQueued || !isCurrentAttempt(attempt)) return;
				idleDelivered = true;
				options.readProps().onidle?.(instance);
				if (recoveryView && activeRecoveryView === recoveryView) activeRecoveryView = null;
				if (recoveryView?.focus) {
					void afterAttemptBump().then(() => {
						if (isCurrentAttempt(attempt)) {
							restoreRecoveryFocus(attempt.runtimeContainer, instance, recoveryView.focus);
						}
					});
				}
			};
			releaseIdle = ownMapListener(attempt, instance, 'idle', handleIdle);
			let releaseStyleData = () => {};
			let releaseSourceData = () => {};
			const handleAttributionCollapse = () => {
				if (recoveryView?.focus?.kind === 'attribution') return;
				if (!isCurrentAttempt(attempt) || !collapseAttribution(attempt.container)) return;
				releaseWithoutEscape(releaseStyleData);
				releaseWithoutEscape(releaseSourceData);
			};
			releaseStyleData = ownMapListener(attempt, instance, 'styledata', handleAttributionCollapse);
			releaseSourceData = ownMapListener(
				attempt,
				instance,
				'sourcedata',
				handleAttributionCollapse,
			);
			const claimCamera = (value: unknown) => {
				options.readProps().camera.claim(value);
			};
			const claimBoxZoom = () => {
				options.readProps().camera.interact();
			};
			ownMapListener(attempt, instance, 'movestart', claimCamera);
			ownMapListener(attempt, instance, 'boxzoomend', claimBoxZoom);
			attempt.observer = createResizeObserver(() => {
				if (isCurrentAttempt(attempt)) {
					instance.resize();
					const liveProps = options.readProps();
					liveProps.camera.update(instance, liveProps.cameraInputs());
				}
			});
			attempt.observer.observe(attempt.container);
			attempt.initializing = false;
		} catch {
			failAttempt(attempt, failureKind);
		}
	}

	function mount(): void {
		mounted = true;
		void startAttempt(attemptKey);
	}

	function unmount(): void {
		mounted = false;
		if (activeAttempt) cleanupAttempt(activeAttempt);
		activeRecoveryView = null;
	}

	function syncAttribution(text: string | null): void {
		if (map) updateAttribution?.(text);
	}

	function syncCameraInputs(values: CameraInputs, readMeasuredInputs: () => CameraInputs): void {
		const { camera } = options.readProps();
		const framed = camera.initial(values) !== null;
		const instance = map;
		if (!framed) {
			if (activeAttempt && !activeAttempt.initializing) failAttempt(activeAttempt, 'bounds');
		} else if (instance) {
			if (cameraFollowsInputs === instance) camera.update(instance, readMeasuredInputs());
			cameraFollowsInputs = instance;
		} else if (activeFailure?.kind === 'bounds') {
			void retry(activeFailure.generation, 'bounds', false);
		}
	}

	function syncStyle(
		basemap: BasemapFile | null | undefined,
		theme: BasemapTheme,
	): (() => void) | undefined {
		const m = map;
		if (!m) return undefined;
		if (basemap === undefined) {
			if (activeTheme !== theme) {
				applyTheme(m, theme);
				activeTheme = theme;
				options.readProps().onthemerepaint?.(m);
			}
			return undefined;
		}
		const nextStyleKey = styleKey(basemap);
		if (!styleInited) {
			styleInited = true;
			activeStyleKey = nextStyleKey;
			activeTheme = theme;
			return undefined;
		}
		if (activeStyleKey === nextStyleKey) {
			if (activeTheme !== theme) {
				applyTheme(m, theme);
				activeTheme = theme;
				options.readProps().onthemerepaint?.(m);
			}
			return undefined;
		}
		activeStyleKey = nextStyleKey;
		activeTheme = theme;
		const attempt = activeAttempt;
		if (!attempt || attempt.map !== m) return undefined;
		let releaseStyleLoad = () => {};
		const handleStyleLoad = () => {
			releaseWithoutEscape(releaseStyleLoad);
			if (!isCurrentAttempt(attempt)) return;
			try {
				options.readProps().onstyleload?.(m);
			} catch {
				failAttempt(attempt, 'setup');
			}
		};
		releaseStyleLoad = ownMapListener(attempt, m, 'style.load', handleStyleLoad);
		try {
			m.setStyle(resolveStyle({ basemap: basemap ? '' : null }, basemap, theme));
		} catch (error) {
			releaseWithoutEscape(releaseStyleLoad);
			throw error;
		}
		return () => releaseWithoutEscape(releaseStyleLoad);
	}

	return {
		get attemptKey() {
			return attemptKey;
		},
		get map() {
			return map;
		},
		get activeFailure() {
			return activeFailure;
		},
		get activeRecoveryView() {
			return activeRecoveryView;
		},
		get activeStyleKey() {
			return activeStyleKey;
		},
		get activeTheme() {
			return activeTheme;
		},
		mount,
		unmount,
		syncAttribution,
		syncCameraInputs,
		syncStyle,
		retry,
	};
}
