/** Record mark sizes in CSS pixels, by good-to-bad step. No imports: e2e specs read them too. */
export const RECORD_DETAIL_MIN_ZOOM = 13;
export const RECORD_CORRIDOR_BLEND_ZOOM = RECORD_DETAIL_MIN_ZOOM - 0.5;

export const recordStopRadii = {
	/** Under zoom 11 the whole network is on screen: legible dots, worst largest, no ring. */
	overview: [2.25, 2.5, 2.75, 3.1, 3.5],
	network: [3.75, 4.5, 5.25, 6.25, 7.25],
	detail: [4.5, 5.5, 6.5, 7.75, 9],
	waitsNetwork: [2.25, 2.5, 2.75, 3.1, 3.5],
} as const;

function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * Math.max(0, Math.min(1, t));
}

function clampStep(step: number): 0 | 1 | 2 | 3 | 4 {
	return Math.max(0, Math.min(4, Math.round(step))) as 0 | 1 | 2 | 3 | 4;
}

/**
 * Exact CSS-pixel dot radius for a measured stop or extra-wait column at `zoom` and severity `step`.
 * Matches the MapLibre `circle-radius` interpolation stops in `recordMapLayers.ts`.
 */
export function recordStopRadiusPixels(zoom: number, step: number, waits: boolean): number {
	const index = clampStep(step);
	if (waits) {
		return lerp(recordStopRadii.waitsNetwork[index], recordStopRadii.detail[index], (zoom - 9) / 6);
	}
	if (zoom <= 10) return recordStopRadii.overview[index];
	if (zoom < 12) {
		return lerp(recordStopRadii.overview[index], recordStopRadii.network[index], (zoom - 10) / 2);
	}
	return lerp(recordStopRadii.network[index], recordStopRadii.detail[index], (zoom - 12) / 3);
}

/**
 * Subtle outer rim width in CSS pixels for measured stop/wait column caps.
 * Stays 0 at overview zoom (<= 10) and opens smoothly to 1 px (0.65 px on waits) by zoom 12.
 */
export function recordStopStrokePixels(zoom: number, waits: boolean): number {
	if (zoom <= 10) return 0;
	const target = waits ? 0.65 : 1;
	return lerp(0, target, (zoom - 10) / 2);
}

/**
 * Smooth pitch-driven extrusion factor for unified 2D/3D columns:
 * 0 when flat (pitch <= 0.5 deg) so dots sit dead-center with zero parallax lean,
 * easing smoothly to 1 by pitch >= 15 deg.
 */
export function recordColumnPitchFactor(pitch: number): number {
	if (!Number.isFinite(pitch) || pitch <= 0.5) return 0;
	if (pitch >= 15) return 1;
	const t = (pitch - 0.5) / 14.5;
	return t * t * (3 - 2 * t);
}

export const recordCorridorWidths = {
	network: [2.5, 3, 3.75, 4.5, 5.5],
	detail: [2, 3, 4, 5.5, 7],
} as const;

/** Minimum screen-space half-width in CSS pixels for 3D corridors so ribbons stay visible at far zooms. */
export function recordCorridorMinHalfWidthPixels(step: number): number {
	return recordCorridorWidths.network[clampStep(step)] / 2;
}

/**
 * Directional shading range for 3D corridor walls (shadowed vs sunlit face) against a 1.0 roof.
 * Floored at 0.80 so Step-0 shaded walls keep >= 3:1 contrast against dark earth and Step-4 red
 * keeps full saturation in light mode.
 */
export const recordCorridorSideShadeRange = {
	shadow: 0.8,
	sunlit: 0.92,
} as const;

/** Minimum shaded wall factor used for contrast and ramp-order checks. */
export const recordCorridorSideShade = 0.8;

/**
 * Nominal 3D roof height budget in CSS pixels. Stands clearly above the basemap even in
 * pitched overviews and opens up dramatically as the reader zooms to street level.
 */
export function recordCorridorHeightPixels(width: number, height: number, zoom: number): number {
	const street = Math.min(112, width * 0.18, height * 0.18);
	const overview = Math.min(48, street * 0.52);
	const t = Math.max(0, Math.min(1, (zoom - 10) / 4.5));
	return overview + (street - overview) * t * t * (3 - 2 * t);
}

/**
 * High-contrast monotonic height fraction anchored to real time lost in seconds.
 * Equal delays always get equal physical height across network and single-line views,
 * while keeping calm readings low so severe bottlenecks stand out unmistakably:
 * 0 s -> 0, 12 s -> ~0.03, 30 s -> ~0.11, 60 s -> ~0.27, 120 s -> ~0.52, 240 s -> ~0.76.
 */
export function recordCorridorHeightFraction(seconds: number): number {
	if (!Number.isFinite(seconds) || seconds <= 0) return 0;
	const powered = (seconds / 115) ** 1.55;
	return powered / (1 + powered);
}

export const recordUnmeasuredLine = {
	width: 2,
	dashes: [
		[1, 1.8],
		[3, 1.5],
		[5, 3],
	],
} as const;
