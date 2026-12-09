export type RGB = readonly [number, number, number];
export type ScreenPoint = { x: number; y: number };

interface ParallelShaderCompileExt {
	readonly COMPLETION_STATUS_KHR: number;
}

const programCache = new WeakMap<WebGL2RenderingContext, Map<string, WebGLProgram>>();
const pendingPrograms = new WeakMap<
	WebGL2RenderingContext,
	Map<string, { program: WebGLProgram; ext: ParallelShaderCompileExt }>
>();

const DEG_TO_RAD = Math.PI / 180;
const MAX_MERCATOR_LAT = 85.05112877980659;

/** Project WGS84 [longitude, latitude] into MapLibre's normalized [0, 1] Web Mercator space. */
export function lonLatToMercator(lon: number, lat: number): readonly [number, number] {
	const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
	const y = Math.log(Math.tan(Math.PI / 4 + (clampedLat * DEG_TO_RAD) / 2));
	return [(lon + 180) / 360, (1 - y / Math.PI) / 2];
}

function startProgramLink(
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
	return program;
}

export function compileProgram(
	gl: WebGL2RenderingContext,
	vertexSource: string,
	fragmentSource: string,
): WebGLProgram | null {
	const program = startProgramLink(gl, vertexSource, fragmentSource);
	if (!program) return null;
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

export type NonBlockingProgramResult =
	| { readonly status: 'ready'; readonly program: WebGLProgram }
	| { readonly status: 'compiling' }
	| { readonly status: 'failed' };

/**
 * Non-blocking shader acquisition using `KHR_parallel_shader_compile` when exposed by the driver.
 * Returns `{ status: 'compiling' }` until background linking completes so animations stay smooth,
 * falling back to synchronous `acquireProgram` when the extension is absent.
 */
export function acquireProgramNonBlocking(
	gl: WebGL2RenderingContext,
	key: string,
	vertexSource: string,
	fragmentSource: string,
): NonBlockingProgramResult {
	if (typeof gl.isContextLost === 'function' && gl.isContextLost()) return { status: 'failed' };
	let byKey = programCache.get(gl);
	const cached = byKey?.get(key);
	if (cached && (typeof gl.isProgram !== 'function' || gl.isProgram(cached))) {
		return { status: 'ready', program: cached };
	}

	let pendingMap = pendingPrograms.get(gl);
	const pending = pendingMap?.get(key);
	if (pending) {
		if (typeof gl.isProgram === 'function' && !gl.isProgram(pending.program)) {
			pendingMap?.delete(key);
		} else {
			const done = Boolean(
				gl.getProgramParameter(pending.program, pending.ext.COMPLETION_STATUS_KHR),
			);
			if (!done) return { status: 'compiling' };
			pendingMap?.delete(key);
			if (!gl.getProgramParameter(pending.program, gl.LINK_STATUS)) {
				gl.deleteProgram(pending.program);
				return { status: 'failed' };
			}
			if (!byKey) {
				byKey = new Map();
				programCache.set(gl, byKey);
			}
			byKey.set(key, pending.program);
			return { status: 'ready', program: pending.program };
		}
	}

	const ext =
		typeof gl.getExtension === 'function'
			? (gl.getExtension('KHR_parallel_shader_compile') as ParallelShaderCompileExt | null)
			: null;
	if (ext && typeof ext.COMPLETION_STATUS_KHR === 'number') {
		const program = startProgramLink(gl, vertexSource, fragmentSource);
		if (!program) return { status: 'failed' };
		if (gl.getProgramParameter(program, ext.COMPLETION_STATUS_KHR)) {
			if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
				gl.deleteProgram(program);
				return { status: 'failed' };
			}
			if (!byKey) {
				byKey = new Map();
				programCache.set(gl, byKey);
			}
			byKey.set(key, program);
			return { status: 'ready', program };
		}
		if (!pendingMap) {
			pendingMap = new Map();
			pendingPrograms.set(gl, pendingMap);
		}
		pendingMap.set(key, { program, ext });
		return { status: 'compiling' };
	}

	const compiled = acquireProgram(gl, key, vertexSource, fragmentSource);
	return compiled ? { status: 'ready', program: compiled } : { status: 'failed' };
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
