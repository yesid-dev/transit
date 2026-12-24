import { directionLabel } from '#lib/site/presenter.ts';
import type { StopIndexEntry } from '#lib/schemas/index.ts';
import { RouteFileSchema } from '#lib/schemas/route.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';
import { describe, expect, it } from 'vitest';
import {
	compareRecordMarks,
	createMapRecordPresentation,
	findLeaderMark,
	indexMapRecordLookups,
	listMarksInView,
	measuredLine,
	recordLink,
	recordMethodNote,
	requiredSample,
	searchRecordMarks,
	speedText,
	stateLabel,
	valueText,
	type MapRecordPresentationContext,
	type RecordPresentationDisplay,
} from './mapRecordPresentation';
import type { MapReportCamera } from './mapReportCamera';
import type { RecordMapLayer, RecordMark } from './recordMap';

const STOPS: StopIndexEntry[] = [
	{ id: 's1', code: '51001', name: 'Berri / Sainte-Catherine', lon: -73.56, lat: 45.515 },
	{ id: 's2', code: '51002', name: 'Saint-Laurent / Sherbrooke', lon: -73.57, lat: 45.512 },
	{ id: 's3', name: 'L’Acadie / Beaumont', lon: -73.62, lat: 45.525 },
];

const ROUTES: RouteIndexEntry[] = [
	{ id: 'r24', short: '24', long: 'Sherbrooke', type: 3 },
	{ id: 'r55', short: '55', long: 'Boulevard Saint-Laurent', type: 3 },
	{ id: 'r80', short: '80', long: 'Avenue du Parc', type: 3 },
];

const ROUTE_DIRECTIONS = {
	r24: [
		{
			dir: 0,
			headsign: 'Ouest',
			stops: [
				{ id: 's1', seq: 1 },
				{ id: 's2', seq: 2 },
			],
		},
		{
			dir: 1,
			headsign: '',
			stops: [
				{ id: 's2', seq: 1 },
				{ id: 's3', seq: 2 },
			],
		},
	],
	r55: [
		{
			dir: 0,
			headsign: 'Nord',
			stops: [
				{ id: 's1', seq: 1 },
				{ id: 's2', seq: 2 },
			],
		},
	],
};

const DISPLAY: RecordPresentationDisplay = {
	lineName: (id, name) => {
		const route = ROUTES.find((item) => item.id === id);
		const number = route?.short ?? null;
		const longName = name ?? route?.long ?? null;
		return {
			number,
			label: number && longName ? `${number} ${longName}` : (number ?? id),
		};
	},
	directionLabel: (direction, headsigns, locale) => directionLabel(direction, headsigns, locale),
};

const BASE_PERIOD = { from: '2026-11-10', to: '2026-11-16', preset: '7-days' as const };
const BASE_URL = new URL('https://transit.example/mtl/map?mapLayer=corridors');

function makeContext(
	overrides: Partial<MapRecordPresentationContext> = {},
): MapRecordPresentationContext {
	return {
		layer: 'corridors',
		line: '',
		city: 'mtl',
		period: BASE_PERIOD,
		url: BASE_URL,
		locale: 'en',
		display: DISPLAY,
		stops: STOPS,
		routes: ROUTES,
		routeDirections: ROUTE_DIRECTIONS,
		route: null,
		...overrides,
	};
}

function makeMark(overrides: Partial<RecordMark> = {}): RecordMark {
	return {
		id: 'mark-1',
		name: 'Berri / Sainte-Catherine → Saint-Laurent / Sherbrooke',
		fromName: 'Berri / Sainte-Catherine',
		fromStop: 's1',
		toName: 'Saint-Laurent / Sherbrooke',
		toStop: 's2',
		value: 90,
		sample: 42,
		state: 3,
		geometry: {
			type: 'LineString',
			coordinates: [
				[-73.56, 45.515],
				[-73.57, 45.512],
			],
		},
		...overrides,
	};
}

const CAMERA: MapReportCamera = {
	center: [-73.565, 45.513],
	zoom: 13,
	bearing: 0,
	pitch: 0,
	width: 1000,
	height: 800,
	bbox: { west: -73.58, south: 45.5, east: -73.55, north: 45.52 },
	project: ([lon, lat]) => ({
		x: lon >= -73.58 && lon <= -73.55 ? 400 : 1400,
		y: lat >= 45.5 && lat <= 45.52 ? 400 : 1200,
	}),
};

describe('stateLabel and absence/sample states', () => {
	it.each([
		['en', { state: 0 as const }, 'Not measured'],
		['fr', { state: 0 as const }, 'Non mesuré'],
		['en', { state: 1 as const }, 'Too few to judge'],
		['fr', { state: 1 as const }, 'Trop peu pour juger'],
		['en', { state: 2 as const }, 'No live data'],
		['fr', { state: 2 as const }, 'Aucune donnée en direct'],
		['en', { state: 3 as const }, 'Measured'],
		['fr', { state: 3 as const }, 'Mesuré'],
		['en', { state: 0 as const, readingState: 'no_frequent_periods' as const }, 'Infrequent'],
		['fr', { state: 0 as const, readingState: 'no_frequent_periods' as const }, 'Peu fréquent'],
		['en', { state: 0 as const, readingState: 'unknown' as const }, 'Unknown'],
		['fr', { state: 0 as const, readingState: 'unknown' as const }, 'Inconnu'],
	] as const)('formats stateLabel (%s) for %o', (locale, mark, expected) => {
		expect(stateLabel(mark, locale)).toBe(expected);
	});

	it('formats requiredSample thresholds for waits, stretches, corridors, and missing bounds in EN and FR', () => {
		expect(requiredSample({ sample: 8, minimumSample: 20 }, 'waits', 'en')).toBe(
			'8 of 20 intervals needed',
		);
		expect(requiredSample({ sample: 8, minimumSample: 20 }, 'waits', 'fr')).toBe(
			'8 intervalles sur 20 requis',
		);
		expect(requiredSample({ sample: 12, minimumSample: 20 }, 'clear-run', 'en')).toBe(
			'12 of 20 passes needed',
		);
		expect(requiredSample({ sample: 12, minimumSample: 20 }, 'speed', 'fr')).toBe(
			'12 passages sur 20 requis',
		);
		expect(requiredSample({ sample: 5, minimumSample: 15 }, 'corridors', 'en')).toBe(
			'5 of 15 runs needed',
		);
		expect(requiredSample({ sample: 5, minimumSample: 15 }, 'corridors', 'fr')).toBe(
			'5 parcours sur 15 requis',
		);
		expect(requiredSample({ sample: null, minimumSample: 20 }, 'waits', 'en')).toBe('');
		expect(requiredSample({ sample: 5, minimumSample: undefined }, 'waits', 'en')).toBe('');
	});

	it('formats selected sampleText across reading states, low coverage, and legacy marks', () => {
		const waitsEn = createMapRecordPresentation(makeContext({ layer: 'waits', locale: 'en' }));
		const waitsFr = createMapRecordPresentation(makeContext({ layer: 'waits', locale: 'fr' }));
		const speedEn = createMapRecordPresentation(makeContext({ layer: 'speed', locale: 'en' }));
		const corridorsFr = createMapRecordPresentation(
			makeContext({ layer: 'corridors', locale: 'fr' }),
		);
		const stopsEn = createMapRecordPresentation(makeContext({ layer: 'stops', locale: 'en' }));

		expect(waitsEn.sampleText(null)).toBeNull();
		expect(
			waitsEn.sampleText(
				makeMark({ readingState: 'too_few_to_judge', sample: 6, minimumSample: 20 }),
			),
		).toBe('6 of 20 intervals needed');
		expect(
			waitsEn.sampleText(makeMark({ readingState: 'measured', sample: 34, lowCoverage: true })),
		).toBe('Low coverage · 34 observed intervals');
		expect(
			waitsFr.sampleText(makeMark({ readingState: 'measured', sample: 34, lowCoverage: true })),
		).toBe('Faible couverture · 34 intervalles observés');
		expect(
			speedEn.sampleText(makeMark({ readingState: 'measured', sample: 25, lowCoverage: false })),
		).toBe('25 observed passes');
		expect(
			corridorsFr.sampleText(
				makeMark({ readingState: 'measured', sample: 18, lowCoverage: false }),
			),
		).toBe('18 parcours observés');
		expect(stopsEn.sampleText(makeMark({ state: 0, sample: 0, readingState: undefined }))).toBe(
			'No classified stop arrivals',
		);
		expect(stopsEn.sampleText(makeMark({ state: 3, sample: 120, readingState: undefined }))).toBe(
			'120 classified stop arrivals',
		);
	});
});

describe('measuredLine, speedText, valueText, and method notes', () => {
	it('resolves measuredLine across stops, single-line corridors, route-scoped corridors, and shared stretches', () => {
		expect(measuredLine({ line: 'r24' }, 'corridors', '')).toBe('r24');
		expect(measuredLine({ line: undefined, lines: ['r55'] }, 'corridors', '')).toBe('r55');
		expect(
			measuredLine({ line: undefined, lines: ['r24', 'r55'] }, 'corridors', ''),
		).toBeUndefined();
		expect(measuredLine({ line: undefined, lines: ['r24', 'r55'] }, 'corridors', 'r80')).toBe(
			'r80',
		);
		expect(measuredLine({ line: undefined, lines: ['r24'] }, 'stops', 'r80')).toBeUndefined();
		expect(measuredLine({ line: 'r24' }, 'stops', '')).toBe('r24');
		expect(measuredLine({ line: undefined }, 'waits', 'r24')).toBe('r24');
	});

	it('formats speedText and valueText for all five record layers in EN and FR', () => {
		expect(speedText(18.6, 'en')).toBe('19\u00a0km/h');
		expect(speedText(18.6, 'fr')).toBe('19\u00a0km/h');

		expect(valueText(18.4, 'speed', 'en')).toBe('18\u00a0km/h');
		expect(valueText(45, 'clear-run', 'en')).toBe('45\u00a0s');
		expect(valueText(90, 'clear-run', 'en')).toBe('1.5 min');
		expect(valueText(90, 'clear-run', 'fr')).toBe('1,5 min');
		expect(valueText(30, 'waits', 'fr')).toBe('30\u00a0s');
		expect(valueText(120, 'corridors', 'en')).toBe('2.0 min');
		expect(valueText(245, 'stops', 'en')).toBe('24.5%');
		expect(valueText(245, 'stops', 'fr')).toBe('24,5\u00a0%');
	});

	it('returns method notes only for readings layers in EN and FR', () => {
		expect(recordMethodNote('stops', 'en')).toBeNull();
		expect(recordMethodNote('corridors', 'en')).toBeNull();
		expect(recordMethodNote('live', 'en')).toBeNull();
		expect(recordMethodNote('waits', 'en')).toContain('longer riders wait');
		expect(recordMethodNote('waits', 'fr')).toContain('Attente en plus');
		expect(recordMethodNote('speed', 'en')).toContain('How fast vehicles move');
		expect(recordMethodNote('speed', 'fr')).toContain('Vitesse des véhicules');
		expect(recordMethodNote('clear-run', 'en')).toContain('fastest 10% of passes');
		expect(recordMethodNote('clear-run', 'fr')).toContain('10\u00a0% de passages les plus rapides');
	});
});

describe('ranking, camera filtering, leader selection, and mark search', () => {
	it('sorts marks by severity, placing null values last and reversing for speed', () => {
		const slow = makeMark({ id: 'slow', value: 11 });
		const fast = makeMark({ id: 'fast', value: 28 });
		const missing = makeMark({ id: 'missing', value: null, state: 1 });

		expect(
			[fast, missing, slow].sort((a, b) => compareRecordMarks(a, b, false)).map((m) => m.id),
		).toEqual(['fast', 'slow', 'missing']);
		expect(
			[fast, missing, slow].sort((a, b) => compareRecordMarks(a, b, true)).map((m) => m.id),
		).toEqual(['slow', 'fast', 'missing']);
		expect(compareRecordMarks(missing, missing, false)).toBe(0);
	});

	it('filters visible marks with camera and handles no-camera mode per layer', () => {
		const inside = makeMark({
			id: 'in',
			value: 50,
			geometry: { type: 'Point', coordinates: [-73.56, 45.515] },
		});
		const outside = makeMark({
			id: 'out',
			value: 200,
			geometry: { type: 'Point', coordinates: [-73.7, 45.6] },
		});

		expect(listMarksInView([inside, outside], null, 'stops')).toEqual([]);
		expect(listMarksInView([inside, outside], null, 'corridors')).toEqual([]);
		expect(listMarksInView([inside, outside], null, 'waits').map((m) => m.id)).toEqual([
			'out',
			'in',
		]);
		expect(listMarksInView([inside, outside], null, 'speed').map((m) => m.id)).toEqual([
			'in',
			'out',
		]);
		expect(listMarksInView([inside, outside], CAMERA, 'stops').map((m) => m.id)).toEqual(['in']);
	});

	it('picks the first measured mark with a non-null value as leader', () => {
		const unmeasured = makeMark({ id: 'u', state: 1, value: 999 });
		const nullMeasured = makeMark({ id: 'n', state: 3, value: null });
		const valid = makeMark({ id: 'ok', state: 3, value: 45 });
		expect(findLeaderMark([unmeasured, nullMeasured, valid])?.id).toBe('ok');
		expect(findLeaderMark([unmeasured, nullMeasured])).toBeUndefined();
	});

	it('searches marks by normalized apostrophe name or stop ID and caps results', () => {
		const marks = [
			makeMark({ id: 'm1', name: 'L’Acadie / Beaumont', stop: 's3' }),
			makeMark({ id: 'm2', name: 'Berri / Sainte-Catherine', stop: 's1' }),
			...Array.from({ length: 15 }, (_, i) =>
				makeMark({ id: `extra-${i}`, name: `Alpha Stop ${i}`, stop: `a${i}` }),
			),
		];
		expect(searchRecordMarks(marks, '   ', 'en')).toEqual([]);
		expect(searchRecordMarks(marks, "l'acadie", 'fr').map((m) => m.id)).toEqual(['m1']);
		expect(searchRecordMarks(marks, 's1', 'en').map((m) => m.id)).toEqual(['m2']);
		expect(searchRecordMarks(marks, 'alpha', 'en')).toHaveLength(12);
		expect(searchRecordMarks(marks, 'alpha', 'en', 4)).toHaveLength(4);
	});
});

describe('links across layers, locales, and routes', () => {
	it('builds localized record links with period frame params and optional direction', () => {
		const enStop = recordLink(
			{ layer: 'stops', city: 'mtl', period: BASE_PERIOD, url: BASE_URL, locale: 'en' },
			's1/a',
		);
		expect(enStop).toContain('/stop/s1%2Fa?');
		expect(enStop).toContain('provider=mtl');
		expect(enStop).toContain('frameMode=record');
		expect(enStop).toContain('period=7-days');
		expect(enStop).not.toContain('direction=');

		const frLine = recordLink(
			{ layer: 'corridors', city: 'mtl', period: BASE_PERIOD, url: BASE_URL, locale: 'fr' },
			'r24',
			0,
		);
		expect(frLine).toContain('/fr/lines/r24?');
		expect(frLine).toContain('provider=mtl');
		expect(frLine).toContain('direction=0');
		expect(frLine).toContain('frameMode=record');

		const frLineNoDir = recordLink(
			{ layer: 'corridors', city: 'mtl', period: BASE_PERIOD, url: BASE_URL, locale: 'fr' },
			'r24',
			null,
		);
		expect(frLineNoDir).toContain('/fr/lines/r24?');
		expect(frLineNoDir).not.toContain('direction=');

		const scopedUrl = new URL(
			'https://transit.example/mtl/map?mapLayer=stops&dayType=weekday&timeOfDay=morning',
		);
		const scopedStop = recordLink(
			{ layer: 'stops', city: 'mtl', period: BASE_PERIOD, url: scopedUrl, locale: 'en' },
			's1',
		);
		expect(scopedStop).toContain('day_type=weekday');
		expect(scopedStop).toContain('time_band=morning');
	});

	it('generates rowLink and selectionRecordHref for stops, waits, routes, and shared stretches', () => {
		const stopsPres = createMapRecordPresentation(makeContext({ layer: 'stops' }));
		expect(stopsPres.rowLink(makeMark({ stop: 's1' }))).toContain('/stop/s1?');
		expect(stopsPres.rowLink(makeMark({ stop: undefined }))).toBeUndefined();
		expect(stopsPres.selectionRecordHref(makeMark({ stop: 's1' }))).toContain('/stop/s1?');

		const waitsPres = createMapRecordPresentation(makeContext({ layer: 'waits' }));
		expect(waitsPres.rowLink(makeMark({ stop: 's2', line: 'r24', direction: 0 }))).toContain(
			'/stop/s2?',
		);

		const routePres = createMapRecordPresentation(makeContext({ layer: 'corridors', line: 'r24' }));
		expect(routePres.rowLink(makeMark({ direction: 1 }))).toContain('/lines/r24?');
		expect(routePres.rowLink(makeMark({ direction: 1 }))).toContain('direction=1');
		expect(routePres.selectionRecordHref(makeMark({ direction: 1 }))).toContain('/lines/r24?');

		const networkPres = createMapRecordPresentation(makeContext({ layer: 'clear-run', line: '' }));
		const sharedMark = makeMark({ line: undefined, lines: ['r24', 'r55'], fromStop: 's1' });
		expect(networkPres.rowLink(sharedMark)).toContain('/stop/s1?');
		expect(networkPres.selectionRecordHref(sharedMark)).toBeUndefined();
		expect(
			networkPres.rowLink(
				makeMark({ line: undefined, lines: ['r24', 'r55'], fromStop: undefined }),
			),
		).toBeUndefined();
	});
});

describe('layer-specific presentation across all 5 layers and routes in EN and FR', () => {
	it('presents stops layer rows, answers, hover peek, and selection in EN and FR', () => {
		const stopMark = makeMark({
			id: 'stop-s1',
			name: 'Berri / Sainte-Catherine',
			stop: 's1',
			fromName: undefined,
			toName: undefined,
			value: 312,
			sample: 150,
			state: 3,
			geometry: { type: 'Point', coordinates: [-73.56, 45.515] },
		});

		const en = createMapRecordPresentation(makeContext({ layer: 'stops', locale: 'en' }));
		const fr = createMapRecordPresentation(makeContext({ layer: 'stops', locale: 'fr' }));

		expect(en.listLabel).toBe('Late stops in view');
		expect(fr.listLabel).toBe('Arrêts en retard en vue');

		expect(en.answer(stopMark)).toEqual({
			headline: '31.2%',
			sentence:
				'is the highest late share of recorded stop arrivals in view, at stop 51001, Berri / Sainte-Catherine.',
		});
		expect(fr.answer(stopMark)).toEqual({
			headline: '31,2\u00a0%',
			sentence:
				'est la part de passages enregistrés en retard la plus élevée en vue, à l’arrêt 51001, Berri / Sainte-Catherine.',
		});

		expect(en.row(stopMark)).toMatchObject({
			code: '51001',
			routePlate: false,
			multiLineCount: undefined,
			name: 'Berri / Sainte-Catherine',
			accessibleName: undefined,
			detail: '150 stop arrivals',
			value: '31.2%',
		});
		expect(fr.row(stopMark).detail).toBe('150 passages');

		const peek = en.hoverPeek(stopMark);
		expect(peek).toMatchObject({
			kind: 'record',
			title: 'Berri / Sainte-Catherine',
			action: { label: 'Stop Record' },
		});
		expect(peek?.action?.href).toContain('/stop/s1?');
	});

	it('names the line on late stops when the map shows only its stops', () => {
		const stopMark = makeMark({
			name: 'Berri / Sainte-Catherine',
			stop: 's1',
			value: 312,
			geometry: { type: 'Point', coordinates: [-73.56, 45.515] },
		});
		const en = createMapRecordPresentation(makeContext({ layer: 'stops', line: 'r24' }));
		const fr = createMapRecordPresentation(
			makeContext({ layer: 'stops', line: 'r24', locale: 'fr' }),
		);

		expect(en.answer(stopMark).sentence).toBe(
			'is the highest late share of recorded stop arrivals in view: line 24 at stop 51001, Berri / Sainte-Catherine.',
		);
		expect(fr.answer(stopMark).sentence).toBe(
			'est la part de passages enregistrés en retard la plus élevée en vue\u00a0: ligne 24 à l’arrêt 51001, Berri / Sainte-Catherine.',
		);
		// With no stop measured there is no answer, so the list still names the line.
		expect(en.listLabel).toBe('Late stops in view, line 24');
		expect(fr.listLabel).toBe('Arrêts en retard en vue, ligne 24');
	});

	it('presents waits layer rows, direction, low-sample detail, and answer with and without line', () => {
		const waitMark = makeMark({
			id: 'wait-1',
			name: 'Berri / Sainte-Catherine',
			stop: 's1',
			line: 'r24',
			direction: 0,
			fromName: undefined,
			toName: undefined,
			value: 150,
			sample: 40,
			state: 3,
			readingState: 'measured',
			geometry: { type: 'Point', coordinates: [-73.56, 45.515] },
		});
		const lowSampleWait = makeMark({
			...waitMark,
			id: 'wait-low',
			value: null,
			state: 1,
			readingState: 'too_few_to_judge',
			sample: 7,
			minimumSample: 20,
		});

		const en = createMapRecordPresentation(makeContext({ layer: 'waits', locale: 'en' }));
		const fr = createMapRecordPresentation(makeContext({ layer: 'waits', locale: 'fr' }));

		expect(en.answer(waitMark)).toEqual({
			headline: '2.5 min',
			sentence: 'is the longest extra wait in view: line 24 at Berri / Sainte-Catherine.',
		});
		expect(fr.answer(waitMark)).toEqual({
			headline: '2,5 min',
			sentence:
				'est la plus longue attente en plus en vue\u00a0: ligne 24 à Berri / Sainte-Catherine.',
		});
		expect(en.answer(makeMark({ ...waitMark, line: undefined })).sentence).toBe(
			'is the longest extra wait in view: at Berri / Sainte-Catherine.',
		);
		expect(fr.answer(makeMark({ ...waitMark, line: undefined })).sentence).toBe(
			'est la plus longue attente en plus en vue\u00a0: à Berri / Sainte-Catherine.',
		);

		expect(en.row(lowSampleWait)).toMatchObject({
			code: '24',
			routePlate: true,
			name: 'Berri / Sainte-Catherine',
			value: 'Too few to judge',
		});
		expect(en.row(lowSampleWait).detail).toContain('7 of 20 intervals needed');
		expect(en.readingName(waitMark)).toContain('Berri / Sainte-Catherine · line 24');
		expect(fr.readingName(waitMark)).toContain('Berri / Sainte-Catherine · ligne 24');
	});

	it('presents route-scoped corridors with merged live route directions, parts, and selection details', () => {
		const activeRoute = RouteFileSchema.parse({
			id: 'r24',
			generated_utc: '2026-11-16T00:00:00Z',
			directions: [{ dir: 0, headsign: 'Côte-Vertu', stops: [{ id: 's1', seq: 1 }] }],
		});
		const mark = makeMark({
			id: 'corr-1',
			line: 'r24',
			direction: 0,
			piece: 2,
			pieces: 3,
			value: 120,
			sample: 30,
			state: 3,
			approximate: true,
			clearRunSpeedKmh: 28.4,
			typicalSpeedKmh: 16.2,
			reference: 45,
			median: 165,
		});

		const lookups = indexMapRecordLookups(STOPS, ROUTES);
		const en = createMapRecordPresentation(
			makeContext({
				layer: 'corridors',
				line: 'r24',
				locale: 'en',
				lookups,
				route: activeRoute,
			}),
		);
		const fr = createMapRecordPresentation(
			makeContext({
				layer: 'corridors',
				line: 'r24',
				locale: 'fr',
				lookups,
				route: activeRoute,
			}),
		);

		expect(en.readingDirection(mark)).toBe('Toward Côte-Vertu');
		expect(fr.readingDirection(mark)).toBe('Vers Côte-Vertu');
		expect(en.rowDetail(mark)).toBe('to Saint-Laurent / Sherbrooke, toward Côte-Vertu · part 2/3');
		expect(fr.rowDetail(mark)).toBe('à Saint-Laurent / Sherbrooke, vers Côte-Vertu · tronçon 2/3');
		expect(en.corridorReading(mark)).toBe(
			'line 24, Berri / Sainte-Catherine to Saint-Laurent / Sherbrooke',
		);
		expect(fr.corridorReading(mark)).toBe(
			'ligne 24, de Berri / Sainte-Catherine à Saint-Laurent / Sherbrooke',
		);
		expect(en.answer(mark)).toEqual({
			headline: '2.0 min',
			sentence:
				'is the most time lost between two stops in view: line 24, Berri / Sainte-Catherine to Saint-Laurent / Sherbrooke.',
		});
		expect(fr.answer(mark).sentence).toBe(
			'est le plus grand temps perdu entre deux arrêts en vue\u00a0: ligne 24, de Berri / Sainte-Catherine à Saint-Laurent / Sherbrooke.',
		);

		const selected = en.selection(mark);
		expect(selected).not.toBeNull();
		expect(selected?.lineSubtitle).toBe('24 Sherbrooke · Toward Côte-Vertu');
		expect(selected?.statusLine).toBe('Measured · 2.0 min');
		expect(selected?.approximateNote).toBe('Shown straight between stops');
		expect(selected?.detailLines).toEqual([
			{ id: 'clear-run-speed', text: 'Clean speed · 28\u00a0km/h' },
			{ id: 'typical-speed', text: 'Run speed · 16\u00a0km/h' },
			{ id: 'clean-pass', text: 'Clean pass · 45\u00a0s' },
			{ id: 'typical-pass', text: 'Typical pass · 2.8 min' },
		]);
		expect(selected?.recordLink).toMatchObject({ label: 'Line Record' });
		expect(selected?.recordLink?.href).toContain('/lines/r24?');
		expect(selected?.servingLines).toEqual([]);

		const selectedFr = fr.selection(mark);
		expect(selectedFr?.approximateNote).toBe('Tracé direct entre les arrêts');
		expect(selectedFr?.detailLines.map((line) => line.text)).toEqual([
			'Vitesse libre · 28\u00a0km/h',
			'Vitesse réelle · 16\u00a0km/h',
			'Passage fluide · 45\u00a0s',
			'Passage typique · 2,8 min',
		]);
	});

	it('resolves terminal stop headsigns when route direction headsign is blank', () => {
		const en = createMapRecordPresentation(makeContext({ layer: 'corridors', line: '' }));
		expect(en.readingDirection({ line: 'r24', direction: 1 })).toBe('Toward L’Acadie / Beaumont');
		expect(en.readingDirection({ line: undefined, direction: 0 })).toBe('');
	});

	it('presents network stretch layers (clear-run and speed) with shared multi-line badges and serving lines', () => {
		const sharedStretch = makeMark({
			id: 'stretch-1',
			line: undefined,
			lines: ['r24', 'r55'],
			value: 14.2,
			sample: 35,
			state: 3,
			readingState: 'measured',
		});

		const speedEn = createMapRecordPresentation(makeContext({ layer: 'speed', locale: 'en' }));
		const speedFr = createMapRecordPresentation(makeContext({ layer: 'speed', locale: 'fr' }));
		const clearRunEn = createMapRecordPresentation(
			makeContext({ layer: 'clear-run', locale: 'en' }),
		);
		const clearRunFr = createMapRecordPresentation(
			makeContext({ layer: 'clear-run', locale: 'fr' }),
		);

		expect(speedEn.answer(sharedStretch)).toEqual({
			headline: '14\u00a0km/h',
			sentence:
				'is the slowest speed in view: Berri / Sainte-Catherine to Saint-Laurent / Sherbrooke.',
		});
		expect(speedFr.answer(sharedStretch).sentence).toBe(
			'est la vitesse la plus lente en vue\u00a0: de Berri / Sainte-Catherine à Saint-Laurent / Sherbrooke.',
		);
		expect(clearRunEn.answer(makeMark({ ...sharedStretch, value: 48 }))).toEqual({
			headline: '48\u00a0s',
			sentence:
				'is the most traffic delay in view: Berri / Sainte-Catherine to Saint-Laurent / Sherbrooke.',
		});
		expect(clearRunFr.answer(makeMark({ ...sharedStretch, value: 48 })).sentence).toBe(
			'est le plus grand ralentissement en vue\u00a0: de Berri / Sainte-Catherine à Saint-Laurent / Sherbrooke.',
		);

		expect(clearRunEn.row(sharedStretch)).toMatchObject({
			code: undefined,
			routePlate: false,
			multiLineCount: 2,
			multiLineLabel: '2 lines: 24, 55',
			name: 'Berri / Sainte-Catherine',
			detail: 'to Saint-Laurent / Sherbrooke',
		});
		expect(clearRunFr.row(sharedStretch).multiLineLabel).toBe('2 lignes\u00a0: 24, 55');

		const peekEn = clearRunEn.hoverPeek(sharedStretch);
		expect(peekEn).toMatchObject({
			kind: 'record',
			action: { label: 'Stop Record' },
		});
		expect(peekEn?.action?.href).toContain('/stop/s1?');

		const selected = speedEn.selection(sharedStretch);
		expect(selected?.recordLink).toBeNull();
		expect(selected?.servingLines).toHaveLength(2);
		expect(selected?.servingLines[0]).toMatchObject({ id: 'r24', label: '24 Sherbrooke' });
		expect(selected?.servingLines[0]?.href).toContain('/lines/r24?');
		expect(selected?.servingLines[1]).toMatchObject({
			id: 'r55',
			label: '55 Boulevard Saint-Laurent',
		});
	});

	it('handles live layer safely with empty list label and null hover peek', () => {
		const live = createMapRecordPresentation(
			makeContext({ layer: 'live' as RecordMapLayer, locale: 'en' }),
		);
		expect(live.listLabel).toBe('');
		expect(live.methodNote).toBeNull();
		expect(live.hoverPeek(makeMark())).toBeNull();
		expect(live.answer(undefined)).toEqual({ headline: null, sentence: '' });
		expect(live.selection(null)).toBeNull();
	});
});
