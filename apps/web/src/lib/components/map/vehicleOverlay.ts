import type { Map as MapLibreMap, PointLike } from 'maplibre-gl';
import { VEHICLE_HIGHLIGHT_STYLE, type VehicleFC, type VehicleFeature } from './vehicleLayer';
import type { NearTarget } from './nearTargetLayer';
import {
	VEHICLE_ICON,
	HEADING_ICON,
	SILENT_ICON,
	VEHICLE_MARKER_GEOMETRY,
	resolveColor,
	spriteCanvasesFor,
	spritePaletteFor,
	statusBodyIconId,
	type VehicleSpriteReceipt,
} from './vehicleSprites';
import type { LiveVehicle3dLayer } from './vehicleMesh3d';
import {
	LIVE_VEHICLES_3D_LAYER_ID,
	MAP_3D_PITCH_START,
	map3dBlendFactor,
} from '#lib/features/map/recordLayerIds.ts';

type VehicleMesh3dModule = typeof import('./vehicleMesh3d');

export const VEHICLE_OVERLAY_RECEIPT = Symbol.for('transit.map.vehicleOverlayReceipt');
export const CROWDING_BADGE_MIN_ZOOM = 13;

/** The state badge a vehicle shows at this zoom, if any. */
export function visibleBadge(mark: string | undefined, zoom: number): string {
	return mark && zoom >= CROWDING_BADGE_MIN_ZOOM ? mark : '';
}

export interface VehicleOverlayReceipt {
	readonly generation: number;
	readonly drawSequence: number;
	readonly projectedCount: number;
	readonly paintedBodyCount: number;
	readonly transform: string;
	readonly drawable: boolean;
	readonly destroyed: boolean;
	readonly bodyRenderer?: '2d' | '3d';
	readonly threeDReady?: boolean;
}

export interface VehicleOverlay {
	readonly receipt: VehicleOverlayReceipt;
	draw(features: VehicleFC): void;
	redraw(): void;
	setScene(
		stale: boolean,
		nearTarget: NearTarget | null,
		hoveredId: string | null,
		selectedId: string | null,
	): boolean;
	setSprites(sprites: VehicleSpriteReceipt, pin: ImageData): void;
	pick(point: PointLike): string | null;
	warm3d?(): void;
	hold(): void;
	resume(): void;
	destroy(): void;
}

interface BodyHit {
	id: string;
	left: number;
	top: number;
	right: number;
	bottom: number;
}

interface ProjectedVehicle {
	feature: VehicleFeature;
	index: number;
	x: number;
	y: number;
	baseSize: number;
	bodySizeFactor: number;
}

const BOX = VEHICLE_MARKER_GEOMETRY.box;
const LATE_BODY = statusBodyIconId('late');
const EARLY_BODY = statusBodyIconId('early');
const ICON_PADDING = 2;
const RAD = Math.PI / 180;
let nextGeneration = 0;

function lerp(value: number, from: number, to: number, first: number, last: number): number {
	const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
	return first + (last - first) * t;
}

function vehicleScale(zoom: number, detailScale: number): number {
	return lerp(zoom, 11, 12, 0.6, detailScale);
}

function delayPriority({ feature }: ProjectedVehicle): number {
	const { body } = feature.properties;
	return Number(body === LATE_BODY || body === EARLY_BODY);
}

function sameTarget(a: NearTarget | null, b: NearTarget | null): boolean {
	return (
		a?.lat === b?.lat && a?.lon === b?.lon && a?.label === b?.label && a?.precision === b?.precision
	);
}

function imageCanvas(image: ImageData): HTMLCanvasElement {
	const canvas = document.createElement('canvas');
	canvas.width = image.width;
	canvas.height = image.height;
	const context = canvas.getContext('2d');
	if (!context) throw new Error('Map overlay sprite canvas unavailable');
	context.putImageData(image, 0, 0);
	return canvas;
}

function spriteAtlas(sprites: VehicleSpriteReceipt): ReadonlyMap<string, HTMLCanvasElement> {
	const direct = spriteCanvasesFor(sprites);
	if (direct) return direct;
	return new Map(
		Object.entries(sprites.sprites).map(([id, image]) => {
			if (image.width !== BOX * sprites.pixelRatio || image.height !== BOX * sprites.pixelRatio) {
				throw new Error(`Map overlay sprite ${id} has an unexpected backing size`);
			}
			return [id, imageCanvas(image)];
		}),
	);
}

export function createVehicleOverlay(
	map: MapLibreMap,
	sprites: VehicleSpriteReceipt,
	pin: ImageData,
	onPaint?: (receipt: VehicleOverlayReceipt) => void,
	onUnavailable?: () => void,
	options: {
		minimumBodySize?: number;
		enable3d?: boolean;
		load3d?: () => Promise<VehicleMesh3dModule>;
	} = {},
): VehicleOverlay {
	const glCanvas = map.getCanvas();
	const forcedColors = window.matchMedia('(forced-colors: active)');
	const canvas = document.createElement('canvas');
	canvas.setAttribute('aria-hidden', 'true');
	canvas.dataset.slot = 'vehicle-overlay';
	canvas.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;';
	const context = canvas.getContext('2d');
	if (!context) throw new Error('Map overlay 2D context unavailable');
	const ctx: CanvasRenderingContext2D = context;
	let spriteBytes = sprites;
	let pinBytes = pin;
	let atlas = spriteAtlas(spriteBytes);
	let pinCanvas = imageCanvas(pinBytes);
	let highlightCasing = resolveColor(VEHICLE_HIGHLIGHT_STYLE.casingToken, 'rgb(20, 20, 20)');
	let highlightRing = resolveColor(VEHICLE_HIGHLIGHT_STYLE.ringToken, 'rgb(255, 95, 87)');
	let features: VehicleFC = { type: 'FeatureCollection', features: [] };
	let stale = false;
	let nearTarget: NearTarget | null = null;
	let hoveredId: string | null = null;
	let selectedId: string | null = null;
	let mapLost = false;
	let canvasLost = false;
	let stopping = false;
	let destroyed = false;
	let renderListenerPending = false;
	let lossListenerPending = false;
	let canvasLossListenerPending = false;
	let canvasRestoreListenerPending = false;
	let canvasPending = false;
	let transform = '';
	let hasTransformSnapshot = false;
	let snapGlWidth = 0;
	let snapGlHeight = 0;
	let snapStyleWidth = '';
	let snapStyleHeight = '';
	let snapLng = NaN;
	let snapLat = NaN;
	let snapZoom = NaN;
	let snapBearing = NaN;
	let snapPitch = NaN;
	let snapRoll = NaN;
	let snapFov = NaN;
	let snapPadTop: number | undefined;
	let snapPadRight: number | undefined;
	let snapPadBottom: number | undefined;
	let snapPadLeft: number | undefined;
	let currentAlpha = 1;
	let mesh3d: LiveVehicle3dLayer | null = null;
	let mesh3dLoading: Promise<void> | null = null;
	let mesh3dLoadFailed = false;
	let renderDirty = false;
	let canvasHasContent = false;
	const visible: ProjectedVehicle[] = [];
	let hits: BodyHit[] = [];
	const generation = ++nextGeneration;
	let receipt: VehicleOverlayReceipt = {
		generation,
		drawSequence: 0,
		projectedCount: 0,
		paintedBodyCount: 0,
		transform: '',
		drawable: false,
		destroyed: false,
		bodyRenderer: '2d',
		threeDReady: false,
	};
	Object.defineProperty(canvas, VEHICLE_OVERLAY_RECEIPT, { get: () => receipt });

	function is3dBodiesActive(): boolean {
		return Boolean(
			mesh3d && mesh3d.active && !forcedColors.matches && map.getPitch() > MAP_3D_PITCH_START,
		);
	}

	function ensure3dLoaded(): void {
		if (
			!options.enable3d ||
			destroyed ||
			stopping ||
			mesh3d ||
			mesh3dLoading ||
			mesh3dLoadFailed ||
			forcedColors.matches
		) {
			return;
		}
		const load = options.load3d ?? (() => import('./vehicleMesh3d'));
		mesh3dLoading = load()
			.then((module) => {
				mesh3dLoading = null;
				if (destroyed || stopping) return;
				const layer3d = module.createLiveVehicle3dLayer(map, {
					minimumBodySize: options.minimumBodySize,
					onReady: () => {
						if (destroyed || stopping) return;
						renderDirty = true;
						map.triggerRepaint?.();
					},
				});
				mesh3d = layer3d;
				layer3d.setForcedColors(forcedColors.matches);
				layer3d.setPalette(spritePaletteFor(spriteBytes));
				layer3d.setScene(stale, hoveredId, selectedId);
				layer3d.setFeatures(features);
				layer3d.ensureAttached();
				if (map.getPitch() > MAP_3D_PITCH_START) {
					renderDirty = true;
					map.triggerRepaint?.();
				}
			})
			.catch(() => {
				mesh3dLoading = null;
				mesh3dLoadFailed = true;
			});
	}

	function readCameraChanged(): boolean {
		const center = map.getCenter();
		const padding = map.getPadding();
		const glW = glCanvas.width;
		const glH = glCanvas.height;
		const styleW = glCanvas.style.width;
		const styleH = glCanvas.style.height;
		const lng = center.lng;
		const lat = center.lat;
		const zoom = map.getZoom();
		const bearing = map.getBearing();
		const pitch = map.getPitch();
		const roll = map.getRoll();
		const fov = map.getVerticalFieldOfView();
		return (
			!hasTransformSnapshot ||
			glW !== snapGlWidth ||
			glH !== snapGlHeight ||
			styleW !== snapStyleWidth ||
			styleH !== snapStyleHeight ||
			lng !== snapLng ||
			lat !== snapLat ||
			zoom !== snapZoom ||
			bearing !== snapBearing ||
			pitch !== snapPitch ||
			roll !== snapRoll ||
			fov !== snapFov ||
			padding.top !== snapPadTop ||
			padding.right !== snapPadRight ||
			padding.bottom !== snapPadBottom ||
			padding.left !== snapPadLeft
		);
	}

	function commitTransformKey(): string {
		const center = map.getCenter();
		const padding = map.getPadding();
		const glW = glCanvas.width;
		const glH = glCanvas.height;
		const styleW = glCanvas.style.width;
		const styleH = glCanvas.style.height;
		const lng = center.lng;
		const lat = center.lat;
		const zoom = map.getZoom();
		const bearing = map.getBearing();
		const pitch = map.getPitch();
		const roll = map.getRoll();
		const fov = map.getVerticalFieldOfView();
		if (
			hasTransformSnapshot &&
			glW === snapGlWidth &&
			glH === snapGlHeight &&
			styleW === snapStyleWidth &&
			styleH === snapStyleHeight &&
			lng === snapLng &&
			lat === snapLat &&
			zoom === snapZoom &&
			bearing === snapBearing &&
			pitch === snapPitch &&
			roll === snapRoll &&
			fov === snapFov &&
			padding.top === snapPadTop &&
			padding.right === snapPadRight &&
			padding.bottom === snapPadBottom &&
			padding.left === snapPadLeft
		) {
			return transform;
		}
		hasTransformSnapshot = true;
		snapGlWidth = glW;
		snapGlHeight = glH;
		snapStyleWidth = styleW;
		snapStyleHeight = styleH;
		snapLng = lng;
		snapLat = lat;
		snapZoom = zoom;
		snapBearing = bearing;
		snapPitch = pitch;
		snapRoll = roll;
		snapFov = fov;
		snapPadTop = padding.top;
		snapPadRight = padding.right;
		snapPadBottom = padding.bottom;
		snapPadLeft = padding.left;
		transform = `${glW}|${glH}|${styleW}|${styleH}|${lng}|${lat}|${zoom}|${bearing}|${pitch}|${roll}|${fov}|${padding.top ?? ''}|${padding.right ?? ''}|${padding.bottom ?? ''}|${padding.left ?? ''}`;
		return transform;
	}

	function sizeCanvas(): { width: number; height: number; scaleX: number; scaleY: number } {
		const width = Number.parseFloat(glCanvas.style.width) || glCanvas.getBoundingClientRect().width;
		const height =
			Number.parseFloat(glCanvas.style.height) || glCanvas.getBoundingClientRect().height;
		if (!(width > 0 && height > 0)) return { width: 0, height: 0, scaleX: 1, scaleY: 1 };
		if (canvas.width !== glCanvas.width || canvas.height !== glCanvas.height) {
			canvas.width = glCanvas.width;
			canvas.height = glCanvas.height;
			canvasHasContent = false;
		}
		const cssWidth = `${width}px`;
		const cssHeight = `${height}px`;
		if (canvas.style.width !== cssWidth) canvas.style.width = cssWidth;
		if (canvas.style.height !== cssHeight) canvas.style.height = cssHeight;
		const scaleX = canvas.width / width;
		const scaleY = canvas.height / height;
		ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
		ctx.imageSmoothingEnabled = true;
		currentAlpha = 1;
		ctx.globalAlpha = 1;
		return { width, height, scaleX, scaleY };
	}

	function drawSprite(id: string, x: number, y: number, size: number, opacity: number): boolean {
		const image = atlas.get(id);
		if (!image) return false;
		if (currentAlpha !== opacity) {
			ctx.globalAlpha = opacity;
			currentAlpha = opacity;
		}
		ctx.drawImage(image, x - size / 2, y - size / 2, size, size);
		canvasHasContent = true;
		return true;
	}

	function opacityFor(feature: VehicleFeature): number {
		const id = feature.properties.id;
		return id === hoveredId
			? 1
			: id === selectedId || feature.properties.selected === 1
				? 0.95
				: stale
					? 0.45
					: 1;
	}

	function paint(): void {
		if (destroyed || stopping || mapLost || canvasLost) return;
		if (typeof ctx.isContextLost === 'function' && ctx.isContextLost()) {
			canvasLost = true;
			suspend();
			return;
		}
		renderDirty = false;
		const pitchDeg = map.getPitch();
		if (options.enable3d && pitchDeg > MAP_3D_PITCH_START && !forcedColors.matches) {
			ensure3dLoaded();
		}
		const using3d = Boolean(
			mesh3d && mesh3d.active && !forcedColors.matches && pitchDeg > MAP_3D_PITCH_START,
		);
		const list = features.features;
		const zoom = map.getZoom();
		const fade3d = using3d ? map3dBlendFactor(pitchDeg) : 0;
		const body2dAlpha = 1 - fade3d;
		const draw2dBodies = body2dAlpha > 0.01;
		let needs2d = Boolean(nearTarget);
		if (!needs2d && list.length > 0) {
			if (draw2dBodies) {
				needs2d = true;
			} else {
				const showCrowding = zoom >= CROWDING_BADGE_MIN_ZOOM;
				for (let index = 0; index < list.length; index++) {
					const props = list[index]!.properties;
					if (props.matched !== 1) continue;
					if ((showCrowding && props.mark) || (!stale && props.stale === 1)) {
						needs2d = true;
						break;
					}
				}
			}
		}
		if (!needs2d) {
			if (canvasHasContent) {
				const { width, height } = sizeCanvas();
				if (!width || !height) return;
				if (canvasHasContent) {
					ctx.clearRect(0, 0, width, height);
					canvasHasContent = false;
				}
			} else {
				const width =
					Number.parseFloat(glCanvas.style.width) || glCanvas.getBoundingClientRect().width;
				const height =
					Number.parseFloat(glCanvas.style.height) || glCanvas.getBoundingClientRect().height;
				if (!(width > 0 && height > 0)) return;
			}
			transform = commitTransformKey();
			hits.length = 0;
			receipt = {
				generation,
				drawSequence: receipt.drawSequence + 1,
				projectedCount: list.length,
				paintedBodyCount: using3d ? mesh3d!.drawnCount : 0,
				transform,
				drawable: true,
				destroyed: false,
				bodyRenderer: using3d ? '3d' : '2d',
				threeDReady: Boolean(mesh3d?.ready),
			};
			onPaint?.(receipt);
			return;
		}
		const { width, height, scaleX, scaleY } = sizeCanvas();
		if (!width || !height) return;
		transform = commitTransformKey();
		if (canvasHasContent) {
			ctx.clearRect(0, 0, width, height);
			canvasHasContent = false;
		}
		hits.length = 0;
		const pitchRad = pitchDeg * RAD;
		const tanPitch = pitchDeg === 0 ? 0 : Math.tan(pitchRad);
		const cosPitch = pitchDeg === 0 ? 1 : Math.cos(pitchRad);
		const sinPitch = pitchDeg === 0 ? 0 : Math.sin(pitchRad);
		const cameraBearingRad = map.getBearing() * RAD;
		const cosCameraBearing = Math.cos(cameraBearingRad);
		const sinCameraBearing = Math.sin(cameraBearingRad);
		const roll = map.getRoll();
		const padding = map.getPadding();
		const fovRad = map.getVerticalFieldOfView() * RAD;
		const cameraDistance = height / (2 * Math.tan(fovRad / 2));
		const centerX = width / 2 + ((padding.left ?? 0) - (padding.right ?? 0)) / 2;
		const centerY = height / 2 + ((padding.top ?? 0) - (padding.bottom ?? 0)) / 2;
		const depthRatioAt = (y: number): number =>
			pitchDeg === 0 ? 1 : 1 + (tanPitch * (y - centerY)) / cameraDistance;
		const viewportPitchScaleAt = (y: number): number =>
			Math.max(0, Math.min(4, 0.5 + 0.5 * depthRatioAt(y)));
		const { z11, z15 } = VEHICLE_MARKER_GEOMETRY.bodyIconSize;
		const collisionBase = (BOX / 2) * lerp(Math.floor(zoom) + 1, 11, 15, z11, z15) + ICON_PADDING;
		const collisionHalfBoxAt = (y: number): number => collisionBase * (0.5 + 0.5 * depthRatioAt(y));
		const headingAngleAt = (feature: VehicleFeature, x: number, y: number): number => {
			const bearing = feature.properties.bearing * RAD;
			if (pitchDeg === 0 && roll === 0) return bearing - cameraBearingRad;
			if (roll !== 0) {
				const [lon, lat] = feature.geometry.coordinates;
				const west = map.project([lon - 0.00001, lat]);
				const east = map.project([lon + 0.00001, lat]);
				return bearing + Math.atan2(east.y - west.y, east.x - west.x);
			}
			const depth = depthRatioAt(y);
			const eastX =
				cosCameraBearing - ((x - centerX) / cameraDistance) * sinPitch * sinCameraBearing;
			const eastY = -depth * cosPitch * sinCameraBearing;
			return bearing + Math.atan2(eastY, eastX);
		};
		const detailScale = lerp(zoom, 11, 15, z11, z15);
		// Keep the larger silhouette and its internal contrast in forced-colors mode.
		const minimum = (options.minimumBodySize ?? 0) / BOX;
		const baseSize = Math.max(
			minimum,
			forcedColors.matches ? detailScale : vehicleScale(zoom, detailScale),
		);
		visible.length = 0;
		const minX = -BOX * 4;
		const minY = -BOX * 4;
		const maxX = width + BOX * 4;
		const maxY = height + BOX * 4;
		const hasHighlight = hoveredId !== null || selectedId !== null;
		// Project without copying coordinate tuples; reuse `visible` across frames.
		for (let index = 0; index < list.length; index++) {
			const feature = list[index]!;
			if (feature.properties.matched !== 1) continue;
			const point = map.project(feature.geometry.coordinates as [number, number]);
			const { x, y } = point;
			if (
				!Number.isFinite(x) ||
				!Number.isFinite(y) ||
				x < minX ||
				y < minY ||
				x > maxX ||
				y > maxY
			)
				continue;
			visible.push({
				feature,
				index,
				x,
				y,
				baseSize,
				bodySizeFactor: Math.max(minimum, baseSize * viewportPitchScaleAt(y)),
			});
		}

		if (hasHighlight && !using3d) {
			for (let i = 0; i < visible.length; i++) {
				const { feature, x, y } = visible[i]!;
				const hovered = feature.properties.id === hoveredId;
				const selected = feature.properties.id === selectedId;
				if (!hovered && !selected) continue;
				const circleScale = Math.max(0, depthRatioAt(y));
				const radius = Math.max(
					lerp(zoom, 11, 15, hovered ? 15 : 13, hovered ? 22 : 19) * circleScale,
					(options.minimumBodySize ?? 0) / 2,
				);
				const strokeWidth =
					(hovered
						? VEHICLE_HIGHLIGHT_STYLE.hoverStrokeWidth
						: VEHICLE_HIGHLIGHT_STYLE.selectedStrokeWidth) * circleScale;
				ctx.globalAlpha = hovered
					? VEHICLE_HIGHLIGHT_STYLE.hoverOpacity
					: VEHICLE_HIGHLIGHT_STYLE.selectedOpacity;
				ctx.beginPath();
				ctx.arc(x, y, radius, 0, Math.PI * 2);
				ctx.fillStyle = highlightCasing;
				ctx.fill();
				ctx.globalAlpha = 1;
				currentAlpha = 1;
				ctx.beginPath();
				ctx.arc(x, y, radius + strokeWidth / 2, 0, Math.PI * 2);
				ctx.lineWidth = strokeWidth;
				ctx.strokeStyle = highlightRing;
				ctx.stroke();
				canvasHasContent = true;
			}
		}

		visible.sort((a, b) => delayPriority(a) - delayPriority(b) || a.y - b.y || b.index - a.index);
		if (draw2dBodies) {
			for (let i = 0; i < visible.length; i++) {
				const { feature, x, y, bodySizeFactor } = visible[i]!;
				const bodySize = BOX * bodySizeFactor;
				if (
					!drawSprite(
						feature.properties.body || VEHICLE_ICON,
						x,
						y,
						bodySize,
						opacityFor(feature) * body2dAlpha,
					)
				)
					continue;
				const halfBox = collisionHalfBoxAt(y);
				if (halfBox > 0)
					hits.push({
						id: feature.properties.id,
						left: x - halfBox,
						top: y - halfBox,
						right: x + halfBox,
						bottom: y + halfBox,
					});
			}
			const headingOx = VEHICLE_MARKER_GEOMETRY.headingOffset[0] * baseSize;
			const headingOy = VEHICLE_MARKER_GEOMETRY.headingOffset[1] * baseSize;
			const headingBox = BOX * baseSize;
			let rotatedAny = false;
			for (let i = 0; i < visible.length; i++) {
				const { feature, x, y } = visible[i]!;
				if (feature.properties.hasHeading !== 1) continue;
				rotatedAny = true;
				const angle = headingAngleAt(feature, x, y);
				ctx.setTransform(scaleX, 0, 0, scaleY, x * scaleX, y * scaleY);
				ctx.rotate(angle);
				drawSprite(
					HEADING_ICON,
					headingOx,
					headingOy,
					headingBox,
					opacityFor(feature) * body2dAlpha,
				);
			}
			if (rotatedAny) {
				ctx.setTransform(scaleX, 0, 0, scaleY, 0, 0);
			}
		}
		if (zoom >= CROWDING_BADGE_MIN_ZOOM) {
			const stateScale = BOX * baseSize * VEHICLE_MARKER_GEOMETRY.stateBadge.scale;
			for (let i = 0; i < visible.length; i++) {
				const { feature, x, y } = visible[i]!;
				const mark = feature.properties.mark;
				if (!mark) continue;
				const offset =
					!stale && feature.properties.stale
						? VEHICLE_MARKER_GEOMETRY.stateBadge.pairedOffset
						: VEHICLE_MARKER_GEOMETRY.stateBadge.offset;
				drawSprite(
					mark,
					x + offset[0] * baseSize,
					y + offset[1] * baseSize,
					stateScale,
					opacityFor(feature),
				);
			}
		}
		if (!stale) {
			const silentScale = BOX * baseSize * VEHICLE_MARKER_GEOMETRY.silentBadge.scale;
			for (let i = 0; i < visible.length; i++) {
				const { feature, x, y } = visible[i]!;
				if (feature.properties.stale !== 1) continue;
				const offset = visibleBadge(feature.properties.mark, zoom)
					? VEHICLE_MARKER_GEOMETRY.silentBadge.pairedOffset
					: VEHICLE_MARKER_GEOMETRY.silentBadge.offset;
				drawSprite(SILENT_ICON, x + offset[0] * baseSize, y + offset[1] * baseSize, silentScale, 1);
			}
		}
		if (nearTarget) {
			const point = map.project([nearTarget.lon, nearTarget.lat]);
			const pinSize =
				(zoom < 13 ? lerp(zoom, 9, 13, 0.82, 1.03) : lerp(zoom, 13, 17, 1.03, 1.18)) *
				viewportPitchScaleAt(point.y);
			const pinWidth = (pinCanvas.width / 2) * pinSize;
			const pinHeight = (pinCanvas.height / 2) * pinSize;
			ctx.globalAlpha = 1;
			ctx.drawImage(pinCanvas, point.x - pinWidth / 2, point.y - pinHeight, pinWidth, pinHeight);
			canvasHasContent = true;
		}
		ctx.globalAlpha = 1;
		receipt = {
			generation,
			drawSequence: receipt.drawSequence + 1,
			projectedCount: list.length,
			paintedBodyCount: using3d ? mesh3d!.drawnCount : hits.length,
			transform,
			drawable: true,
			destroyed: false,
			bodyRenderer: using3d ? '3d' : '2d',
			threeDReady: Boolean(mesh3d?.ready),
		};
		onPaint?.(receipt);
	}

	function suspend(): void {
		hits = [];
		canvas.style.visibility = 'hidden';
		receipt = { ...receipt, paintedBodyCount: 0, drawable: false };
		onUnavailable?.();
	}

	const onRender = () => {
		if (mapLost || canvasLost || stopping) return;
		if (options.enable3d && !forcedColors.matches && map.getPitch() > MAP_3D_PITCH_START) {
			ensure3dLoaded();
			if (
				mesh3d &&
				!mesh3d.ready &&
				!mesh3d.unavailable &&
				typeof map.getLayer === 'function' &&
				!map.getLayer(LIVE_VEHICLES_3D_LAYER_ID)
			) {
				mesh3d.ensureAttached();
			}
		}
		if (readCameraChanged() || renderDirty) paint();
	};
	const onLost = () => {
		mapLost = true;
		mesh3d?.handleContextLost();
		suspend();
	};
	const onCanvasLost = () => {
		canvasLost = true;
		suspend();
	};
	const onCanvasRestored = () => {
		canvasLost = false;
		canvasHasContent = false;
		atlas = spriteAtlas(spriteBytes);
		pinCanvas = imageCanvas(pinBytes);
		if (mapLost || stopping) return;
		canvas.style.visibility = '';
		paint();
	};
	const overlay: VehicleOverlay = {
		get receipt() {
			return receipt;
		},
		draw(next) {
			const hadFeatures = features.features.length > 0;
			features = next;
			mesh3d?.setFeatures(next);
			if (
				!hadFeatures &&
				next.features.length > 0 &&
				mesh3d &&
				!forcedColors.matches &&
				map.getPitch() > MAP_3D_PITCH_START
			) {
				mesh3d.ensureAttached();
			}
			if (is3dBodiesActive()) {
				// Keep 3D bodies and 2D badges locked to the exact same MapLibre compositor frame.
				renderDirty = true;
				map.triggerRepaint?.();
				return;
			}
			paint();
			if (mesh3d && !forcedColors.matches && map.getPitch() > MAP_3D_PITCH_START) {
				renderDirty = true;
				map.triggerRepaint?.();
			}
		},
		redraw() {
			if (is3dBodiesActive()) {
				mesh3d?.ensureAttached();
				renderDirty = true;
				map.triggerRepaint?.();
				return;
			}
			paint();
			if (mesh3d && !forcedColors.matches && map.getPitch() > MAP_3D_PITCH_START) {
				mesh3d.ensureAttached();
				renderDirty = true;
				map.triggerRepaint?.();
			}
		},
		setScene(nextStale, target, hovered, selected) {
			const changed =
				stale !== nextStale ||
				!sameTarget(nearTarget, target) ||
				hoveredId !== hovered ||
				selectedId !== selected;
			stale = nextStale;
			nearTarget = target;
			hoveredId = hovered;
			selectedId = selected;
			mesh3d?.setScene(stale, hoveredId, selectedId);
			return changed;
		},
		setSprites(next, nextPin) {
			spriteBytes = next;
			pinBytes = nextPin;
			atlas = spriteAtlas(spriteBytes);
			pinCanvas = imageCanvas(pinBytes);
			highlightCasing = resolveColor(VEHICLE_HIGHLIGHT_STYLE.casingToken, 'rgb(20, 20, 20)');
			highlightRing = resolveColor(VEHICLE_HIGHLIGHT_STYLE.ringToken, 'rgb(255, 95, 87)');
			if (mesh3d) {
				mesh3d.setForcedColors(forcedColors.matches);
				mesh3d.setPalette(spritePaletteFor(next));
				mesh3d.ensureAttached();
			}
		},
		pick(point) {
			if (mapLost || canvasLost || stopping || destroyed) return null;
			const [x, y] = Array.isArray(point) ? point : [point.x, point.y];
			if (is3dBodiesActive()) {
				return mesh3d!.pick({ x, y });
			}
			for (let index = hits.length - 1; index >= 0; index--) {
				const hit = hits[index];
				if (hit && x >= hit.left && x <= hit.right && y >= hit.top && y <= hit.bottom)
					return hit.id;
			}
			return null;
		},
		warm3d() {
			ensure3dLoaded();
			if (mesh3d) {
				mesh3d.setForcedColors(forcedColors.matches);
				mesh3d.ensureAttached();
				if (!forcedColors.matches && map.getPitch() > MAP_3D_PITCH_START) {
					renderDirty = true;
					map.triggerRepaint?.();
				}
			}
		},
		hold() {
			mapLost = true;
			suspend();
		},
		resume() {
			if (stopping) return;
			mapLost = false;
			if (!canvasLost) canvas.style.visibility = '';
			mesh3d?.ensureAttached();
		},
		destroy() {
			if (destroyed) return;
			stopping = true;
			hits = [];
			const errors: unknown[] = [];
			if (mesh3d) {
				try {
					mesh3d.destroy();
					mesh3d = null;
				} catch (error) {
					errors.push(error);
				}
			}
			if (renderListenerPending) {
				try {
					map.off('render', onRender);
					renderListenerPending = false;
				} catch (error) {
					errors.push(error);
				}
			}
			if (lossListenerPending) {
				try {
					map.off('webglcontextlost', onLost);
					lossListenerPending = false;
				} catch (error) {
					errors.push(error);
				}
			}
			if (canvasLossListenerPending) {
				try {
					canvas.removeEventListener('contextlost', onCanvasLost);
					canvasLossListenerPending = false;
				} catch (error) {
					errors.push(error);
				}
			}
			if (canvasRestoreListenerPending) {
				try {
					canvas.removeEventListener('contextrestored', onCanvasRestored);
					canvasRestoreListenerPending = false;
				} catch (error) {
					errors.push(error);
				}
			}
			if (canvasPending) {
				try {
					canvas.remove();
					canvasPending = false;
				} catch (error) {
					errors.push(error);
				}
			}
			destroyed =
				!mesh3d &&
				!renderListenerPending &&
				!lossListenerPending &&
				!canvasLossListenerPending &&
				!canvasRestoreListenerPending &&
				!canvasPending;
			if (destroyed) receipt = { ...receipt, drawable: false, destroyed: true };
			if (destroyed) onUnavailable?.();
			if (errors.length === 1) throw errors[0];
			if (errors.length > 1) throw new AggregateError(errors, 'Vehicle overlay cleanup failed');
		},
	};
	try {
		canvasPending = true;
		map.getCanvasContainer().appendChild(canvas);
		canvasLossListenerPending = true;
		canvas.addEventListener('contextlost', onCanvasLost);
		canvasRestoreListenerPending = true;
		canvas.addEventListener('contextrestored', onCanvasRestored);
		renderListenerPending = true;
		map.on('render', onRender);
		lossListenerPending = true;
		map.on('webglcontextlost', onLost);
	} catch (error) {
		try {
			overlay.destroy();
		} catch (cleanupError) {
			throw Object.assign(
				new AggregateError([error, cleanupError], 'Map overlay installation cleanup failed'),
				{ overlay },
			);
		}
		throw error;
	}
	return overlay;
}
