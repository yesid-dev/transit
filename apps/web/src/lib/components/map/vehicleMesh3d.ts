import type { CustomLayerInterface, Map as MapLibreMap } from 'maplibre-gl';
import {
	acquireProgramNonBlocking,
	applyLocalOriginMatrix,
	lonLatToMercator,
	solveHorizontalRay,
	type RGB,
	type ScreenPoint,
} from '#lib/features/map/recordWebgl.ts';
import {
	clearLiveVehicle3dReceiptReader,
	LIVE_VEHICLES_3D_LAYER_ID,
	MAP_3D_FADE_END,
	MAP_3D_PITCH_START,
	map3dBlendFactor,
	readLiveVehicle3dReceipt,
	setLiveVehicle3dReceiptReader,
	type LiveVehicle3dReceipt,
} from '#lib/features/map/recordLayerIds.ts';
import { recordColumnPitchFactor } from '#lib/features/map/recordMarkSizes.ts';
import type { VehicleFC } from './vehicleLayer';
import {
	statusBodyIconId,
	VEHICLE_ICON,
	VEHICLE_MARKER_GEOMETRY,
	type VehicleSpritePalette,
} from './vehicleSprites';

export { LIVE_VEHICLES_3D_LAYER_ID };
export const VEHICLE_3D_PITCH_START = MAP_3D_PITCH_START;
export const VEHICLE_3D_FADE_END = MAP_3D_FADE_END;

const BOX = VEHICLE_MARKER_GEOMETRY.box;
const LATE_BODY = statusBodyIconId('late');
const EARLY_BODY = statusBodyIconId('early');
const DEG_TO_RAD = Math.PI / 180;

// Generic 3D vehicle proportions relative to 2D body width (no delay-height encoding).
// All in-service and out-of-service vehicles share this single uniform silhouette.
const BODY_WIDTH_FRACTION = 0.54; // ~14 px at baseSize 1 (matches 2D bus body 13 px + 1 px rim)
const BODY_LENGTH_RATIO = 2.15; // elongated generic coach when bearing is known; 1.0 puck when unknown
const BODY_HEIGHT_RATIO = 0.88; // clean 3D volume readable from overview z11 to street z16
const HALF_PERSP_MIN = 0.65;
const HALF_PERSP_MAX = 2.2;
const DEPTH_RATIO_MIN = 0.25;
const DEPTH_RATIO_MAX = 2.5;
const STALE_MIX_TOWARD_BG = 0.55; // equivalent to 0.45 opacity over the basemap without alpha-sort artifacts
const RANK_DEPTH_BIAS = 0.0018;
// Clip-space lift per ground layer inside one vehicle (plinth 0, chevron backing 1, chevron ink 2),
// cleanly above 16-bit and 24-bit mobile depth-buffer precision so coplanar ground parts never z-fight.
const GROUND_LAYER_DEPTH_BIAS = 0.00012;
const ORIGIN_REANCHOR_DISTANCE = 0.01; // ~400 km in normalized Web Mercator: stable across a city, re-anchors on city switch
const ICON_PADDING = 2;

// Ground halo margin beyond the hull, in body widths, for idle / selected / hovered vehicles.
const HALO_MARGIN = 0.12;
const SELECTED_HALO_MARGIN = 0.32;
const HOVERED_HALO_MARGIN = 0.42;
const HIGHLIGHT_RING_START = 0.42; // band fraction where the casing gives way to the ring colour

// Unit mesh sections (x, y in [-0.5, 0.5] across width and length, z in [0, 1] up the height).
const HULL_HALF = 0.5;
const HULL_CHAMFER = 0.11;
const ROOF_HALF = 0.44;
const ROOF_CHAMFER = 0.095;
const ROOF_Z = 0.94;
const ROOF_RIM = 0.06; // roof perimeter rim width in body widths
const SKIRT_TOP_Z = 0.07;
const BELT_Z = 0.46;
const GLAZING_TOP_Z = 0.76;
const FASCIA_TOP_Z = 0.86;
const FRONT_RAKE = 0.085; // windshield set-back at the roof line, in unit lengths
const REAR_RAKE = 0.03;

// Contrast floor between a body and its glazing ink or outline halo (WCAG non-text contrast).
const MIN_INK_CONTRAST = 3;
const DARK_INK: RGB = [17 / 255, 21 / 255, 28 / 255];
const LIGHT_INK: RGB = [246 / 255, 247 / 255, 250 / 255];

const UNIT_STRIDE = 7; // ux, uy, uz, nx, ny, nz, part
const INSTANCE_STRIDE = 15; // cx, cy, bodyRgb(3), detailRgb(3), haloRgb(3), bearingRad, hasHeading, highlight, rank

// Mesh material parts encoded in `unitPart`:
// 0 = ground halo plinth that widens into the hover/selection ring
// 1 = roof deck (anti-aliased perimeter rim) and equipment pod lid
// 2 = hull, undercarriage recess, belt ledge, roof fascia, bevel and pod sides
// 3 = recessed wrap-around glazing with the raked windshield and rear glass
// 4 = ground-plane forward directional chevron (collapsed when hasHeading == 0)
const PART_GROUND_HALO = 0;
const PART_ROOF = 1;
const PART_WALL = 2;
const PART_GLASS = 3;
const PART_CHEVRON = 4;

export { readLiveVehicle3dReceipt, type LiveVehicle3dReceipt };

/** Smooth 0 -> 1 cross-fade factor across 0.5..6 deg so 2D sprites hand off cleanly into 3D. */
export const liveVehicle3dBlend = map3dBlendFactor;

/**
 * Convert compass bearing (degrees clockwise from north) into Web Mercator horizontal unit vectors
 * where +X points east and +Y points south:
 * - 0 deg (North) -> forward (0, -1), right (1, 0)
 * - 90 deg (East) -> forward (1, 0), right (0, 1)
 * - 180 deg (South) -> forward (0, 1), right (-1, 0)
 * - 270 deg (West) -> forward (-1, 0), right (0, -1)
 */
export function headingBasis(
	bearingDeg: number,
): readonly [forwardX: number, forwardY: number, rightX: number, rightY: number] {
	const rad = bearingDeg * DEG_TO_RAD;
	const s = Math.sin(rad);
	const c = Math.cos(rad);
	return [s, -c, c, s];
}

function lerp(value: number, from: number, to: number, first: number, last: number): number {
	const t = Math.max(0, Math.min(1, (value - from) / (to - from)));
	return first + (last - first) * t;
}

/** Pixel width of a generic 3D vehicle body at `zoom`, matching the 2D overlay body scale. */
export function liveVehicle3dBaseSize(zoom: number, minimumBodySize = 0): number {
	const { z11, z15 } = VEHICLE_MARKER_GEOMETRY.bodyIconSize;
	const detailScale = lerp(zoom, 11, 15, z11, z15);
	const scaled = lerp(zoom, 11, 12, 0.6, detailScale);
	return Math.max(minimumBodySize / BOX, scaled);
}

/** Half-strength perspective world multiplier matching 2D's `0.5 + 0.5 * depthRatio`. */
export function halfStrengthPerspectiveScale(anchorW: number, centerW: number): number {
	if (!(anchorW > 1e-6) || !(centerW > 1e-6)) return 1;
	const depthRatio = Math.max(DEPTH_RATIO_MIN, Math.min(DEPTH_RATIO_MAX, centerW / anchorW));
	return Math.max(HALF_PERSP_MIN, Math.min(HALF_PERSP_MAX, 0.5 / depthRatio + 0.5));
}

/** GLSL float literal: integers keep a decimal point so they never parse as `int`. */
function glsl(value: number): string {
	return Number.isInteger(value) ? value.toFixed(1) : String(value);
}

export const LIVE_VEHICLE_3D_VERTEX_SOURCE = `#version 300 es
	layout(location = 0) in vec3 unitPos;
	layout(location = 1) in vec3 unitNormal;
	layout(location = 2) in float unitPart;
	layout(location = 3) in vec2 center;
	layout(location = 4) in vec3 bodyColor;
	layout(location = 5) in vec3 detailColor;
	layout(location = 6) in vec3 haloColor;
	layout(location = 7) in vec4 motionMeta;
	uniform mat4 matrix;
	uniform float baseWidthWorld;
	uniform float pitchFactor;
	uniform float centerW;
	out vec3 vNormal;
	out vec3 vBodyColor;
	out vec3 vDetailColor;
	out vec3 vHaloColor;
	out vec2 vLocalXY;
	out float vLocalZ;
	out float vBand;
	flat out float vPart;
	flat out float vHighlight;
	flat out float vHasHeading;
	flat out float vLengthRatio;
	void main() {
		float bearing = motionMeta.x;
		float hasHeading = motionMeta.y;
		float highlight = motionMeta.z;
		float rank = motionMeta.w;

		vec4 anchorClip = matrix * vec4(center, 0.0, 1.0);
		float depthRatio = clamp(centerW / max(anchorClip.w, 1e-6), ${glsl(DEPTH_RATIO_MIN)}, ${glsl(DEPTH_RATIO_MAX)});
		float perspScale = clamp(0.5 / depthRatio + 0.5, ${glsl(HALF_PERSP_MIN)}, ${glsl(HALF_PERSP_MAX)});

		// One shared height for every vehicle; meaning lives only in the honest body colour.
		float emphasis = highlight > 1.5 ? 1.12 : (highlight > 0.5 ? 1.06 : 1.0);
		float widthW = baseWidthWorld * perspScale * emphasis;
		float lengthRatio = mix(1.0, ${glsl(BODY_LENGTH_RATIO)}, hasHeading);
		float lengthW = widthW * lengthRatio;
		float heightRatio = ${glsl(BODY_HEIGHT_RATIO)} * pitchFactor;
		float heightW = widthW * heightRatio;

		vec3 local = unitPos;
		vec3 normal = vec3(0.0, 0.0, 1.0);
		float band = 0.0;
		float groundLayer = 0.0;
		if (unitPart > 3.5) {
			// Chevron ahead of the nose, in body widths; collapses to a point without a heading.
			groundLayer = unitPos.z > 0.004 ? 2.0 : 1.0;
			local = vec3(unitPos.x * widthW, lengthW * 0.5 + unitPos.y * widthW, groundLayer * widthW * 0.003) * hasHeading;
		} else if (unitPart < 0.5) {
			// Ground plinth on z = 0. unitPos.xy is the hull corner sign, unitNormal.xy the chamfer
			// offset and unitNormal.z the band (0 on the hull outline, 1 on the outer edge). Mitred
			// offsets keep the halo and the ring one width along every side and chamfer.
			float margin = widthW * (highlight > 1.5
				? ${glsl(HOVERED_HALO_MARGIN)}
				: (highlight > 0.5 ? ${glsl(SELECTED_HALO_MARGIN)} : ${glsl(HALO_MARGIN)}));
			float diag = sqrt(lengthRatio * lengthRatio + 1.0);
			vec2 miter = abs(unitNormal.x) > abs(unitNormal.y)
				? vec2(unitPos.x * (diag - 1.0) / lengthRatio, unitPos.y)
				: vec2(unitPos.x, unitPos.y * (diag - lengthRatio));
			local.xy = (unitPos.xy * ${glsl(HULL_HALF)} + unitNormal.xy) * vec2(widthW, lengthW)
				+ miter * margin * unitNormal.z;
			local.z = 0.0;
			band = unitNormal.z;
		} else {
			// Raked panoramic windshield and a gentler rear glass only when the bearing is known.
			float rake = clamp((local.z - ${glsl(BELT_Z)}) / ${glsl(ROOF_Z - BELT_Z)}, 0.0, 1.0) * hasHeading;
			local.y -= ${glsl(FRONT_RAKE)} * rake * smoothstep(0.3, 0.5, local.y);
			local.y += ${glsl(REAR_RAKE)} * rake * smoothstep(0.3, 0.5, -local.y);
			local.x *= widthW;
			local.y *= lengthW;
			local.z = widthW * 0.012 + local.z * heightW;
			// Inverse transpose of the non-uniform unit scale keeps chamfer facets lit correctly.
			normal = vec3(unitNormal.x, unitNormal.y / lengthRatio, unitNormal.z / max(heightRatio, 1e-3));
		}

		// Compass bearing in Web Mercator (+X east, +Y south):
		// forward = (sin(b), -cos(b)), right = (cos(b), sin(b)). No heading keeps map north.
		float s = sin(bearing) * hasHeading;
		float c = mix(1.0, cos(bearing), hasHeading);
		vec2 right = vec2(c, s);
		vec2 forward = vec2(s, -c);
		vec2 worldXY = center + right * local.x + forward * local.y;
		float worldZ = local.z + rank * widthW * 0.015;

		vec4 clip = matrix * vec4(worldXY, worldZ, 1.0);
		float bias = (rank * ${glsl(RANK_DEPTH_BIAS)} + (highlight > 0.5 ? 0.00045 : 0.0)
			+ groundLayer * ${glsl(GROUND_LAYER_DEPTH_BIAS)}) * clip.w;
		clip.z = max(-clip.w * 0.9999, clip.z - bias);
		gl_Position = clip;

		vNormal = normalize(vec3(right * normal.x + forward * normal.y, normal.z));
		vBodyColor = bodyColor;
		vDetailColor = detailColor;
		vHaloColor = haloColor;
		vLocalXY = unitPos.xy;
		vLocalZ = unitPos.z;
		vBand = band;
		vPart = unitPart;
		vHighlight = highlight;
		vHasHeading = hasHeading;
		vLengthRatio = lengthRatio;
	}`;

export const LIVE_VEHICLE_3D_FRAGMENT_SOURCE = `#version 300 es
	precision highp float;
	in vec3 vNormal;
	in vec3 vBodyColor;
	in vec3 vDetailColor;
	in vec3 vHaloColor;
	in vec2 vLocalXY;
	in float vLocalZ;
	in float vBand;
	flat in float vPart;
	flat in float vHighlight;
	flat in float vHasHeading;
	flat in float vLengthRatio;
	uniform vec3 foregroundColor;
	uniform vec3 backgroundColor;
	uniform vec3 highlightCasingColor;
	uniform vec3 highlightRingColor;
	uniform float staleMix;
	out vec4 fragment;

	// Anti-aliased 1 inside [lo, hi] and 0 outside, using precomputed screen derivatives.
	float spanAa(float value, float lo, float hi, float aa) {
		return smoothstep(lo - aa, lo + aa, value) * (1.0 - smoothstep(hi - aa, hi + aa, value));
	}

	void main() {
		// Compute derivatives in uniform control flow before per-part / per-fragment branches (GLSL ES 3.00).
		float ax = abs(vLocalXY.x);
		float aaX = max(fwidth(ax), 1e-4);
		float aaY = max(fwidth(vLocalXY.y), 1e-4);
		float aaZ = max(fwidth(vLocalZ), 1e-4);
		float aaBand = max(fwidth(vBand), 0.02);

		if (vPart > 3.5) {
			if (vHasHeading < 0.5) discard;
			// Foreground ink on a background backing, the 2D heading pair, dimmed with a stale feed.
			vec3 ink = vLocalZ > 0.004 ? foregroundColor : backgroundColor;
			fragment = vec4(mix(ink, backgroundColor, vHighlight > 0.5 ? 0.0 : staleMix), 1.0);
			return;
		}
		if (vPart < 0.5) {
			// Ground halo plinth, or the casing and ring of a hovered or selected vehicle.
			if (vHighlight > 0.5) {
				float ring = smoothstep(${glsl(HIGHLIGHT_RING_START)} - aaBand, ${glsl(HIGHLIGHT_RING_START)} + aaBand, vBand);
				fragment = vec4(mix(highlightCasingColor, highlightRingColor, ring), 1.0);
			} else {
				fragment = vec4(vHaloColor, 1.0);
			}
			return;
		}

		// Dark bodies get a small additive sheen on lit faces so their facets never merge into mud.
		float bodyLuma = dot(vBodyColor, vec3(0.2126, 0.7152, 0.0722));
		vec3 sheen = vec3(0.1 * (1.0 - bodyLuma));

		if (vPart < 1.5) {
			if (vLocalZ > ${glsl((ROOF_Z + 1) / 2)}) {
				// Equipment pod lid: a quiet tint of the glazing ink.
				fragment = vec4(mix(vBodyColor, vDetailColor, 0.24) + sheen * 0.6, 1.0);
				return;
			}
			// Roof deck with a constant-width rim in the halo colour, chamfers included, so touching
			// or overlapping vehicles keep a crisp outline from above. Distances are in body widths.
			vec2 p = abs(vLocalXY) * vec2(1.0, vLengthRatio);
			float halfLength = ${glsl(ROOF_HALF)} * vLengthRatio;
			vec2 chamferPoint = vec2(${glsl(ROOF_HALF - ROOF_CHAMFER)}, halfLength);
			vec2 chamferNormal = normalize(vec2(vLengthRatio, 1.0));
			float inside = min(
				min(${glsl(ROOF_HALF)} - p.x, halfLength - p.y),
				-dot(p - chamferPoint, chamferNormal)
			);
			float aa = max(fwidth(inside), 1e-4);
			float rim = 1.0 - smoothstep(${glsl(ROOF_RIM)} - aa, ${glsl(ROOF_RIM)} + aa, inside);
			fragment = vec4(mix(vBodyColor + sheen, vHaloColor, rim * 0.85), 1.0);
			return;
		}

		// Directional sunlight matching corridorMeshLayer and pointColumnLayer: (-0.55, -0.83).
		vec3 n = normalize(vNormal);
		vec2 horiz = length(n.xy) > 1e-4 ? normalize(n.xy) : vec2(0.0, -1.0);
		float sun = 0.5 + 0.5 * dot(horiz, normalize(vec2(-0.55, -0.83)));
		float light = mix(sun, 0.95, clamp(n.z, 0.0, 1.0));

		if (vPart > 2.5) {
			// Recessed glazing in the contrast-checked ink: the windshield reads darkest (or
			// brightest), the rear glass lighter, the side windows one continuous band.
			float front = vHasHeading * smoothstep(0.44 - aaY, 0.44 + aaY, vLocalXY.y);
			float rear = vHasHeading * smoothstep(0.44 - aaY, 0.44 + aaY, -vLocalXY.y);
			float tint = 0.82 + 0.1 * front - 0.08 * rear;
			vec3 glass = mix(vBodyColor, vDetailColor, tint) * mix(0.86, 1.02, light);
			// Sky reflection toward the roof line gives the glazing depth.
			glass += vec3(0.06 * smoothstep(0.55, ${glsl(GLAZING_TOP_Z)}, vLocalZ) * light);
			fragment = vec4(glass, 1.0);
			return;
		}

		vec3 lit = vBodyColor * mix(0.78, 1.0, light) + sheen * light;
		// Soft occlusion toward the street, then a dark undercarriage recess that seats the coach.
		lit *= mix(0.88, 1.0, smoothstep(${glsl(SKIRT_TOP_Z)}, 0.4, vLocalZ));
		float aboveSkirt = smoothstep(${glsl(SKIRT_TOP_Z)} - aaZ, ${glsl(SKIRT_TOP_Z)} + aaZ, vLocalZ);
		lit = mix(vBodyColor * 0.45, lit, aboveSkirt);
		if (vHasHeading > 0.5 && vLocalXY.y > 0.47) {
			// Nose face only: twin headlight strips and a destination strip under the roof line.
			float lamps = spanAa(ax, 0.2, 0.37, aaX) * spanAa(vLocalZ, 0.18, 0.32, aaZ);
			float destination = (1.0 - smoothstep(0.29 - aaX, 0.31 + aaX, ax))
				* spanAa(vLocalZ, ${glsl(GLAZING_TOP_Z + 0.015)}, ${glsl(FASCIA_TOP_Z - 0.015)}, aaZ);
			lit = mix(lit, vDetailColor, max(lamps * 0.9, destination * 0.75));
		}
		fragment = vec4(lit, 1.0);
	}`;

export interface GenericVehicleGeometry {
	readonly vertices: Float32Array;
	readonly indices: Uint16Array;
}

/** 8-point chamfered square ring in unit coordinates, clockwise from the front right (+X right, +Y forward). */
function chamferRing(half: number, chamfer: number): [number, number][] {
	return [
		[half - chamfer, half],
		[half, half - chamfer],
		[half, -half + chamfer],
		[half - chamfer, -half],
		[-half + chamfer, -half],
		[-half, -half + chamfer],
		[-half, half - chamfer],
		[-half + chamfer, half],
	];
}

// The hull outline as corner sign plus chamfer offset direction, in chamferRing order, so the
// shader can rebuild it at any length and grow a mitred halo band around it.
const HULL_CORNERS: readonly (readonly [sx: number, sy: number, ox: number, oy: number])[] = [
	[1, 1, -1, 0],
	[1, 1, 0, -1],
	[1, -1, 0, 1],
	[1, -1, -1, 0],
	[-1, -1, 1, 0],
	[-1, -1, 0, 1],
	[-1, 1, 0, -1],
	[-1, 1, 1, 0],
];

/**
 * Build the one static generic transit vehicle unit mesh. It is mirror-symmetric front to back
 * and side to side; the shader adds every directional cue (length, rake, nose lamps, chevron)
 * only when a heading is known, so a vehicle without one is a symmetric puck.
 * - Ground halo plinth hugging the hull, with a mitred band for the hover/selection ring (`part = 0`)
 * - Undercarriage recess, chamfered lower hull, belt ledge, roof fascia and bevel (`part = 2`)
 * - Recessed wrap-around glazing (`part = 3`)
 * - Roof deck and equipment pod lid (`part = 1`), pod sides (`part = 2`)
 * - Ground-plane chevron ahead of the nose: backing and ink (`part = 4`)
 */
export function buildGenericVehicleGeometry(): GenericVehicleGeometry {
	const verts: number[] = [];
	const idx: number[] = [];

	const pushVertex = (
		x: number,
		y: number,
		z: number,
		nx: number,
		ny: number,
		nz: number,
		part: number,
	): number => {
		const index = verts.length / UNIT_STRIDE;
		verts.push(x, y, z, nx, ny, nz, part);
		return index;
	};

	const addRingBand = (
		bottomRing: readonly [number, number][],
		z0: number,
		topRing: readonly [number, number][],
		z1: number,
		part: number,
	): void => {
		const n = bottomRing.length;
		for (let i = 0; i < n; i++) {
			const next = (i + 1) % n;
			const [bx0, by0] = bottomRing[i]!;
			const [bx1, by1] = bottomRing[next]!;
			const [tx0, ty0] = topRing[i]!;
			const [tx1, ty1] = topRing[next]!;
			const ex = bx1 - bx0;
			const ey = by1 - by0;
			const len = Math.hypot(ex, ey) || 1;
			// Outward horizontal normal for the clockwise ring in (+X, +Y).
			const nx = -ey / len;
			const ny = ex / len;
			const dz = z1 - z0;
			const mx0 = (bx0 + bx1) * 0.5;
			const my0 = (by0 + by1) * 0.5;
			const mx1 = (tx0 + tx1) * 0.5;
			const my1 = (ty0 + ty1) * 0.5;
			const inwardSlope = (mx0 - mx1) * nx + (my0 - my1) * ny;
			const nLen = Math.hypot(dz, inwardSlope) || 1;
			const fnx = (nx * dz) / nLen;
			const fny = (ny * dz) / nLen;
			const fnz = inwardSlope / nLen;

			const v0 = pushVertex(bx0, by0, z0, fnx, fny, fnz, part);
			const v1 = pushVertex(bx1, by1, z0, fnx, fny, fnz, part);
			const v2 = pushVertex(tx0, ty0, z1, fnx, fny, fnz, part);
			const v3 = pushVertex(tx1, ty1, z1, fnx, fny, fnz, part);
			idx.push(v0, v1, v2, v2, v1, v3);
		}
	};

	const addFlatPolygon = (ring: readonly [number, number][], z: number, part: number): void => {
		const center = pushVertex(0, 0, z, 0, 0, 1, part);
		const start = verts.length / UNIT_STRIDE;
		for (const [x, y] of ring) pushVertex(x, y, z, 0, 0, 1, part);
		for (let i = 0; i < ring.length; i++) {
			idx.push(center, start + i, start + ((i + 1) % ring.length));
		}
	};

	// 1. Ground plinth: fan under the hull plus the halo band (band 0 on the hull, 1 outside).
	const plinthCenter = pushVertex(0, 0, 0, 0, 0, 0, PART_GROUND_HALO);
	const plinthVertex = (band: number) =>
		HULL_CORNERS.map(([sx, sy, ox, oy]) =>
			pushVertex(sx, sy, 0, ox * HULL_CHAMFER, oy * HULL_CHAMFER, band, PART_GROUND_HALO),
		);
	const outline = plinthVertex(0);
	const outer = plinthVertex(1);
	for (let i = 0; i < outline.length; i++) {
		const next = (i + 1) % outline.length;
		idx.push(plinthCenter, outline[i]!, outline[next]!);
		idx.push(outline[i]!, outer[i]!, outline[next]!, outline[next]!, outer[i]!, outer[next]!);
	}

	// 2. Body shell, bottom to top.
	const skirt = chamferRing(0.44, 0.1);
	const flareBase = chamferRing(0.46, 0.105);
	const hull = chamferRing(HULL_HALF, HULL_CHAMFER);
	const glazingBase = chamferRing(0.485, 0.106);
	const glazingTop = chamferRing(0.47, 0.103);
	const fascia = chamferRing(0.495, 0.108);
	const roof = chamferRing(ROOF_HALF, ROOF_CHAMFER);
	const podBase = chamferRing(0.24, 0.06);
	const podTop = chamferRing(0.21, 0.05);
	addRingBand(skirt, 0, skirt, SKIRT_TOP_Z, PART_WALL); // undercarriage recess
	addRingBand(flareBase, SKIRT_TOP_Z, hull, 0.16, PART_WALL); // chamfered lower hull
	addRingBand(hull, 0.16, hull, BELT_Z, PART_WALL); // hull side
	addRingBand(hull, BELT_Z, glazingBase, BELT_Z, PART_WALL); // belt ledge, no gap into the shell
	addRingBand(glazingBase, BELT_Z, glazingTop, GLAZING_TOP_Z, PART_GLASS); // recessed glazing
	addRingBand(fascia, GLAZING_TOP_Z, fascia, FASCIA_TOP_Z, PART_WALL); // roof fascia over the glass
	addRingBand(fascia, FASCIA_TOP_Z, roof, ROOF_Z, PART_WALL); // roof bevel
	addFlatPolygon(roof, ROOF_Z, PART_ROOF);
	addRingBand(podBase, ROOF_Z, podTop, 1, PART_WALL); // equipment pod sides
	addFlatPolygon(podTop, 1, PART_ROOF);

	// 3. Chevron ahead of the nose (x, y in body widths): background backing at layer 1,
	// foreground ink at layer 2 (z only tags the layer; the shader keeps both on the ground).
	const chevron = (tipY: number, wingX: number, wingY: number, notchY: number, z: number) => {
		const tip = pushVertex(0, tipY, z, 0, 0, 1, PART_CHEVRON);
		const rightWing = pushVertex(wingX, wingY, z, 0, 0, 1, PART_CHEVRON);
		const notch = pushVertex(0, notchY, z, 0, 0, 1, PART_CHEVRON);
		const leftWing = pushVertex(-wingX, wingY, z, 0, 0, 1, PART_CHEVRON);
		idx.push(tip, rightWing, notch, tip, notch, leftWing);
	};
	chevron(0.78, 0.46, 0.1, 0.28, 0.002);
	chevron(0.68, 0.33, 0.2, 0.34, 0.006);

	return {
		vertices: new Float32Array(verts),
		indices: new Uint16Array(idx),
	};
}

let cachedGeometry: GenericVehicleGeometry | undefined;

function sharedGenericVehicleGeometry(): GenericVehicleGeometry {
	return (cachedGeometry ??= buildGenericVehicleGeometry());
}

// --- CSS colour -> sRGB [0..1] sampling via reused 1x1 canvas pixel read ---

let colorSampleCtx: CanvasRenderingContext2D | null | undefined;

function sampleContext(): CanvasRenderingContext2D | null {
	if (colorSampleCtx !== undefined) return colorSampleCtx;
	if (typeof document === 'undefined') {
		colorSampleCtx = null;
		return null;
	}
	const canvas = document.createElement('canvas');
	canvas.width = 1;
	canvas.height = 1;
	colorSampleCtx = canvas.getContext('2d', { willReadFrequently: true });
	return colorSampleCtx;
}

function parseRgbFallback(css: string, fallback: RGB): RGB {
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(css.trim());
	if (hex) {
		const raw = hex[1]!;
		if (raw.length === 3) {
			return [
				parseInt(raw[0]! + raw[0]!, 16) / 255,
				parseInt(raw[1]! + raw[1]!, 16) / 255,
				parseInt(raw[2]! + raw[2]!, 16) / 255,
			];
		}
		return [
			parseInt(raw.slice(0, 2), 16) / 255,
			parseInt(raw.slice(2, 4), 16) / 255,
			parseInt(raw.slice(4, 6), 16) / 255,
		];
	}
	const rgb = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(css);
	if (rgb) {
		return [
			Math.max(0, Math.min(255, Number(rgb[1]))) / 255,
			Math.max(0, Math.min(255, Number(rgb[2]))) / 255,
			Math.max(0, Math.min(255, Number(rgb[3]))) / 255,
		];
	}
	return fallback;
}

export function sampleCssRgb(css: string, fallback: RGB): RGB {
	const ctx = sampleContext();
	if (ctx) {
		try {
			ctx.clearRect(0, 0, 1, 1);
			ctx.fillStyle = '#000000';
			ctx.fillStyle = css;
			ctx.fillRect(0, 0, 1, 1);
			const data = ctx.getImageData(0, 0, 1, 1).data;
			if ((data[3] ?? 0) > 0) {
				return [(data[0] ?? 0) / 255, (data[1] ?? 0) / 255, (data[2] ?? 0) / 255];
			}
		} catch {
			// Fall back to direct string parsing in headless/mocked canvas environments.
		}
	}
	return parseRgbFallback(css, fallback);
}

interface SampledBodyRgb {
	readonly fill: RGB;
	readonly detail: RGB;
	readonly halo: RGB;
}

interface SampledPalette {
	readonly bodies: ReadonlyMap<string, SampledBodyRgb>;
	readonly defaultBody: SampledBodyRgb;
	readonly background: RGB;
	readonly foreground: RGB;
	readonly highlightCasing: RGB;
	readonly highlightRing: RGB;
}

const FALLBACK_BG: RGB = [20 / 255, 20 / 255, 20 / 255];
const FALLBACK_FG: RGB = [245 / 255, 245 / 255, 245 / 255];
const FALLBACK_PRIMARY: RGB = [224 / 255, 120 / 255, 0];

function relativeLuminance(rgb: RGB): number {
	const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

function contrastRatio(a: RGB, b: RGB): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * The palette's own ink when it reaches 3:1 against the body fill; otherwise the smallest step
 * from it toward near-black or near-white that does. Glazing and the outline halo use it, so a
 * body that matches its theme background still reads as a crisp vehicle without a loud outline.
 */
function legibleInk(fill: RGB, preferred: RGB): RGB {
	if (contrastRatio(fill, preferred) >= MIN_INK_CONTRAST) return preferred;
	const extreme =
		contrastRatio(fill, DARK_INK) >= contrastRatio(fill, LIGHT_INK) ? DARK_INK : LIGHT_INK;
	for (let step = 1; step < 10; step++) {
		const t = step / 10;
		const ink: RGB = [
			preferred[0] + (extreme[0] - preferred[0]) * t,
			preferred[1] + (extreme[1] - preferred[1]) * t,
			preferred[2] + (extreme[2] - preferred[2]) * t,
		];
		if (contrastRatio(fill, ink) >= MIN_INK_CONTRAST) return ink;
	}
	return extreme;
}

function samplePalette(palette: VehicleSpritePalette | undefined): SampledPalette {
	const background = palette ? sampleCssRgb(palette.background, FALLBACK_BG) : FALLBACK_BG;
	const foreground = palette ? sampleCssRgb(palette.foreground, FALLBACK_FG) : FALLBACK_FG;
	const highlightCasing = palette ? sampleCssRgb(palette.highlightCasing, background) : background;
	const highlightRing = palette
		? sampleCssRgb(palette.highlightRing, FALLBACK_PRIMARY)
		: FALLBACK_PRIMARY;
	const bodies = new Map<string, SampledBodyRgb>();
	if (palette) {
		const cache = new Map<string, RGB>();
		const resolve = (css: string, fb: RGB): RGB => {
			let hit = cache.get(css);
			if (!hit) {
				hit = sampleCssRgb(css, fb);
				cache.set(css, hit);
			}
			return hit;
		};
		for (const [id, entry] of Object.entries(palette.bodies)) {
			const fill = resolve(entry.fill, FALLBACK_PRIMARY);
			bodies.set(id, {
				fill,
				detail: legibleInk(fill, resolve(entry.detail, background)),
				halo: legibleInk(fill, resolve(entry.halo, background)),
			});
		}
	}
	const fallbackInk = legibleInk(FALLBACK_PRIMARY, background);
	const defaultBody = bodies.get(VEHICLE_ICON) ?? {
		fill: FALLBACK_PRIMARY,
		detail: fallbackInk,
		halo: fallbackInk,
	};
	return {
		bodies,
		defaultBody,
		background,
		foreground,
		highlightCasing,
		highlightRing,
	};
}

// --- Pure 3D Vehicle Picking ---

export interface LiveVehicle3dPickItem {
	readonly id: string;
	readonly x: number;
	readonly y: number;
	readonly bearingDeg: number;
	readonly hasHeading: boolean;
	readonly delayPriority: number;
	readonly highlight: 0 | 1 | 2;
	readonly index: number;
}

export interface LiveVehicle3dPickState {
	readonly items: readonly LiveVehicle3dPickItem[];
	readonly matrix: ArrayLike<number>;
	readonly width: number;
	readonly height: number;
	readonly zoom: number;
	readonly baseSize: number;
	readonly pitchFactor: number;
	readonly worldScale: number;
	readonly centerW: number;
}

/**
 * Pure 3D live vehicle picker matching the vertex shader's half-strength perspective sizing.
 * 1. Exact 3D ray-OBB intersection against each rendered vehicle (nearest NDC depth wins).
 * 2. Per-vehicle screen-space comfort fallback when the cursor/finger lands just beside a small vehicle.
 */
export function pickLiveVehicle3dAt(
	state: LiveVehicle3dPickState,
	point: ScreenPoint,
	minHitRadiusPx = 0,
): string | null {
	const { items, matrix, width, height, zoom, baseSize, pitchFactor, worldScale, centerW } = state;
	if (!items.length || matrix.length < 16 || width <= 0 || height <= 0 || worldScale <= 0) {
		return null;
	}
	const px = (2 * point.x) / width - 1;
	const py = 1 - (2 * point.y) / height;
	const ray = solveHorizontalRay(matrix, px, py);

	const m0 = matrix[0]!,
		m1 = matrix[1]!,
		m2 = matrix[2]!,
		m3 = matrix[3]!;
	const m4 = matrix[4]!,
		m5 = matrix[5]!,
		m6 = matrix[6]!,
		m7 = matrix[7]!;
	const m8 = matrix[8]!,
		m9 = matrix[9]!,
		m10 = matrix[10]!,
		m11 = matrix[11]!;
	const m12 = matrix[12]!,
		m13 = matrix[13]!,
		m14 = matrix[14]!,
		m15 = matrix[15]!;

	const baseWidthWorld = (BOX * baseSize * BODY_WIDTH_FRACTION) / worldScale;
	const maxVehicleRadius = baseWidthWorld * HALF_PERSP_MAX * 1.12 * BODY_LENGTH_RATIO * 0.6;
	const maxZ = baseWidthWorld * HALF_PERSP_MAX * 1.12 * BODY_HEIGHT_RATIO * pitchFactor;

	let exactId: string | null = null;
	let exactDepth = 1;
	let exactHighlight = -1;
	let exactPriority = -1;
	let exactIndex = Infinity;

	if (ray) {
		const { groundX, groundY, dxPerZ, dyPerZ } = ray;
		const roofX = groundX + dxPerZ * maxZ;
		const roofY = groundY + dyPerZ * maxZ;
		const minX = Math.min(groundX, roofX) - maxVehicleRadius;
		const maxX = Math.max(groundX, roofX) + maxVehicleRadius;
		const minY = Math.min(groundY, roofY) - maxVehicleRadius;
		const maxY = Math.max(groundY, roofY) + maxVehicleRadius;

		for (let i = 0; i < items.length; i++) {
			const item = items[i]!;
			const ix = item.x;
			const iy = item.y;
			if (ix < minX || ix > maxX || iy < minY || iy > maxY) continue;

			const anchorW = m3 * ix + m7 * iy + m15;
			if (anchorW <= 1e-6) continue;
			const perspScale = halfStrengthPerspectiveScale(anchorW, centerW);
			const emphasis = item.highlight === 2 ? 1.12 : item.highlight === 1 ? 1.06 : 1;
			const widthW = baseWidthWorld * perspScale * emphasis;
			const halfW = widthW * 0.5;
			const halfL = widthW * (item.hasHeading ? BODY_LENGTH_RATIO : 1) * 0.5;
			const heightW = Math.max(widthW * 0.04, widthW * BODY_HEIGHT_RATIO * pitchFactor);

			const [fx, fy, rx, ry] = item.hasHeading ? headingBasis(item.bearingDeg) : [0, -1, 1, 0];
			const ox = groundX - ix;
			const oy = groundY - iy;
			const u0 = ox * rx + oy * ry;
			const v0 = ox * fx + oy * fy;
			const du = dxPerZ * rx + dyPerZ * ry;
			const dv = dxPerZ * fx + dyPerZ * fy;

			let zMin = 0;
			let zMax = heightW;

			if (Math.abs(du) < 1e-12) {
				if (Math.abs(u0) > halfW) continue;
			} else {
				const t1 = (-halfW - u0) / du;
				const t2 = (halfW - u0) / du;
				const lo = t1 < t2 ? t1 : t2;
				const hi = t1 < t2 ? t2 : t1;
				if (lo > zMin) zMin = lo;
				if (hi < zMax) zMax = hi;
				if (zMin > zMax) continue;
			}

			if (Math.abs(dv) < 1e-12) {
				if (Math.abs(v0) > halfL) continue;
			} else {
				const t1 = (-halfL - v0) / dv;
				const t2 = (halfL - v0) / dv;
				const lo = t1 < t2 ? t1 : t2;
				const hi = t1 < t2 ? t2 : t1;
				if (lo > zMin) zMin = lo;
				if (hi < zMax) zMax = hi;
				if (zMin > zMax) continue;
			}

			// Evaluate NDC depth at both interval ends and keep the nearer surface.
			let bestItemDepth = Infinity;
			for (const zHit of [zMin, zMax]) {
				const hx = groundX + dxPerZ * zHit;
				const hy = groundY + dyPerZ * zHit;
				const w = m3 * hx + m7 * hy + m11 * zHit + m15;
				if (w <= 0) continue;
				const ndcZ = (m2 * hx + m6 * hy + m10 * zHit + m14) / w;
				if (ndcZ >= -1 && ndcZ < bestItemDepth) bestItemDepth = ndcZ;
			}
			if (bestItemDepth >= 1) continue;

			const depthDelta = bestItemDepth - exactDepth;
			const better =
				exactId === null ||
				depthDelta < -1e-4 ||
				(Math.abs(depthDelta) <= 1e-4 &&
					(item.highlight > exactHighlight ||
						(item.highlight === exactHighlight && item.delayPriority > exactPriority) ||
						(item.highlight === exactHighlight &&
							item.delayPriority === exactPriority &&
							item.index < exactIndex)));
			if (better) {
				exactId = item.id;
				exactDepth = bestItemDepth;
				exactHighlight = item.highlight;
				exactPriority = item.delayPriority;
				exactIndex = item.index;
			}
		}
	}

	if (exactId !== null) return exactId;

	// Pass 2: Per-vehicle screen-space comfort fallback matching 2D collision half-box.
	const { z11, z15 } = VEHICLE_MARKER_GEOMETRY.bodyIconSize;
	const comfortBase = (BOX / 2) * lerp(Math.floor(zoom) + 1, 11, 15, z11, z15) + ICON_PADDING;
	const halfScreenW = width * 0.5;
	const halfScreenH = height * 0.5;

	let comfortId: string | null = null;
	let comfortHighlight = -1;
	let comfortPriority = -1;
	let comfortDist = Infinity;
	let comfortIndex = Infinity;

	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const ix = item.x;
		const iy = item.y;
		const anchorW = m3 * ix + m7 * iy + m15;
		if (anchorW <= 1e-6) continue;
		const perspScale = halfStrengthPerspectiveScale(anchorW, centerW);
		const emphasis = item.highlight === 2 ? 1.12 : item.highlight === 1 ? 1.06 : 1;
		const widthW = baseWidthWorld * perspScale * emphasis;
		const midZ = widthW * BODY_HEIGHT_RATIO * pitchFactor * 0.5;

		const w = m3 * ix + m7 * iy + m11 * midZ + m15;
		if (w <= 1e-6) continue;
		const invW = 1 / w;
		const sx = ((m0 * ix + m4 * iy + m8 * midZ + m12) * invW + 1) * halfScreenW;
		const sy = (1 - (m1 * ix + m5 * iy + m9 * midZ + m13) * invW) * halfScreenH;
		const dx = point.x - sx;
		const dy = point.y - sy;

		const depthRatio = Math.max(DEPTH_RATIO_MIN, Math.min(DEPTH_RATIO_MAX, centerW / anchorW));
		const radiusPx = Math.max(minHitRadiusPx, comfortBase * (0.5 + 0.5 * depthRatio));
		const distSq = dx * dx + dy * dy;
		if (distSq > radiusPx * radiusPx) continue;
		const dist = Math.sqrt(distSq);

		const better =
			comfortId === null ||
			item.highlight > comfortHighlight ||
			(item.highlight === comfortHighlight && item.delayPriority > comfortPriority) ||
			(item.highlight === comfortHighlight &&
				item.delayPriority === comfortPriority &&
				(dist < comfortDist - 1e-3 ||
					(Math.abs(dist - comfortDist) <= 1e-3 && item.index < comfortIndex)));
		if (better) {
			comfortId = item.id;
			comfortHighlight = item.highlight;
			comfortPriority = item.delayPriority;
			comfortDist = dist;
			comfortIndex = item.index;
		}
	}

	return comfortId;
}

// --- WebGL2 Custom Layer Controller ---

interface DrawData {
	readonly contextGen: number;
	readonly program: WebGLProgram;
	readonly vao: WebGLVertexArrayObject;
	readonly unitBuffer: WebGLBuffer;
	readonly indexBuffer: WebGLBuffer;
	readonly instanceBuffer: WebGLBuffer;
	instanceCapacity: number;
	readonly matrix: WebGLUniformLocation | null;
	readonly baseWidthWorld: WebGLUniformLocation | null;
	readonly pitchFactor: WebGLUniformLocation | null;
	readonly centerW: WebGLUniformLocation | null;
	readonly foregroundColor: WebGLUniformLocation | null;
	readonly backgroundColor: WebGLUniformLocation | null;
	readonly staleMix: WebGLUniformLocation | null;
	readonly highlightCasingColor: WebGLUniformLocation | null;
	readonly highlightRingColor: WebGLUniformLocation | null;
}

export interface LiveVehicle3dLayer {
	readonly id: string;
	readonly ready: boolean;
	readonly active: boolean;
	readonly unavailable: boolean;
	readonly drawnCount: number;
	readonly pitchFactor: number;
	ensureAttached(): void;
	setFeatures(features: VehicleFC): void;
	setScene(stale: boolean, hoveredId: string | null, selectedId: string | null): void;
	setPalette(palette: VehicleSpritePalette | undefined): void;
	setForcedColors(active: boolean): void;
	pick(point: ScreenPoint, minHitRadiusPx?: number): string | null;
	handleContextLost(): void;
	destroy(): void;
}

export function createLiveVehicle3dLayer(
	map: MapLibreMap,
	options: { minimumBodySize?: number; onReady?: () => void } = {},
): LiveVehicle3dLayer {
	const geometry = sharedGenericVehicleGeometry();
	const matrix = new Float32Array(16);
	let features: VehicleFC = { type: 'FeatureCollection', features: [] };
	let palette: SampledPalette = samplePalette(undefined);
	let stale = false;
	let hoveredId: string | null = null;
	let selectedId: string | null = null;
	let forcedColors = false;

	let glCapable: boolean | null = null;
	let unavailable = false;
	let contextGen = 0;
	let gpu: DrawData | undefined;
	let destroyed = false;

	// CPU-side staging buffers reused across frames to keep 60fps gliding GC-free.
	let origin: readonly [number, number] = [0, 0];
	let hasOrigin = false;
	let instanceBufferData = new Float32Array(0);
	let stagedCount = 0;
	let stagedPickItems: LiveVehicle3dPickItem[] = [];
	let dataDirty = true;
	let gpuDirty = true;

	// Last ACTUALLY DRAWN frame snapshot used by `pick()` so hovering moving vehicles never drifts.
	let drawnCount = 0;
	let drawnActive = false;
	let drawnPitchFactor = 0;
	let drawnZoom = 11;
	let drawnBaseSize = 1;
	let drawnWorldScale = 512 * 2 ** 11;
	let drawnCenterW = 1;
	let drawnPickItems: readonly LiveVehicle3dPickItem[] = [];

	function packInstances(): void {
		const list = features.features;
		const matchedIndices: number[] = [];
		for (let i = 0; i < list.length; i++) {
			if (list[i]!.properties.matched === 1) matchedIndices.push(i);
		}
		stagedCount = matchedIndices.length;
		if (stagedCount === 0) {
			stagedPickItems = [];
			dataDirty = false;
			gpuDirty = true;
			return;
		}
		const firstCoord = list[matchedIndices[0]!]!.geometry.coordinates;
		const candidateOrigin = lonLatToMercator(firstCoord[0], firstCoord[1]);
		// Keep local Mercator origin stable across 30 fps live ticks so stationary vehicles never re-quantize in Float32.
		if (
			!hasOrigin ||
			Math.abs(candidateOrigin[0] - origin[0]) > ORIGIN_REANCHOR_DISTANCE ||
			Math.abs(candidateOrigin[1] - origin[1]) > ORIGIN_REANCHOR_DISTANCE
		) {
			origin = candidateOrigin;
			hasOrigin = true;
		}
		const originX = origin[0];
		const originY = origin[1];

		const requiredFloats = stagedCount * INSTANCE_STRIDE;
		if (instanceBufferData.length < requiredFloats) {
			const nextCap = Math.max(requiredFloats, Math.ceil(requiredFloats * 1.5));
			instanceBufferData = new Float32Array(nextCap);
		}

		const items: LiveVehicle3dPickItem[] = new Array(stagedCount);
		const bg = palette.background;
		const total = Math.max(1, stagedCount);

		for (let slot = 0; slot < stagedCount; slot++) {
			const sourceIndex = matchedIndices[slot]!;
			const feature = list[sourceIndex]!;
			const props = feature.properties;
			const [mx, my] = lonLatToMercator(
				feature.geometry.coordinates[0],
				feature.geometry.coordinates[1],
			);
			const x = mx - originX;
			const y = my - originY;
			const isHovered = props.id === hoveredId;
			const isSelected = props.id === selectedId || props.selected === 1;
			const highlight: 0 | 1 | 2 = isHovered ? 2 : isSelected ? 1 : 0;
			const delayPriority = Number(props.body === LATE_BODY || props.body === EARLY_BODY);
			const hasHeading = props.hasHeading === 1;
			const bearingDeg = hasHeading ? props.bearing : 0;

			const bodyRgb = palette.bodies.get(props.body || VEHICLE_ICON) ?? palette.defaultBody;
			const dim = stale && highlight === 0 ? STALE_MIX_TOWARD_BG : 0;
			const keep = 1 - dim;
			const br = bodyRgb.fill[0] * keep + bg[0] * dim;
			const bgC = bodyRgb.fill[1] * keep + bg[1] * dim;
			const bb = bodyRgb.fill[2] * keep + bg[2] * dim;
			const dr = bodyRgb.detail[0] * keep + bg[0] * dim;
			const dg = bodyRgb.detail[1] * keep + bg[1] * dim;
			const db = bodyRgb.detail[2] * keep + bg[2] * dim;
			const hr = bodyRgb.halo[0] * keep + bg[0] * dim;
			const hg = bodyRgb.halo[1] * keep + bg[1] * dim;
			const hb = bodyRgb.halo[2] * keep + bg[2] * dim;

			// Rank separates depth ties: delay priority + highlight lift above normal on-time buses.
			const rank =
				delayPriority * 0.45 +
				(highlight === 2 ? 0.45 : highlight === 1 ? 0.3 : 0) +
				((stagedCount - 1 - slot) / total) * 0.1;

			const o = slot * INSTANCE_STRIDE;
			instanceBufferData[o] = x;
			instanceBufferData[o + 1] = y;
			instanceBufferData[o + 2] = br;
			instanceBufferData[o + 3] = bgC;
			instanceBufferData[o + 4] = bb;
			instanceBufferData[o + 5] = dr;
			instanceBufferData[o + 6] = dg;
			instanceBufferData[o + 7] = db;
			instanceBufferData[o + 8] = hr;
			instanceBufferData[o + 9] = hg;
			instanceBufferData[o + 10] = hb;
			instanceBufferData[o + 11] = bearingDeg * DEG_TO_RAD;
			instanceBufferData[o + 12] = hasHeading ? 1 : 0;
			instanceBufferData[o + 13] = highlight;
			instanceBufferData[o + 14] = rank;

			items[slot] = {
				id: props.id,
				x,
				y,
				bearingDeg,
				hasHeading,
				delayPriority,
				highlight,
				index: sourceIndex,
			};
		}

		stagedPickItems = items;
		dataDirty = false;
		gpuDirty = true;
	}

	function checkGlCapabilities(gl: WebGL2RenderingContext): boolean {
		return (
			typeof gl.createVertexArray === 'function' &&
			typeof gl.drawElementsInstanced === 'function' &&
			typeof gl.vertexAttribDivisor === 'function'
		);
	}

	function ensureGpu(gl: WebGL2RenderingContext): 'ready' | 'compiling' | 'failed' {
		if (gpu && gpu.contextGen === contextGen) {
			if (typeof gl.isProgram !== 'function' || gl.isProgram(gpu.program)) {
				return 'ready';
			}
			// Stale handles after driver context reset without a lost event: drop cleanly.
			gpu = undefined;
		}
		if (unavailable) return 'failed';
		if (glCapable === null) glCapable = checkGlCapabilities(gl);
		if (!glCapable) {
			unavailable = true;
			return 'failed';
		}

		const result = acquireProgramNonBlocking(
			gl,
			'live-vehicles-3d',
			LIVE_VEHICLE_3D_VERTEX_SOURCE,
			LIVE_VEHICLE_3D_FRAGMENT_SOURCE,
		);
		if (result.status === 'compiling') {
			map.triggerRepaint?.();
			return 'compiling';
		}
		if (result.status === 'failed') {
			unavailable = true;
			return 'failed';
		}

		const program = result.program;
		const vao = gl.createVertexArray();
		const unitBuffer = gl.createBuffer();
		const indexBuffer = gl.createBuffer();
		const instanceBuffer = gl.createBuffer();
		if (!vao || !unitBuffer || !indexBuffer || !instanceBuffer) {
			if (vao) gl.deleteVertexArray(vao);
			if (unitBuffer) gl.deleteBuffer(unitBuffer);
			if (indexBuffer) gl.deleteBuffer(indexBuffer);
			if (instanceBuffer) gl.deleteBuffer(instanceBuffer);
			unavailable = true;
			return 'failed';
		}

		gl.bindVertexArray(vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, unitBuffer);
		gl.bufferData(gl.ARRAY_BUFFER, geometry.vertices, gl.STATIC_DRAW);
		for (const [location, size, offset] of [
			[0, 3, 0],
			[1, 3, 3],
			[2, 1, 6],
		] as const) {
			gl.enableVertexAttribArray(location);
			gl.vertexAttribPointer(location, size, gl.FLOAT, false, UNIT_STRIDE * 4, offset * 4);
		}

		gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuffer);
		for (const [location, size, offset] of [
			[3, 2, 0],
			[4, 3, 2],
			[5, 3, 5],
			[6, 3, 8],
			[7, 4, 11],
		] as const) {
			gl.enableVertexAttribArray(location);
			gl.vertexAttribPointer(location, size, gl.FLOAT, false, INSTANCE_STRIDE * 4, offset * 4);
			gl.vertexAttribDivisor(location, 1);
		}

		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, geometry.indices, gl.STATIC_DRAW);
		gl.bindVertexArray(null);

		gpu = {
			contextGen,
			program,
			vao,
			unitBuffer,
			indexBuffer,
			instanceBuffer,
			instanceCapacity: 0,
			matrix: gl.getUniformLocation(program, 'matrix'),
			baseWidthWorld: gl.getUniformLocation(program, 'baseWidthWorld'),
			pitchFactor: gl.getUniformLocation(program, 'pitchFactor'),
			centerW: gl.getUniformLocation(program, 'centerW'),
			foregroundColor: gl.getUniformLocation(program, 'foregroundColor'),
			backgroundColor: gl.getUniformLocation(program, 'backgroundColor'),
			staleMix: gl.getUniformLocation(program, 'staleMix'),
			highlightCasingColor: gl.getUniformLocation(program, 'highlightCasingColor'),
			highlightRingColor: gl.getUniformLocation(program, 'highlightRingColor'),
		};
		gpuDirty = true;
		options.onReady?.();
		return 'ready';
	}

	const layer: CustomLayerInterface = {
		id: LIVE_VEHICLES_3D_LAYER_ID,
		type: 'custom',
		renderingMode: '3d',
		onAdd(_instance, gl) {
			glCapable = checkGlCapabilities(gl);
			if (!glCapable) {
				unavailable = true;
				return;
			}
			ensureGpu(gl);
		},
		render(gl, { defaultProjectionData }) {
			if (destroyed || forcedColors) {
				drawnActive = false;
				drawnCount = 0;
				drawnPitchFactor = 0;
				drawnPickItems = [];
				return;
			}
			const pitch = map.getPitch();
			const pitchFactor = recordColumnPitchFactor(pitch);
			if (pitch <= VEHICLE_3D_PITCH_START) {
				drawnActive = false;
				drawnCount = 0;
				drawnPitchFactor = 0;
				drawnPickItems = [];
				return;
			}

			// Start / poll non-blocking GPU initialization as soon as pitched.
			const status = ensureGpu(gl);
			if (status !== 'ready' || !gpu) {
				drawnActive = false;
				drawnCount = 0;
				drawnPitchFactor = 0;
				drawnPickItems = [];
				return;
			}

			if (dataDirty) packInstances();
			if (stagedCount === 0) {
				drawnActive = true;
				drawnCount = 0;
				drawnPitchFactor = pitchFactor;
				drawnPickItems = [];
				return;
			}

			if (gpuDirty) {
				const upload = instanceBufferData.subarray(0, stagedCount * INSTANCE_STRIDE);
				gl.bindBuffer(gl.ARRAY_BUFFER, gpu.instanceBuffer);
				// Orphan the instance buffer on update so mobile tile GPUs can rename it without stalling on an in-flight draw.
				gl.bufferData(gl.ARRAY_BUFFER, upload, gl.DYNAMIC_DRAW);
				gpu.instanceCapacity = upload.length;
				gpuDirty = false;
			}

			applyLocalOriginMatrix(matrix, defaultProjectionData.mainMatrix, origin);
			const zoom = map.getZoom();
			const worldScale = 512 * 2 ** zoom;
			const baseSize = liveVehicle3dBaseSize(zoom, options.minimumBodySize ?? 0);
			const baseWidthWorld = (BOX * baseSize * BODY_WIDTH_FRACTION) / worldScale;

			const center = map.getCenter();
			const [cmX, cmY] = lonLatToMercator(center.lng, center.lat);
			const relCenterX = cmX - origin[0];
			const relCenterY = cmY - origin[1];
			const centerW = Math.max(
				1e-6,
				matrix[3]! * relCenterX + matrix[7]! * relCenterY + matrix[15]!,
			);

			gl.useProgram(gpu.program);
			gl.bindVertexArray(gpu.vao);
			gl.uniformMatrix4fv(gpu.matrix, false, matrix);
			gl.uniform1f(gpu.baseWidthWorld, baseWidthWorld);
			gl.uniform1f(gpu.pitchFactor, pitchFactor);
			gl.uniform1f(gpu.centerW, centerW);
			gl.uniform3f(
				gpu.foregroundColor,
				palette.foreground[0],
				palette.foreground[1],
				palette.foreground[2],
			);
			gl.uniform3f(
				gpu.backgroundColor,
				palette.background[0],
				palette.background[1],
				palette.background[2],
			);
			gl.uniform1f(gpu.staleMix, stale ? STALE_MIX_TOWARD_BG : 0);
			gl.uniform3f(
				gpu.highlightCasingColor,
				palette.highlightCasing[0],
				palette.highlightCasing[1],
				palette.highlightCasing[2],
			);
			gl.uniform3f(
				gpu.highlightRingColor,
				palette.highlightRing[0],
				palette.highlightRing[1],
				palette.highlightRing[2],
			);

			gl.enable(gl.DEPTH_TEST);
			gl.depthMask(true);
			gl.depthFunc(gl.LEQUAL);
			gl.disable(gl.CULL_FACE);
			gl.disable(gl.BLEND);
			gl.disable(gl.POLYGON_OFFSET_FILL);
			gl.drawElementsInstanced(
				gl.TRIANGLES,
				geometry.indices.length,
				gl.UNSIGNED_SHORT,
				0,
				stagedCount,
			);
			gl.bindVertexArray(null);

			drawnActive = true;
			drawnCount = stagedCount;
			drawnPitchFactor = pitchFactor;
			drawnZoom = zoom;
			drawnBaseSize = baseSize;
			drawnWorldScale = worldScale;
			drawnCenterW = centerW;
			drawnPickItems = stagedPickItems;
		},
		onRemove(_instance, gl) {
			if (gpu && !(typeof gl.isContextLost === 'function' && gl.isContextLost())) {
				gl.deleteBuffer(gpu.unitBuffer);
				gl.deleteBuffer(gpu.indexBuffer);
				gl.deleteBuffer(gpu.instanceBuffer);
				gl.deleteVertexArray(gpu.vao);
			}
			gpu = undefined;
			drawnActive = false;
			drawnCount = 0;
			drawnPitchFactor = 0;
			drawnPickItems = [];
		},
	};

	const readReceipt = (): LiveVehicle3dReceipt => ({
		ready: Boolean(gpu),
		active: drawnActive,
		unavailable,
		drawnCount,
		pitchFactor: drawnPitchFactor,
	});
	setLiveVehicle3dReceiptReader(map, readReceipt);

	function ensureAttached(): void {
		if (destroyed || unavailable) return;
		if (typeof map.getLayer !== 'function' || typeof map.addLayer !== 'function') {
			unavailable = true;
			return;
		}
		if (!map.getLayer(LIVE_VEHICLES_3D_LAYER_ID)) {
			try {
				map.addLayer(layer);
			} catch {
				// Style may be mid-swap; next render/install pass retries cleanly.
			}
		} else if (features.features.length > 0 && typeof map.moveLayer === 'function') {
			// Keep live 3D vehicles above route lines, stops, and any Record layers without copying the style.
			try {
				const order = typeof map.getLayersOrder === 'function' ? map.getLayersOrder() : undefined;
				if (!order || order[order.length - 1] !== LIVE_VEHICLES_3D_LAYER_ID) {
					map.moveLayer(LIVE_VEHICLES_3D_LAYER_ID);
				}
			} catch {
				// Ignore transient style-order queries during teardown.
			}
		}
	}

	return {
		id: LIVE_VEHICLES_3D_LAYER_ID,
		get ready() {
			return Boolean(gpu) && !unavailable;
		},
		get active() {
			return drawnActive && !unavailable && !forcedColors;
		},
		get unavailable() {
			return unavailable;
		},
		get drawnCount() {
			return drawnCount;
		},
		get pitchFactor() {
			return drawnPitchFactor;
		},
		ensureAttached,
		setFeatures(next) {
			features = next;
			dataDirty = true;
		},
		setScene(nextStale, nextHovered, nextSelected) {
			if (stale === nextStale && hoveredId === nextHovered && selectedId === nextSelected) return;
			stale = nextStale;
			hoveredId = nextHovered;
			selectedId = nextSelected;
			dataDirty = true;
		},
		setPalette(nextPalette) {
			palette = samplePalette(nextPalette);
			dataDirty = true;
		},
		setForcedColors(active) {
			forcedColors = active;
			if (active) {
				drawnActive = false;
				drawnCount = 0;
				drawnPickItems = [];
			}
		},
		pick(point, minHitRadiusPx = 0) {
			if (!drawnActive || destroyed || forcedColors || !drawnPickItems.length) return null;
			const canvas = map.getCanvas();
			const width =
				Number.parseFloat(canvas.style.width) ||
				canvas.clientWidth ||
				canvas.getBoundingClientRect().width;
			const height =
				Number.parseFloat(canvas.style.height) ||
				canvas.clientHeight ||
				canvas.getBoundingClientRect().height;
			return pickLiveVehicle3dAt(
				{
					items: drawnPickItems,
					matrix,
					width,
					height,
					zoom: drawnZoom,
					baseSize: drawnBaseSize,
					pitchFactor: drawnPitchFactor,
					worldScale: drawnWorldScale,
					centerW: drawnCenterW,
				},
				point,
				minHitRadiusPx,
			);
		},
		handleContextLost() {
			// Never delete WebGL objects on a lost context; drop handles and bump generation so the
			// next restored render rebuilds buffers cleanly while 2D bodies cover the gap.
			contextGen += 1;
			gpu = undefined;
			drawnActive = false;
			drawnCount = 0;
			drawnPitchFactor = 0;
			drawnPickItems = [];
			gpuDirty = true;
		},
		destroy() {
			if (destroyed) return;
			destroyed = true;
			drawnActive = false;
			drawnCount = 0;
			drawnPickItems = [];
			clearLiveVehicle3dReceiptReader(map, readReceipt);
			try {
				if (typeof map.getLayer === 'function' && map.getLayer(LIVE_VEHICLES_3D_LAYER_ID)) {
					map.removeLayer(LIVE_VEHICLES_3D_LAYER_ID);
				}
			} catch {
				// Map may already be removed during unmount.
			}
			gpu = undefined;
		},
	};
}
