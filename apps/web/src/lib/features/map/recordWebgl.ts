export type RGB = readonly [number, number, number];
export type ScreenPoint = { x: number; y: number };

const programCache = new WeakMap<WebGL2RenderingContext, Map<string, WebGLProgram>>();

export function compileProgram(
	gl: WebGL2RenderingContext,
	vertexSource: string,
	fragmentSource: string,
): WebGLProgram | null {
	const program = gl.createProgram();
	if (!program) return null;
	for (const [type, source] of [
		[gl.VERTEX_SHADER, vertexSource],
		[gl.FRAGMENT_SHADER, fragmentSource],
	] as const) {
		const shader = gl.createShader(type);
		if (!shader) {
			gl.deleteProgram(program);
			return null;
		}
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		gl.attachShader(program, shader);
		gl.deleteShader(shader);
	}
	gl.linkProgram(program);
	if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
	gl.deleteProgram(program);
	return null;
}

/**
 * Reuse one compiled WebGL2 program per context and key so toggling 3D or switching
 * Record layers never stalls the main thread recompiling identical GLSL shaders.
 */
export function acquireProgram(
	gl: WebGL2RenderingContext,
	key: string,
	vertexSource: string,
	fragmentSource: string,
): WebGLProgram | null {
	if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return null;
	let byKey = programCache.get(gl);
	const cached = byKey?.get(key);
	if (cached && (typeof gl.isProgram !== 'function' || gl.isProgram(cached))) {
		return cached;
	}
	const compiled = compileProgram(gl, vertexSource, fragmentSource);
	if (!compiled) return null;
	if (!byKey) {
		byKey = new Map();
		programCache.set(gl, byKey);
	}
	byKey.set(key, compiled);
	return compiled;
}

/** Translate a world projection matrix to a city-local Mercator origin so street vertices keep precision. */
export function applyLocalOriginMatrix(
	out: Float32Array,
	projection: ArrayLike<number>,
	origin: readonly [number, number],
): void {
	out.set(projection);
	if (projection.length < 16) return;
	// A 4x4 matrix: 16 entries, checked above.
	for (let i = 0; i < 4; i++) {
		out[12 + i] = projection[i]! * origin[0] + projection[4 + i]! * origin[1] + projection[12 + i]!;
	}
}

export interface HorizontalRay {
	readonly groundX: number;
	readonly groundY: number;
	readonly dxPerZ: number;
	readonly dyPerZ: number;
}

/**
 * Intersect the screen ray at NDC (px, py) with horizontal planes z = 0 and z = 1,
 * giving groundX + dxPerZ * z and groundY + dyPerZ * z without per-query allocations.
 */
export function solveHorizontalRay(
	matrix: ArrayLike<number>,
	px: number,
	py: number,
): HorizontalRay | null {
	if (matrix.length < 16) return null;
	// A 4x4 matrix: 16 entries, checked above.
	const a = matrix[0]! - px * matrix[3]!;
	const b = matrix[4]! - px * matrix[7]!;
	const c = matrix[1]! - py * matrix[3]!;
	const d = matrix[5]! - py * matrix[7]!;
	const determinant = a * d - b * c;
	if (Math.abs(determinant) < 1e-8) return null;
	const invDet = 1 / determinant;
	const rx0 = -(matrix[12]! - px * matrix[15]!);
	const ry0 = -(matrix[13]! - py * matrix[15]!);
	const rxZ = -(matrix[8]! - px * matrix[11]!);
	const ryZ = -(matrix[9]! - py * matrix[11]!);
	return {
		groundX: (rx0 * d - b * ry0) * invDet,
		groundY: (a * ry0 - c * rx0) * invDet,
		dxPerZ: (rxZ * d - b * ryZ) * invDet,
		dyPerZ: (a * ryZ - c * rxZ) * invDet,
	};
}
