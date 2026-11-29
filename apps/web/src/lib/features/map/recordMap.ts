import type { MapRecordAnswer, MapRecordState } from './recordMapAnswer';
import type { RouteDirection, StopIndexEntry } from '#lib/v1/schemas/index.ts';
import type { Locale } from '#lib/i18n/index.ts';
import { choose, lowCoverageLabel, tally } from '#lib/features/record/recordText.ts';
import { GOOD_TO_BAD_LEVELS, goodToBadStep } from '#lib/components/dataviz/goodToBadScale.ts';
import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import { recordNoticeDates } from '#lib/site/presenter.ts';
import { corridorPath, type CorridorIndex } from './corridorMap';
import type { RecordLayerAnswer, RecordLayerState } from './recordLayerAnswer';
import type { RecordMapLayer } from '#lib/site/mapFrame.ts';
export type { RecordMapLayer } from '#lib/site/mapFrame.ts';
export const RECORD_DETAIL_MIN_ZOOM = 13;
export const RECORD_CORRIDOR_BLEND_ZOOM = RECORD_DETAIL_MIN_ZOOM - 0.5;
export const RECORD_OVERVIEW_LIMIT = 300;
/** The neutral rest of a capped overview costs seconds to draw at network zoom: closer only. */
export const RECORD_UNDERLAY_MIN_ZOOM = 11;
type Coordinate = [number, number];
type Geometry =
	| { type: 'Point'; coordinates: Coordinate }
	| { type: 'LineString'; coordinates: Coordinate[] };
export interface RecordMark {
	id: string;
	name: string;
	fromName?: string;
	fromStop?: string;
	toName?: string;
	toStop?: string;
	stop?: string;
	line?: string;
	direction?: number | null;
	lines?: readonly string[];
	value: number | null;
	sample: number | null;
	state: MapRecordState;
	approximate?: boolean;
	readingState?: RecordLayerState;
	lowCoverage?: boolean;
	minimumSample?: number;
	reference?: number | null;
	median?: number | null;
	clearRunSeconds?: number | null;
	medianSeconds?: number | null;
	timeLostSeconds?: number | null;
	totalTimeLostSeconds?: number | null;
	clearRunSpeedKmh?: number | null;
	typicalSpeedKmh?: number | null;
	lengthM?: number;
	piece?: number;
	pieces?: number;
	geometry: Geometry;
}

export type RecordFeatures = {
	type: 'FeatureCollection';
	features: {
		type: 'Feature';
		geometry: Geometry;
		properties: {
			id: string;
			state: MapRecordState;
			colour: string;
			step: number | null;
			offset: number;
			approximate?: boolean;
			overview?: boolean;
		};
	}[];
};

export const recordColours = GOOD_TO_BAD_LEVELS.map((level) => goodToBadStep(level).fill);

export { recordCorridorWidths, recordStopRadii, recordUnmeasuredLine } from './recordMarkSizes';

const stopLateShareCuts = [100, 150, 200, 250];
const corridorLossCuts = [30, 60, 120];
const speedWorstCuts = [12, 18, 25, 35];

export type RecordRampMode = boolean | 'speed';

export function recordRampStep(state: MapRecordState, value: number | null, mode: RecordRampMode) {
	if (state !== 3 || value === null) return null;
	if (mode === 'speed') {
		const slot = speedWorstCuts.findIndex((cut) => value < cut);
		return GOOD_TO_BAD_LEVELS[slot === -1 ? 0 : speedWorstCuts.length - slot]!;
	}
	const stops = mode;
	if (!stops && value <= 0) return 0;
	const cuts = stops ? stopLateShareCuts : corridorLossCuts;
	const slot = cuts.findIndex((cut) => value < cut);
	return GOOD_TO_BAD_LEVELS[(slot === -1 ? cuts.length : slot) + (stops ? 0 : 1)]!;
}

/** Keep the worst readings legible when neighbouring stretches overlap. */
export function overviewCorridors(
	marks: readonly RecordMark[],
	ascending = false,
): readonly RecordMark[] {
	if (marks.length <= RECORD_OVERVIEW_LIMIT) return marks;
	const measured = marks.filter((mark) => mark.state === 3 && mark.value !== null);
	if (!measured.length) return marks;
	return measured
		.sort((a, b) => (ascending ? a.value! - b.value! : b.value! - a.value!))
		.slice(0, RECORD_OVERVIEW_LIMIT);
}

export function recordMapSampleText(
	{ state, sample }: Pick<RecordMark, 'state' | 'sample'>,
	stops: boolean,
	locale: Locale,
) {
	if (sample === null) return null;
	if (state === 0 && sample === 0) {
		return stops
			? choose(locale, 'No classified stop arrivals', 'Aucun passage classé')
			: choose(locale, 'No comparable runs observed', 'Aucun parcours comparable observé');
	}
	const count = tally(sample, locale);
	const unit = stops
		? choose(locale, 'classified stop arrivals', 'passages classés')
		: choose(locale, 'observed runs', 'parcours observés');
	const reading = `${count} ${unit}`;
	return state === 0 ? `${lowCoverageLabel[locale]} · ${reading}` : reading;
}

export function recordMapGapNotes(evidence: MapRecordAnswer['evidence'], locale: Locale): string[] {
	const ranges: { from: string; to: string; reason: string | undefined }[] = [];
	for (const day of [...new Set(evidence.days_not_measured)].sort()) {
		const reason = evidence.days_not_measured_reasons?.[day];
		const previous = ranges.at(-1);
		if (
			previous &&
			previous.reason === reason &&
			Date.parse(day) - Date.parse(previous.to) === 86_400_000
		)
			previous.to = day;
		else ranges.push({ from: day, to: day, reason });
	}
	return ranges.map(({ from, to, reason }) => {
		const dates = recordNoticeDates({ from, to }, locale, true);
		const when = `${from === to ? 'pour le' : 'pour la période'} ${dates}`;
		switch (reason) {
			case 'no_schedule_edition':
				return choose(
					locale,
					`Transit has no archived timetable for ${dates}.`,
					`Transit n’a pas d’horaire archivé ${when}.`,
				);
			case 'schedule_archive_unreadable':
				return choose(
					locale,
					`Transit couldn’t read its archived timetable for ${dates}.`,
					`Transit n’a pas pu lire son horaire archivé ${when}.`,
				);
			case 'no_raw_captures':
				return choose(
					locale,
					`Transit has no saved live readings for ${dates}.`,
					`Transit n’a aucun relevé en direct archivé ${when}.`,
				);
			case 'stretch_timing_missing':
				return choose(
					locale,
					`Transit has no stretch timing published yet for ${dates}.`,
					`Transit n’a pas encore de temps par tronçon publié ${when}.`,
				);
			default:
				return choose(
					locale,
					`Transit couldn’t verify readings for ${dates}.`,
					`Transit n’a pas pu vérifier les relevés ${when}.`,
				);
		}
	});
}

const pairId = (dir: number | null, from: string, to: string) => JSON.stringify([dir, from, to]);
const location = (stop: StopIndexEntry): Coordinate => [stop.lon, stop.lat];

const layerState: Record<RecordLayerState, MapRecordState> = {
	measured: 3,
	too_few_to_judge: 1,
	no_live_data: 2,
	not_measured: 0,
	no_frequent_periods: 0,
	unknown: 0,
};

/** Slice a street polyline proportionally across [startFraction, endFraction] in [0, 1]. */
export function slicePathFraction(
	points: readonly Coordinate[],
	startFraction: number,
	endFraction: number,
): Coordinate[] {
	if (points.length < 2) return [...points];
	const clampedStart = Math.max(0, Math.min(1, startFraction));
	const clampedEnd = Math.max(clampedStart, Math.min(1, endFraction));
	if (clampedStart <= 0 && clampedEnd >= 1) return [...points];
	const distances = [0];
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1]!;
		const b = points[i]!;
		const scale = Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180);
		distances.push(distances[i - 1]! + Math.hypot((b[0] - a[0]) * scale, b[1] - a[1]));
	}
	const total = distances.at(-1)!;
	if (total <= 0) return [points[0]!, points.at(-1)!];
	const targetStart = clampedStart * total;
	const targetEnd = clampedEnd * total;
	const pointAt = (target: number): Coordinate => {
		if (target <= 0) return points[0]!;
		if (target >= total) return points.at(-1)!;
		for (let i = 1; i < distances.length; i++) {
			if (distances[i]! >= target) {
				const span = distances[i]! - distances[i - 1]!;
				const t = span > 0 ? (target - distances[i - 1]!) / span : 0;
				const a = points[i - 1]!;
				const b = points[i]!;
				return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
			}
		}
		return points.at(-1)!;
	};
	const sliced: Coordinate[] = [pointAt(targetStart)];
	for (let i = 1; i < points.length - 1; i++) {
		if (distances[i]! > targetStart + 1e-12 && distances[i]! < targetEnd - 1e-12) {
			sliced.push(points[i]!);
		}
	}
	sliced.push(pointAt(targetEnd));
	return sliced;
}

export function recordLayerMarks(
	stops: readonly StopIndexEntry[],
	answer: RecordLayerAnswer,
	shapes?: { line: string; directions: readonly RouteDirection[] },
	paths?: CorridorIndex | null,
	filter?: { line?: string; lines?: readonly string[]; direction?: string },
): RecordMark[] {
	const byStop = new Map(
		stops.map((stop) => [stop.id, { ...stop, name: stopDisplayName(stop.name) }]),
	);
	const shapeBySection = new Map<string, unknown>();
	const shapeByPair = new Map<string, unknown>();
	for (const variant of shapes?.directions ?? []) {
		if (!variant.shape) continue;
		const ordered = variant.stops ?? [];
		for (let i = 1; i < ordered.length; i++) {
			const fromId = ordered[i - 1]!.id;
			const toId = ordered[i]!.id;
			const id = pairId(variant.dir, fromId, toId);
			if (!shapeBySection.has(id)) shapeBySection.set(id, variant.shape.coordinates);
			const anyDir = pairId(null, fromId, toId);
			if (!shapeByPair.has(anyDir)) shapeByPair.set(anyDir, variant.shape.coordinates);
		}
	}
	const marks: RecordMark[] = [];
	if (answer.measure === 'stretch_time_lost' || answer.measure === 'stretch_clear_run_speed') {
		const activeLine = filter?.line || undefined;
		const activeLines = activeLine
			? [activeLine]
			: filter?.lines?.length
				? filter.lines
				: undefined;
		const activeDir = filter?.direction ?? '';
		const activeDirNum = activeDir === '0' ? 0 : activeDir === '1' ? 1 : null;
		for (const [index, readingState] of answer.state.entries()) {
			const fromId = answer.from_stop[index]!;
			const toId = answer.to_stop[index]!;
			if (fromId === toId) continue;
			const from = byStop.get(fromId);
			const to = byStop.get(toId);
			const fromName = from?.name ?? fromId;
			const toName = to?.name ?? toId;
			const pieces = answer.pieces[index]!;
			const piece = answer.piece[index]!;
			const lengthM = answer.length_m[index]!;
			const fromCoord: Coordinate = [answer.from_lon[index]!, answer.from_lat[index]!];
			const toCoord: Coordinate = [answer.to_lon[index]!, answer.to_lat[index]!];
			const section =
				shapes && (!activeLine || shapes.line === activeLine)
					? ((activeDirNum != null
							? shapeBySection.get(pairId(activeDirNum, fromId, toId))
							: undefined) ?? shapeByPair.get(pairId(null, fromId, toId)))
					: undefined;
			const basePath =
				corridorPath(paths, fromId, toId, activeLines, activeDir) ??
				(from && to ? shapeSection(section, location(from), location(to)) : undefined);
			const coordinates = basePath
				? pieces > 1
					? slicePathFraction(basePath, (piece - 1) / pieces, piece / pieces)
					: basePath
				: [fromCoord, toCoord];
			const clearRunSeconds = answer.clear_run_seconds[index]!;
			const medianSeconds = answer.median_seconds[index]!;
			const timeLostSeconds = answer.time_lost_seconds[index]!;
			const totalTimeLostSeconds = answer.total_time_lost_seconds[index]!;
			const clearRunSpeedKmh = answer.clear_run_speed_kmh[index]!;
			const typicalSpeedKmh =
				lengthM > 0 && medianSeconds != null && medianSeconds > 0
					? Math.round((lengthM * 3.6) / medianSeconds)
					: null;
			marks.push({
				id: JSON.stringify([fromId, toId, pieces, piece]),
				name: `${fromName} → ${toName}`,
				fromName,
				fromStop: fromId,
				toName,
				toStop: toId,
				...(activeLine ? { line: activeLine } : {}),
				...(activeDirNum != null ? { direction: activeDirNum } : {}),
				...(activeLines ? { lines: activeLines } : {}),
				...(!basePath && pieces === 1 ? { approximate: true } : {}),
				value: answer.value[index]!,
				sample: answer.passes[index]!,
				state: layerState[readingState],
				readingState,
				minimumSample: answer.minimum_sample,
				reference: clearRunSeconds,
				median: medianSeconds,
				clearRunSeconds,
				medianSeconds,
				timeLostSeconds,
				totalTimeLostSeconds,
				clearRunSpeedKmh,
				typicalSpeedKmh,
				lengthM,
				piece,
				pieces,
				geometry: {
					type: 'LineString',
					coordinates,
				},
			});
		}
		return marks;
	}
	for (const [index, readingState] of answer.state.entries()) {
		const line = answer.line[index]!;
		const direction = answer.direction[index]!;
		const reading = {
			line,
			direction,
			value: answer.value[index]!,
			sample: answer.sample[index]!,
			state: layerState[readingState],
			readingState,
			lowCoverage: answer.low_coverage[index]!,
			minimumSample: answer.minimum_sample,
		};
		if (answer.measure === 'excess_wait_time') {
			const stop = byStop.get(answer.stop[index]!);
			if (!stop) continue;
			marks.push({
				...reading,
				id: JSON.stringify([line, direction, stop.id]),
				name: stop.name,
				stop: stop.id,
				geometry: { type: 'Point', coordinates: location(stop) },
			});
			continue;
		}
		const from = byStop.get(answer.from_stop[index]!);
		const to = byStop.get(answer.to_stop[index]!);
		if (!from || !to || from.id === to.id) continue;
		const section =
			shapes?.line === line ? shapeBySection.get(pairId(direction, from.id, to.id)) : undefined;
		const coordinates =
			corridorPath(paths, from.id, to.id, [line], direction == null ? '' : String(direction)) ??
			shapeSection(section, location(from), location(to));
		marks.push({
			...reading,
			id: JSON.stringify([line, direction, from.id, to.id]),
			name: `${from.name} → ${to.name}`,
			fromName: from.name,
			fromStop: from.id,
			toName: to.name,
			toStop: to.id,
			reference: answer.clear_run_seconds[index]!,
			median: answer.median_run_seconds[index]!,
			...(!coordinates ? { approximate: true } : {}),
			geometry: {
				type: 'LineString',
				coordinates: coordinates ?? [location(from), location(to)],
			},
		});
	}
	return marks;
}

/**
 * The marks left out of a capped overview, as plain geometry: the map draws them thin and
 * neutral under the coloured worst, so the worst read against the rest of the network.
 */
export function recordUnderlay(
	marks: readonly RecordMark[],
	drawn: readonly RecordMark[],
): RecordUnderlay {
	const shown = new Set(drawn.map(({ id }) => id));
	return {
		type: 'FeatureCollection',
		features: marks
			.filter(({ id }) => !shown.has(id))
			.map(({ geometry }) => ({ type: 'Feature', geometry, properties: {} })),
	};
}

export type RecordUnderlay = {
	type: 'FeatureCollection';
	features: { type: 'Feature'; geometry: Geometry; properties: Record<string, never> }[];
};

/** Each stop gets one mark. The list keeps all the individual line and direction readings. */
export function highestWaitsByStop(marks: readonly RecordMark[]) {
	const byStop = new Map<string, RecordMark>();
	for (const mark of marks) {
		if (!mark.stop) continue;
		const previous = byStop.get(mark.stop);
		if (!previous || (mark.value ?? -Infinity) > (previous.value ?? -Infinity))
			byStop.set(mark.stop, mark);
	}
	return [...byStop.values()];
}

/** Rank the measured stop-line readings that represent each location on the map. */
export function overviewWaits(waitsByStop: readonly RecordMark[]) {
	return waitsByStop
		.filter((mark) => mark.state === 3 && mark.value !== null)
		.sort((a, b) => b.value! - a.value!)
		.slice(0, RECORD_OVERVIEW_LIMIT);
}

function shapeSection(path: unknown, from: Coordinate, to: Coordinate): Coordinate[] | undefined {
	if (!Array.isArray(path)) return undefined;
	const points = path.filter(
		(point): point is Coordinate =>
			Array.isArray(point) && point.length === 2 && point.every(Number.isFinite),
	);
	if (points.length < 2) return undefined;
	function nearest(point: Coordinate) {
		let result = { index: 0, offset: 0, point, distance: Infinity };
		for (let i = 0; i < points.length - 1; i++) {
			const a = points[i]!;
			const b = points[i + 1]!;
			const dx = b[0] - a[0];
			const dy = b[1] - a[1];
			const scale = Math.cos((point[1] * Math.PI) / 180) ** 2;
			const length = dx * dx * scale + dy * dy;
			const offset = length
				? Math.max(
						0,
						Math.min(1, ((point[0] - a[0]) * dx * scale + (point[1] - a[1]) * dy) / length),
					)
				: 0;
			const projected: Coordinate = [a[0] + dx * offset, a[1] + dy * offset];
			const distance = (point[0] - projected[0]) ** 2 * scale + (point[1] - projected[1]) ** 2;
			if (distance < result.distance) result = { index: i, offset, point: projected, distance };
		}
		return result;
	}
	const first = nearest(from);
	const last = nearest(to);
	// GTFS shapes travel in trip order. A mismatched or looped shape can fall back to a chord.
	if (first.index + first.offset >= last.index + last.offset) return undefined;
	return [first.point, ...points.slice(first.index + 1, last.index + 1), last.point];
}

type Reading = Pick<RecordMark, 'state' | 'sample' | 'value' | 'lines'>;
const absent: Reading = { state: 0, sample: null, value: null };

function readings(answer: MapRecordAnswer | null): Map<string, Reading> {
	const rows = new Map<string, Reading>();
	if (!answer) return rows;
	answer.state.forEach((state, i) => {
		const id =
			answer.measure === 'late'
				? answer.stop[i]!
				: pairId(answer.direction?.[i] ?? null, answer.from_stop[i]!, answer.to_stop[i]!);
		rows.set(id, {
			state,
			sample: answer.sample[i]!,
			value: answer.value[i]!,
			...(answer.measure === 'mean_time_lost' && answer.lines ? { lines: answer.lines[i] } : {}),
		});
	});
	return rows;
}

export function recordStops(
	stops: readonly StopIndexEntry[],
	answer: MapRecordAnswer | null,
	scheduleOnly: (stop: StopIndexEntry) => boolean,
): RecordMark[] {
	const rows = readings(answer);
	return stops.map((stop) => ({
		id: stop.id,
		stop: stop.id,
		name: stopDisplayName(stop.name),
		geometry: { type: 'Point', coordinates: location(stop) },
		...(rows.get(stop.id) ?? { ...absent, state: scheduleOnly(stop) ? 2 : 0 }),
	}));
}

export function recordCorridors(
	stops: readonly StopIndexEntry[],
	directions: readonly RouteDirection[],
	answer: MapRecordAnswer | null,
	direction: string,
	scheduleOnly: boolean,
	paths?: CorridorIndex | null,
	line?: string,
): RecordMark[] {
	const rows = readings(answer);
	const byId = new Map(
		stops.map((stop) => [stop.id, { ...stop, name: stopDisplayName(stop.name) }]),
	);
	const pairs = new Map<string, RecordMark>();
	// Network readings already apply the direction cut before pooling the stop pairs.
	const shapeDirection = answer?.measure === 'mean_time_lost' && !answer.direction ? '' : direction;
	function add(dir: number | null, fromId: string, toId: string, variant?: RouteDirection) {
		if (shapeDirection && String(dir) !== shapeDirection) return;
		const id = pairId(dir, fromId, toId);
		const from = byId.get(fromId);
		const to = byId.get(toId);
		if (!from || !to || fromId === toId || pairs.has(id)) return;
		const reading = rows.get(id);
		const lines = line ? [line] : reading?.lines;
		const section =
			corridorPath(paths, fromId, toId, lines, dir == null ? direction : String(dir)) ??
			shapeSection(variant?.shape?.coordinates, location(from), location(to));
		pairs.set(id, {
			id,
			name: `${from.name} → ${to.name}`,
			fromName: from.name,
			fromStop: from.id,
			toName: to.name,
			toStop: to.id,
			direction: dir,
			...(line ? { line, lines } : {}),
			...(!section ? { approximate: true } : {}),
			geometry: {
				type: 'LineString',
				coordinates: section ?? [location(from), location(to)],
			},
			...(reading ?? { ...absent, state: scheduleOnly ? 2 : 0 }),
		});
	}
	for (const variant of [...directions].sort(
		(a, b) => Number(Boolean(b.shape)) - Number(Boolean(a.shape)),
	)) {
		const ordered = variant.stops ?? [];
		for (let i = 1; i < ordered.length; i++)
			add(variant.dir, ordered[i - 1]!.id, ordered[i]!.id, variant);
	}
	if (answer?.measure === 'mean_time_lost') {
		answer.from_stop.forEach((from, i) =>
			add(answer.direction?.[i] ?? null, from, answer.to_stop[i]!),
		);
	}
	return [...pairs.values()].sort((a, b) => a.state - b.state);
}

export function recordFeatures(
	marks: readonly RecordMark[],
	colours: readonly string[],
	mode: RecordRampMode,
	mutedInk: string,
	overview?: ReadonlySet<string>,
): RecordFeatures {
	return {
		type: 'FeatureCollection',
		features: marks.map(({ id, geometry, state, value, direction, approximate }) => {
			const step = recordRampStep(state, value, mode);
			return {
				type: 'Feature',
				geometry,
				properties: {
					id,
					state,
					...(approximate ? { approximate: true } : {}),
					...(overview ? { overview: overview.has(id) } : {}),
					step,
					colour: step === null ? mutedInk : colours[step]!,
					offset: direction == null ? 0 : 3,
				},
			};
		}),
	};
}

/**
 * The phone and tablet foot bar's answer: the worst reading in view, for every Record layer.
 * `compact` is the narrowest bar, which drops "in view".
 */
export function recordPeekReading(
	layer: Exclude<RecordMapLayer, 'live'>,
	reading: string,
	locale: Locale,
	compact = false,
): string {
	const fr = locale === 'fr';
	const colon = fr ? ' : ' : ': ';
	const inView = compact ? '' : fr ? ' en vue' : ' in view';
	switch (layer) {
		case 'stops':
			return fr
				? `Pire arrêt${inView}${colon}${reading} en retard`
				: `Worst stop${inView}${colon}${reading} late`;
		case 'waits':
			return fr
				? `${compact ? 'Attente en plus' : 'Plus longue attente en plus'}${colon}${reading}`
				: `Longest extra wait${inView}${colon}${reading}`;
		case 'speed':
			return fr ? `Plus lent${inView}${colon}${reading}` : `Slowest${inView}${colon}${reading}`;
		default:
			return fr
				? `Pire${inView}${colon}${reading} perdues`
				: `Worst${inView}${colon}${reading} lost`;
	}
}
