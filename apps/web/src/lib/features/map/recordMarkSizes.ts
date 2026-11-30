/** Record mark sizes in CSS pixels, by good-to-bad step. No imports: e2e specs read them too. */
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

/** Keep shaded corridor sides readable against the dark basemap. */
export const recordCorridorSideShade = 0.8;

/**
 * Nominal 3D roof height budget in CSS pixels. Uses shorter roofs in a pitched overview
 * and opens up smoothly as the reader zooms to street level.
 */
export function recordCorridorHeightPixels(width: number, height: number, zoom: number): number {
	const street = Math.min(56, width * 0.1, height * 0.1);
	const overview = Math.min(22, street * 0.5);
	const t = Math.max(0, Math.min(1, (zoom - 10) / 4.5));
	return overview + (street - overview) * t * t * (3 - 2 * t);
}

/**
 * Real-magnitude height fraction anchored to actual time lost in seconds.
 * Equal delays always get equal physical height across network and single-line views:
 * 0 s -> 0, 30 s -> ~0.26, 60 s -> ~0.48, 120 s -> ~0.74, compressing smoothly toward 1.
 */
export function recordCorridorHeightFraction(seconds: number): number {
	if (!Number.isFinite(seconds) || seconds <= 0) return 0;
	const scaled = seconds / 110;
	return scaled / Math.hypot(1, scaled);
}

export const recordUnmeasuredLine = {
	width: 2,
	dashes: [
		[1, 1.8],
		[3, 1.5],
		[5, 3],
	],
} as const;
