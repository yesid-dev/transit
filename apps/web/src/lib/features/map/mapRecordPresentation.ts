import { directionHeadsigns } from '#lib/features/lines/directions.ts';
import { choose, lowCoverageLabel, notMeasuredLabel } from '#lib/features/record/recordText.ts';
import { intl } from '#lib/i18n/copy.ts';
import { localizeHref, type Locale } from '#lib/i18n/index.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import {
	FRAME_TIME_BANDS,
	frameHref,
	parseFrameDayType,
	parseFrameRouteType,
	parseFrameTimeBand,
	type parseFrameState,
} from '#lib/site/frameState.ts';
import { isReadingsLayer, isStretchLayer } from '#lib/site/mapFrame.ts';
import { mapRecordDuration, mapRecordReading, searchCount } from '#lib/site/presenter.ts';
import { stopDisplayName } from '#lib/site/transitDisplay.ts';
import type { RouteFile, StopIndexEntry } from '#lib/schemas/index.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import { recordLayerLabels, recordLayerListLabels } from './map.copy';
import { buildRecordHoverPeek, type RecordHoverPeek } from './mapHoverPeek';
import type { MapReportCamera } from './mapReportCamera';
import { recordMapSampleText, type RecordMapLayer, type RecordMark } from './recordMap';
import { MAP_RECORD_STATE, type MapRecordState } from './recordMapAnswer';
import { isMarkInCapturedView } from './recordMarkInView';

export type RecordPeriod = ReturnType<typeof parseFrameState>['period'];

export interface RecordPresentationDisplay {
	lineName: (
		id: string,
		name?: string | null,
	) => { readonly label: string; readonly number?: string | null };
	directionLabel: (
		direction: string | number | null | undefined,
		headsigns: Readonly<Record<number, string>>,
		lang: Locale,
		line?: string | null,
	) => string;
}

export interface MapRecordLookups {
	readonly routeNames: ReadonlyMap<string, string | null | undefined>;
	readonly stopCodes: ReadonlyMap<string, string>;
	readonly stopNames: ReadonlyMap<string, string>;
}

export interface MapRecordLinkContext {
	readonly layer: RecordMapLayer;
	readonly city: string;
	readonly period: RecordPeriod;
	readonly url: URL;
	readonly locale: Locale;
}

export interface MapRecordPresentationContext extends MapRecordLinkContext {
	readonly line: string;
	readonly display: RecordPresentationDisplay;
	readonly lookups?: MapRecordLookups;
	readonly stops?: readonly StopIndexEntry[];
	readonly routes?: readonly RouteIndexEntry[];
	readonly routeDirections?: ScheduleEdition['route_directions'];
	readonly route?: RouteFile | null;
}

export interface MapRecordAnswerSummary {
	readonly headline: string | null;
	readonly sentence: string;
}

export interface MapRecordRowPresentation {
	readonly code: string | undefined;
	readonly routePlate: boolean;
	readonly multiLineCount: number | undefined;
	readonly multiLineLabel: string | undefined;
	readonly name: string;
	readonly accessibleName: string | undefined;
	readonly href: string | undefined;
	readonly detail: string;
	readonly value: string;
}

export interface MapRecordDetailLine {
	readonly id: 'clear-run-speed' | 'typical-speed' | 'clean-pass' | 'typical-pass';
	readonly text: string;
}

export interface MapRecordServingLine {
	readonly id: string;
	readonly href: string;
	readonly label: string;
}

export interface MapRecordSelectionPresentation {
	readonly kindLabel: string;
	readonly name: string;
	readonly stopCode: string | null;
	readonly metricValue: string | null;
	readonly lineSubtitle: string | null;
	readonly statusLine: string;
	readonly sampleText: string | null;
	readonly approximateNote: string | null;
	readonly detailLines: readonly MapRecordDetailLine[];
	readonly recordLink: { readonly href: string; readonly label: string } | null;
	readonly stopLink: { readonly href: string; readonly label: string } | null;
	readonly servingLines: readonly MapRecordServingLine[];
}

export interface MapRecordPresentation {
	readonly listLabel: string;
	readonly methodNote: string | null;
	shownCount(value: number): string;
	stateLabel(mark: Pick<RecordMark, 'state' | 'readingState'>): string;
	measuredLine(mark: Pick<RecordMark, 'line' | 'lines'>): string | undefined;
	readingDirection(mark: Pick<RecordMark, 'line' | 'direction'>): string;
	requiredSample(mark: Pick<RecordMark, 'sample' | 'minimumSample'>): string;
	rowDetail(mark: RecordMark): string;
	readingName(mark: RecordMark): string | undefined;
	corridorReading(mark: RecordMark): string;
	recordLink(id: string, dir?: number | null, page?: 'stop' | 'lines'): string;
	rowLink(mark: RecordMark): string | undefined;
	selectionRecordHref(selected: RecordMark | null): string | undefined;
	sampleText(selected: RecordMark | null): string | null;
	speedText(kmh: number): string;
	valueText(value: number): string | null;
	answer(leader: RecordMark | undefined): MapRecordAnswerSummary;
	row(mark: RecordMark): MapRecordRowPresentation;
	hoverPeek(mark: RecordMark): RecordHoverPeek | null;
	selection(selected: RecordMark | null): MapRecordSelectionPresentation | null;
}

export function indexMapRecordLookups(
	stops: readonly StopIndexEntry[],
	routes: readonly RouteIndexEntry[],
): MapRecordLookups {
	return {
		routeNames: new Map(routes.map((route) => [route.id, route.long])),
		stopCodes: new Map(stops.map((stop) => [stop.id, stop.code ?? stop.id])),
		stopNames: new Map(stops.map(({ id, name }) => [id, name])),
	};
}

export function isPointRecordLayer(layer: RecordMapLayer): boolean {
	return layer === 'stops' || layer === 'waits';
}

export function compareRecordMarks(
	a: Pick<RecordMark, 'value'>,
	b: Pick<RecordMark, 'value'>,
	speedLayer: boolean,
): number {
	if (a.value == null && b.value == null) return 0;
	if (a.value == null) return 1;
	if (b.value == null) return -1;
	return speedLayer ? a.value - b.value : b.value - a.value;
}

export function listMarksInView(
	marks: readonly RecordMark[],
	camera: MapReportCamera | null | undefined,
	layer: RecordMapLayer,
): RecordMark[] {
	const speedLayer = layer === 'speed';
	const byValue = (a: RecordMark, b: RecordMark) => compareRecordMarks(a, b, speedLayer);
	if (!camera) return isReadingsLayer(layer) ? [...marks].sort(byValue) : [];
	return marks.filter((mark) => isMarkInCapturedView(camera, mark.geometry)).sort(byValue);
}

export function findLeaderMark(listed: readonly RecordMark[]): RecordMark | undefined {
	return listed.find((mark) => mark.state === MAP_RECORD_STATE.measured && mark.value !== null);
}

export function searchRecordMarks(
	marks: readonly RecordMark[],
	query: string,
	locale: Locale,
	limit = 12,
): RecordMark[] {
	const searchQuery = stopDisplayName(query.trim()).toLocaleLowerCase(locale);
	if (!searchQuery) return [];
	return marks
		.filter(({ name, stop }) =>
			`${name} ${stop ?? ''}`.toLocaleLowerCase(locale).includes(searchQuery),
		)
		.slice(0, limit);
}

export function stateLabel(
	mark: Pick<RecordMark, 'state' | 'readingState'>,
	locale: Locale,
): string {
	if (mark.readingState === 'no_frequent_periods') {
		return choose(locale, 'Infrequent', 'Peu fréquent');
	}
	if (mark.readingState === 'unknown') {
		return choose(locale, 'Unknown', 'Inconnu');
	}
	const labels: Record<MapRecordState, string> = {
		[MAP_RECORD_STATE.notMeasured]: notMeasuredLabel[locale],
		[MAP_RECORD_STATE.tooFew]: choose(locale, 'Too few to judge', 'Trop peu pour juger'),
		[MAP_RECORD_STATE.noLiveData]: choose(locale, 'No live data', 'Aucune donnée en direct'),
		[MAP_RECORD_STATE.measured]: choose(locale, 'Measured', 'Mesuré'),
	};
	return labels[mark.state];
}

export function measuredLine(
	mark: Pick<RecordMark, 'line' | 'lines'>,
	layer: RecordMapLayer,
	line: string,
): string | undefined {
	return (
		mark.line ??
		(layer === 'stops' ? undefined : line || (mark.lines?.length === 1 ? mark.lines[0] : undefined))
	);
}

export function requiredSample(
	mark: Pick<RecordMark, 'sample' | 'minimumSample'>,
	layer: RecordMapLayer,
	locale: Locale,
): string {
	if (mark.sample == null || mark.minimumSample == null) return '';
	const observed = searchCount(mark.sample, locale);
	const required = searchCount(mark.minimumSample, locale);
	if (layer === 'waits') {
		return choose(
			locale,
			`${observed} of ${required} intervals needed`,
			`${observed} intervalles sur ${required} requis`,
		);
	}
	if (isStretchLayer(layer)) {
		return choose(
			locale,
			`${observed} of ${required} passes needed`,
			`${observed} passages sur ${required} requis`,
		);
	}
	return choose(
		locale,
		`${observed} of ${required} runs needed`,
		`${observed} parcours sur ${required} requis`,
	);
}

export function speedText(kmh: number, locale: Locale): string {
	return `${intl.number(locale, { maximumFractionDigits: 0 }).format(Math.round(kmh))}\u00a0km/h`;
}

export function valueText(value: number, layer: RecordMapLayer, locale: Locale): string | null {
	if (layer === 'speed') return speedText(value, locale);
	if (isReadingsLayer(layer)) return mapRecordDuration(value, locale);
	return mapRecordReading(value, layer === 'stops', locale);
}

export function recordLink(
	context: MapRecordLinkContext,
	id: string,
	dir?: number | null,
	page: 'stop' | 'lines' = isPointRecordLayer(context.layer) ? 'stop' : 'lines',
): string {
	const target = new URL(
		localizeHref(`/${page}/${encodeURIComponent(id)}`, context.locale, context.city),
		context.url,
	);
	if (page === 'lines' && dir != null) target.searchParams.set('direction', String(dir));
	const params = context.url.searchParams;
	const day_type =
		parseFrameDayType(params.get('day_type')) ?? parseFrameDayType(params.get('dayType'));
	const mapTime = params.get('timeOfDay');
	const time_band = parseFrameTimeBand(params) ?? FRAME_TIME_BANDS.find((band) => band === mapTime);
	const route_type =
		page === 'stop'
			? (parseFrameRouteType(params.get('route_type')) ??
				parseFrameRouteType(params.get('vehicleType')))
			: undefined;
	return frameHref(target, {
		mode: 'record',
		period: context.period,
		...(day_type ? { day_type } : {}),
		...(time_band ? { time_band } : {}),
		...(route_type !== undefined ? { route_type } : {}),
	});
}

export function recordMethodNote(layer: RecordMapLayer, locale: Locale): string | null {
	if (!isReadingsLayer(layer)) return null;
	if (layer === 'waits') {
		return choose(
			locale,
			'How much longer riders wait than scheduled during frequent service. A negative reading means a shorter wait.',
			'Attente en plus par rapport à l’horaire en service fréquent. Une valeur négative indique une attente plus courte.',
		);
	}
	if (layer === 'speed') {
		return choose(
			locale,
			'How fast vehicles move on this stretch when nothing holds them up. Time stopped is not counted. Needs at least 20 observed passes.',
			'Vitesse des véhicules sur ce tronçon quand rien ne les retient. Le temps d’arrêt n’est pas compté. Il faut au moins 20 passages observés.',
		);
	}
	return choose(
		locale,
		'Extra time a typical pass takes on this stretch, compared with the fastest 10% of passes. Needs at least 20 observed passes.',
		'Temps supplémentaire d’un passage typique sur ce tronçon, par rapport aux 10\u00a0% de passages les plus rapides. Il faut au moins 20 passages observés.',
	);
}

export function createMapRecordPresentation(
	context: MapRecordPresentationContext,
): MapRecordPresentation {
	const { layer, line, city, period, url, locale, display, routeDirections, route } = context;
	const { routeNames, stopCodes, stopNames } =
		context.lookups ?? indexMapRecordLookups(context.stops ?? [], context.routes ?? []);

	const stopLayer = layer === 'stops';
	const waitLayer = layer === 'waits';
	const speedLayer = layer === 'speed';
	const stretchLayer = isStretchLayer(layer);
	const pointLayer = stopLayer || waitLayer;
	const corridorLayer = layer === 'corridors' || stretchLayer;
	const network = corridorLayer && !line;

	const tr = (en: string, fr: string) => choose(locale, en, fr);
	const shownCount = (value: number) => searchCount(value, locale);
	const sampleLabel = (value: number) => shownCount(value) + ' ' + tr('stop arrivals', 'passages');

	const linkContext: MapRecordLinkContext = { layer, city, period, url, locale };
	const getStateLabel = (mark: Pick<RecordMark, 'state' | 'readingState'>) =>
		stateLabel(mark, locale);
	const getMeasuredLine = (mark: Pick<RecordMark, 'line' | 'lines'>) =>
		measuredLine(mark, layer, line);
	const getRequiredSample = (mark: Pick<RecordMark, 'sample' | 'minimumSample'>) =>
		requiredSample(mark, layer, locale);
	const getSpeedText = (kmh: number) => speedText(kmh, locale);
	const getValueText = (value: number) => valueText(value, layer, locale);
	const getRecordLink = (
		id: string,
		dir?: number | null,
		page: 'stop' | 'lines' = pointLayer ? 'stop' : 'lines',
	) => recordLink(linkContext, id, dir, page);

	function readingDirection(mark: Pick<RecordMark, 'line' | 'direction'>): string {
		if (!mark.line) return '';
		const scheduled = routeDirections?.[mark.line] ?? [];
		// The open line's own route file names its directions before the schedule does.
		const own = mark.line === line ? (route?.directions ?? []) : [];
		const signs = {
			...directionHeadsigns([...own, ...scheduled], stopNames),
			...directionHeadsigns(own.filter((direction) => direction.headsign?.trim())),
		};
		return display.directionLabel(mark.direction, signs, locale, mark.line);
	}

	function rowDetail(mark: RecordMark): string {
		if (stopLayer && mark.sample !== null) return sampleLabel(mark.sample);
		const towards = readingDirection(mark);
		// One phrase for a stretch: where it ends, then the way the line runs.
		const place = [
			mark.toName ? tr('to', 'à') + ' ' + mark.toName : '',
			towards && mark.toName
				? towards.charAt(0).toLocaleLowerCase(locale) + towards.slice(1)
				: towards,
		]
			.filter(Boolean)
			.join(', ');
		const piece =
			mark.pieces && mark.pieces > 1 && mark.piece
				? tr(`part ${mark.piece}/${mark.pieces}`, `tronçon ${mark.piece}/${mark.pieces}`)
				: '';
		const missingSample = mark.readingState === 'too_few_to_judge' ? getRequiredSample(mark) : '';
		return [place, piece, missingSample].filter(Boolean).join(' · ');
	}

	function readingName(mark: RecordMark): string | undefined {
		if (!mark.line) return undefined;
		const id = display.lineName(mark.line, routeNames.get(mark.line)).number ?? mark.line;
		const place = mark.toName
			? tr(`${mark.fromName} to ${mark.toName}`, `${mark.fromName} à ${mark.toName}`)
			: mark.name;
		return [place, tr(`line ${id}`, `ligne ${id}`), readingDirection(mark)]
			.filter(Boolean)
			.join(' · ');
	}

	function corridorReading(mark: RecordMark): string {
		const id = getMeasuredLine(mark);
		const names = tr(`${mark.fromName} to ${mark.toName}`, `de ${mark.fromName} à ${mark.toName}`);
		return id
			? tr(
					`line ${display.lineName(id).number ?? id}, ${names}`,
					`ligne ${display.lineName(id).number ?? id}, ${names}`,
				)
			: names;
	}

	/** A stretch shared by several lines links to the stop where it starts, like its neighbours. */
	function rowLink(mark: RecordMark): string | undefined {
		const lineId = getMeasuredLine(mark);
		if (pointLayer) return mark.stop ? getRecordLink(mark.stop) : undefined;
		if (lineId) return getRecordLink(lineId, mark.direction);
		return mark.fromStop ? getRecordLink(mark.fromStop, null, 'stop') : undefined;
	}

	function selectionRecordHref(selected: RecordMark | null): string | undefined {
		if (!selected) return undefined;
		if (pointLayer) return selected.stop ? getRecordLink(selected.stop) : undefined;
		const targetLine = selected.line ?? line;
		return targetLine ? getRecordLink(targetLine, selected.direction) : undefined;
	}

	function sampleText(selected: RecordMark | null): string | null {
		if (!selected) return null;
		if (!selected.readingState) return recordMapSampleText(selected, stopLayer, locale);
		if (selected.readingState === 'too_few_to_judge') return getRequiredSample(selected);
		const unit = waitLayer
			? tr('observed intervals', 'intervalles observés')
			: stretchLayer
				? tr('observed passes', 'passages observés')
				: tr('observed runs', 'parcours observés');
		const reading = `${shownCount(selected.sample ?? 0)} ${unit}`;
		return selected.lowCoverage ? `${lowCoverageLabel[locale]} · ${reading}` : reading;
	}

	function answer(leader: RecordMark | undefined): MapRecordAnswerSummary {
		const headline = leader?.value == null ? null : getValueText(leader.value);
		if (!leader) return { headline, sentence: '' };
		if (stopLayer) {
			const leaderStop = leader.stop ? (stopCodes.get(leader.stop) ?? leader.stop) : null;
			return {
				headline,
				sentence: tr(
					`is the highest late share of recorded stop arrivals in view, at stop ${leaderStop}, ${leader.name}.`,
					`est la part de passages enregistrés en retard la plus élevée en vue, à l’arrêt ${leaderStop}, ${leader.name}.`,
				),
			};
		}
		if (waitLayer) {
			const id = leader.line ? (display.lineName(leader.line).number ?? leader.line) : null;
			return {
				headline,
				sentence: id
					? tr(
							`is the longest extra wait in view: line ${id} at ${leader.name}.`,
							`est la plus longue attente en plus en vue\u00a0: ligne ${id} à ${leader.name}.`,
						)
					: tr(
							`is the longest extra wait in view: at ${leader.name}.`,
							`est la plus longue attente en plus en vue\u00a0: à ${leader.name}.`,
						),
			};
		}
		if (speedLayer) {
			return {
				headline,
				sentence: tr(
					`is the slowest speed in view: ${corridorReading(leader)}.`,
					`est la vitesse la plus lente en vue\u00a0: ${corridorReading(leader)}.`,
				),
			};
		}
		return {
			headline,
			sentence:
				layer === 'clear-run'
					? tr(
							`is the most traffic delay in view: ${corridorReading(leader)}.`,
							`est le plus grand ralentissement en vue\u00a0: ${corridorReading(leader)}.`,
						)
					: tr(
							`is the most time lost between two stops in view: ${corridorReading(leader)}.`,
							`est le plus grand temps perdu entre deux arrêts en vue\u00a0: ${corridorReading(leader)}.`,
						),
		};
	}

	function row(mark: RecordMark): MapRecordRowPresentation {
		const lineId = getMeasuredLine(mark);
		const sharedLines =
			!lineId && !stopLayer && mark.lines && mark.lines.length > 1 ? mark.lines : undefined;
		const sharedNames = sharedLines
			?.map((id) => display.lineName(id, routeNames.get(id)).number ?? id)
			.join(', ');
		return {
			code: lineId
				? (display.lineName(lineId, routeNames.get(lineId)).number ?? lineId)
				: stopLayer
					? stopCodes.get(mark.stop ?? '')
					: undefined,
			routePlate: Boolean(lineId),
			multiLineCount: sharedLines?.length,
			multiLineLabel: sharedLines
				? tr(
						`${sharedLines.length} lines: ${sharedNames}`,
						`${sharedLines.length} lignes\u00a0: ${sharedNames}`,
					)
				: undefined,
			name: pointLayer ? mark.name : (mark.fromName ?? mark.name),
			accessibleName: readingName(mark),
			href: rowLink(mark),
			detail: rowDetail(mark),
			value: mark.value !== null ? (getValueText(mark.value) ?? '') : getStateLabel(mark),
		};
	}

	function hoverPeek(mark: RecordMark): RecordHoverPeek | null {
		if (layer === 'live') return null;
		const lineId = getMeasuredLine(mark);
		const lineNumber = lineId
			? (display.lineName(lineId, routeNames.get(lineId)).number ?? lineId)
			: null;
		const lineBadge = lineNumber
			? tr(`Line ${lineNumber}`, `Ligne ${lineNumber}`)
			: !pointLayer && mark.lines && mark.lines.length > 1
				? tr(`${mark.lines.length} lines`, `${mark.lines.length} lignes`)
				: null;
		const stopCode = mark.stop ? (stopCodes.get(mark.stop) ?? mark.stop) : null;
		const directionText = readingDirection(mark) || null;
		const href = rowLink(mark);
		const actionLabel =
			pointLayer || !lineId
				? tr('Stop Record', 'Bilan de l’arrêt')
				: tr('Line Record', 'Bilan de la ligne');
		const servingLines: MapRecordServingLine[] =
			network && mark.lines && mark.lines.length > 1
				? mark.lines.map((id) => ({
						id,
						href: getRecordLink(id, null, 'lines'),
						label: display.lineName(id, routeNames.get(id)).label,
					}))
				: [];
		return buildRecordHoverPeek(mark, {
			layer,
			locale,
			stateLabel: getStateLabel(mark),
			stopCode,
			lineBadge,
			directionLabel: directionText,
			action: href ? { href, label: actionLabel } : null,
			servingLines,
		});
	}

	function selection(selected: RecordMark | null): MapRecordSelectionPresentation | null {
		if (!selected) return null;
		const detailLines: MapRecordDetailLine[] = [];
		if (selected.clearRunSpeedKmh != null) {
			detailLines.push({
				id: 'clear-run-speed',
				text: `${tr('Clean speed', 'Vitesse libre')} · ${getSpeedText(selected.clearRunSpeedKmh)}`,
			});
		}
		if (selected.typicalSpeedKmh != null) {
			detailLines.push({
				id: 'typical-speed',
				text: `${tr('Run speed', 'Vitesse réelle')} · ${getSpeedText(selected.typicalSpeedKmh)}`,
			});
		}
		if (selected.reference != null && selected.median != null) {
			detailLines.push({
				id: 'clean-pass',
				text: `${tr('Clean pass', 'Passage fluide')} · ${mapRecordDuration(selected.reference, locale)}`,
			});
			detailLines.push({
				id: 'typical-pass',
				text: `${tr('Typical pass', 'Passage typique')} · ${mapRecordDuration(selected.median, locale)}`,
			});
		}
		const href = selectionRecordHref(selected);
		const servingLines: MapRecordServingLine[] =
			network && selected.lines?.length
				? selected.lines.map((id) => ({
						id,
						href: getRecordLink(id, null, 'lines'),
						label: display.lineName(id, routeNames.get(id)).label,
					}))
				: [];
		const stopId = pointLayer ? selected.stop : selected.fromStop;
		const stopCode = stopId ? (stopCodes.get(stopId) ?? stopId) : null;
		const stopLink =
			!pointLayer && selected.fromStop
				? {
						href: getRecordLink(selected.fromStop, null, 'stop'),
						label: selected.fromName
							? tr(`Stop Record · ${selected.fromName}`, `Bilan de l’arrêt · ${selected.fromName}`)
							: tr('Stop Record', 'Bilan de l’arrêt'),
					}
				: null;
		return {
			kindLabel: layer === 'live' ? '' : recordLayerLabels[locale][layer],
			name: selected.name,
			stopCode: pointLayer ? stopCode : null,
			metricValue: selected.value !== null ? getValueText(selected.value) : null,
			lineSubtitle: selected.line
				? `${display.lineName(selected.line, routeNames.get(selected.line)).label}${readingDirection(selected) ? ` · ${readingDirection(selected)}` : ''}`
				: null,
			statusLine: `${getStateLabel(selected)}${selected.value !== null ? ` · ${getValueText(selected.value)}` : ''}`,
			sampleText: sampleText(selected),
			approximateNote: selected.approximate
				? tr('Shown straight between stops', 'Tracé direct entre les arrêts')
				: null,
			detailLines,
			recordLink: href
				? {
						href,
						label: pointLayer
							? tr('Stop Record', 'Bilan de l’arrêt')
							: tr('Line Record', 'Bilan de la ligne'),
					}
				: null,
			stopLink,
			servingLines,
		};
	}

	return {
		listLabel: layer === 'live' ? '' : recordLayerListLabels[locale][layer],
		methodNote: recordMethodNote(layer, locale),
		shownCount,
		stateLabel: getStateLabel,
		measuredLine: getMeasuredLine,
		readingDirection,
		requiredSample: getRequiredSample,
		rowDetail,
		readingName,
		corridorReading,
		recordLink: getRecordLink,
		rowLink,
		selectionRecordHref,
		sampleText,
		speedText: getSpeedText,
		valueText: getValueText,
		answer,
		row,
		hoverPeek,
		selection,
	};
}
