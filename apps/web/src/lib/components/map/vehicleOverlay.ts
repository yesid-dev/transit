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
	statusBodyIconId,
	type VehicleSpriteReceipt,
} from './vehicleSprites';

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
	options: { minimumBodySize?: number } = {},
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
	};
	Object.defineProperty(canvas, VEHICLE_OVERLAY_RECEIPT, { get: () => receipt });

	function transformKey(): string {
		const center = map.getCenter();
		const padding = map.getPadding();
		return [
			glCanvas.width,
			glCanvas.height,
			glCanvas.style.width,
			glCanvas.style.height,
			center.lng,
			center.lat,
			map.getZoom(),
			map.getBearing(),
			map.getPitch(),
			map.getRoll(),
			map.getVerticalFieldOfView(),
			padding.top,
			padding.right,
			padding.bottom,
			padding.left,
		].join('|');
	}

	function sizeCanvas(): { width: number; height: number } {
		const width = Number.parseFloat(glCanvas.style.width) || glCanvas.getBoundingClientRect().width;
		const height =
			Number.parseFloat(glCanvas.style.height) || glCanvas.getBoundingClientRect().height;
		if (!(width > 0 && height > 0)) return { width: 0, height: 0 };
		if (canvas.width !== glCanvas.width || canvas.height !== glCanvas.height) {
			canvas.width = glCanvas.width;
			canvas.height = glCanvas.height;
		}
		const cssWidth = `${width}px`;
		const cssHeight = `${height}px`;
		if (canvas.style.width !== cssWidth) canvas.style.width = cssWidth;
		if (canvas.style.height !== cssHeight) canvas.style.height = cssHeight;
		ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
		ctx.imageSmoothingEnabled = true;
		return { width, height };
	}

	function drawSprite(id: string, x: number, y: number, size: number, opacity: number): boolean {
		const image = atlas.get(id);
		if (!image) return false;
		ctx.globalAlpha = opacity;
		ctx.drawImage(image, x - size / 2, y - size / 2, size, size);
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
		const { width, height } = sizeCanvas();
		if (!width || !height) return;
		transform = transformKey();
		ctx.clearRect(0, 0, width, height);
		hits = [];
		const zoom = map.getZoom();
		const pitchDeg = map.getPitch();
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
		const list = features.features;
		const visible: ProjectedVehicle[] = [];
		const minX = -BOX * 4;
		const minY = -BOX * 4;
		const maxX = width + BOX * 4;
		const maxY = height + BOX * 4;
		// The loop index stays inside `list`.
		for (let index = 0; index < list.length; index++) {
			const feature = list[index]!;
			if (feature.properties.matched !== 1) continue;
			const [lon, lat] = feature.geometry.coordinates;
			const point = map.project([lon, lat]);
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
		const symbols = [...visible].sort(
			(a, b) => delayPriority(a) - delayPriority(b) || a.y - b.y || b.index - a.index,
		);

		for (const { feature, x, y } of visible) {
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
			ctx.beginPath();
			ctx.arc(x, y, radius + strokeWidth / 2, 0, Math.PI * 2);
			ctx.lineWidth = strokeWidth;
			ctx.strokeStyle = highlightRing;
			ctx.stroke();
		}
		for (const { feature, x, y, bodySizeFactor } of symbols) {
			const bodySize = BOX * bodySizeFactor;
			if (!drawSprite(feature.properties.body || VEHICLE_ICON, x, y, bodySize, opacityFor(feature)))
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
		for (const { feature, x, y, baseSize } of symbols) {
			if (feature.properties.hasHeading !== 1) continue;
			const angle = headingAngleAt(feature, x, y);
			ctx.save();
			ctx.translate(x, y);
			ctx.rotate(angle);
			drawSprite(
				HEADING_ICON,
				VEHICLE_MARKER_GEOMETRY.headingOffset[0] * baseSize,
				VEHICLE_MARKER_GEOMETRY.headingOffset[1] * baseSize,
				BOX * baseSize,
				opacityFor(feature),
			);
			ctx.restore();
		}
		for (const { feature, x, y, baseSize } of symbols) {
			const mark = visibleBadge(feature.properties.mark, zoom);
			if (!mark) continue;
			const offset =
				!stale && feature.properties.stale
					? VEHICLE_MARKER_GEOMETRY.stateBadge.pairedOffset
					: VEHICLE_MARKER_GEOMETRY.stateBadge.offset;
			drawSprite(
				mark,
				x + offset[0] * baseSize,
				y + offset[1] * baseSize,
				BOX * baseSize * VEHICLE_MARKER_GEOMETRY.stateBadge.scale,
				opacityFor(feature),
			);
		}
		if (!stale) {
			for (const { feature, x, y, baseSize } of symbols) {
				if (feature.properties.stale !== 1) continue;
				const offset = visibleBadge(feature.properties.mark, zoom)
					? VEHICLE_MARKER_GEOMETRY.silentBadge.pairedOffset
					: VEHICLE_MARKER_GEOMETRY.silentBadge.offset;
				drawSprite(
					SILENT_ICON,
					x + offset[0] * baseSize,
					y + offset[1] * baseSize,
					BOX * baseSize * VEHICLE_MARKER_GEOMETRY.silentBadge.scale,
					1,
				);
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
		}
		ctx.globalAlpha = 1;
		receipt = {
			generation,
			drawSequence: receipt.drawSequence + 1,
			projectedCount: list.length,
			paintedBodyCount: hits.length,
			transform,
			drawable: true,
			destroyed: false,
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
		if (!mapLost && !canvasLost && !stopping && transformKey() !== transform) paint();
	};
	const onLost = () => {
		mapLost = true;
		suspend();
	};
	const onCanvasLost = () => {
		canvasLost = true;
		suspend();
	};
	const onCanvasRestored = () => {
		canvasLost = false;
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
			features = next;
			paint();
		},
		redraw: paint,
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
			return changed;
		},
		setSprites(next, nextPin) {
			spriteBytes = next;
			pinBytes = nextPin;
			atlas = spriteAtlas(spriteBytes);
			pinCanvas = imageCanvas(pinBytes);
			highlightCasing = resolveColor(VEHICLE_HIGHLIGHT_STYLE.casingToken, 'rgb(20, 20, 20)');
			highlightRing = resolveColor(VEHICLE_HIGHLIGHT_STYLE.ringToken, 'rgb(255, 95, 87)');
		},
		pick(point) {
			if (mapLost || canvasLost || stopping || destroyed) return null;
			const [x, y] = Array.isArray(point) ? point : [point.x, point.y];
			for (let index = hits.length - 1; index >= 0; index--) {
				const hit = hits[index];
				if (hit && x >= hit.left && x <= hit.right && y >= hit.top && y <= hit.bottom)
					return hit.id;
			}
			return null;
		},
		hold() {
			mapLost = true;
			suspend();
		},
		resume() {
			if (stopping) return;
			mapLost = false;
			if (!canvasLost) canvas.style.visibility = '';
		},
		destroy() {
			if (destroyed) return;
			stopping = true;
			hits = [];
			const errors: unknown[] = [];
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
