import { describe, expect, it } from 'vitest';
import type { LiveIndex } from '#lib/v1/live/index.ts';
import {
	LiveVehicleSchema,
	type Alert,
	type IsoUtc,
	type RouteFile,
	type RouteIndexEntry,
} from '#lib/v1/schemas/index.ts';
import {
	buildRecordHoverPeek,
	peekRepeatsDetail,
	placeMapHoverPeek,
	resolveMapHoverPeek,
	type MapHoverPeekContext,
} from './mapHoverPeek';
import type { RecordMark } from './recordMap';

const now = Date.parse('2026-07-31T12:00:00Z');
const vehicles = [
	LiveVehicleSchema.parse({
		id: 'bus-24',
		lat: 45.51,
		lon: -73.57,
		status: 'late',
		updated_utc: '2026-07-31T12:00:00Z',
		reported_utc: '2026-07-31T11:57:00Z',
		route: '24',
		trip: 'trip-secret',
		next_stop: 'stop-2',
		delay_min: 4,
		occupancy: 'standing',
	}),
	LiveVehicleSchema.parse({
		id: 'bus-24-b',
		lat: 45.52,
		lon: -73.58,
		status: 'on_time',
		updated_utc: '2026-07-31T12:00:00Z',
		route: '24',
		next_stop: 'stop-2',
	}),
];
const byVehicleId = new Map(vehicles.map((vehicle) => [vehicle.id, vehicle]));
const vehiclesByStop = new Map([['stop-2', new Set(['bus-24', 'bus-24-b'])]]);
const routesIndex: RouteIndexEntry[] = [
	{ id: '24', short: '24', long: 'Sherbrooke', type: 3 },
	{ id: '1', short: '1', long: null, type: 1 },
];
const stops = [
	{ id: 'stop-1', name: 'Place-des-Arts', code: '101', lat: 45.5, lon: -73.56 },
	{ id: 'stop-2', name: 'Sherbrooke / Saint-Denis', code: '202', lat: 45.51, lon: -73.57 },
];
const clock = { serverNow: now };
const context: MapHoverPeekContext = {
	index: { byVehicleId, vehiclesByStop, byStopId: new Map() } satisfies Pick<
		LiveIndex,
		'byVehicleId' | 'vehiclesByStop' | 'byStopId'
	>,
	stops,
	routesIndex,
	clock,
};

const routeAlert = {
	id: 'route-alert',
	severity: 'high',
	header_key: 'Detour on route 24',
	description_en: '<p>Route 24 is diverted.</p>',
	routes: ['24'],
	stops: [],
} as Alert;

const stopAlert = {
	id: 'stop-alert',
	severity: 'watch',
	header_key: 'Stop moved',
	description_en: '<p>Stop 202 moved.</p>',
	routes: [],
	stops: ['stop-2'],
} as Alert;

const routeFile = {
	generated_utc: '2026-07-31T12:00:00Z',
	id: '24',
	long: 'Sherbrooke',
	directions: [
		{
			dir: 0,
			headsign: 'East',
			shape: null,
			stops: [
				{ id: 'stop-1', seq: 1, name: 'Place-des-Arts' },
				{ id: 'stop-2', seq: 2, name: 'Sherbrooke / Saint-Denis' },
			],
		},
	],
} as RouteFile;

describe('resolveMapHoverPeek', () => {
	it.each([null, undefined, ''])(
		'does not infer completed service from next_stop %s',
		(next_stop) => {
			const vehicle = LiveVehicleSchema.parse({ ...vehicles[0], next_stop });
			const peek = resolveMapHoverPeek(
				{ kind: 'vehicle', id: vehicle.id },
				{
					...context,
					index: { ...context.index, byVehicleId: new Map([[vehicle.id, vehicle]]) },
				},
			);
			expect(peek).toMatchObject({ nextStop: null, nextStopAbsence: 'not-reported' });
		},
	);

	it('builds the vehicle peek from the vehicle index without requiring hover-only fetches', () => {
		const peek = resolveMapHoverPeek({ kind: 'vehicle', id: 'bus-24' }, context);

		expect(peek).toEqual({
			kind: 'vehicle',
			id: 'bus-24',
			title: 'bus-24',
			route: { id: '24', longName: 'Sherbrooke', type: 3, labelInferred: false },
			status: 'late',
			delayMin: 4,
			occupancy: 'standing',
			nextStop: {
				id: 'stop-2',
				name: 'Sherbrooke / Saint-Denis',
				nameAbsent: false,
			},
			nextStopAbsence: 'not-in-schedule',
			notReportingAgeS: 180,
			tripId: 'trip-secret',
			alerts: null,
		});
	});

	it('uses the slim-stop absence vocabulary without leaking an unresolved stop id as a name', () => {
		const missingNextStop = LiveVehicleSchema.parse({
			...vehicles[0],
			id: 'bus-missing-stop',
			next_stop: 'unresolved-stop',
		});
		const peek = resolveMapHoverPeek(
			{ kind: 'vehicle', id: missingNextStop.id },
			{
				...context,
				index: {
					...context.index,
					byVehicleId: new Map([[missingNextStop.id, missingNextStop]]),
				},
			},
		);

		expect(peek).toMatchObject({
			nextStop: null,
			nextStopAbsence: 'not-in-schedule',
		});
		expect(JSON.stringify(peek)).not.toContain('unresolved-stop');
	});

	it('builds route long-name/type/count from routesIndex and byVehicleId only', () => {
		expect(
			resolveMapHoverPeek(
				{ kind: 'route', id: '24', direction: 1, variantKey: 'parked-direction' },
				context,
			),
		).toEqual({
			kind: 'route',
			id: '24',
			title: '24',
			longName: 'Sherbrooke',
			type: 3,
			labelInferred: false,
			visibleVehicleCount: 2,
			directionLabel: null,
			alerts: null,
		});
	});

	it('marks an inferred route label and keeps direction text parked', () => {
		const peek = resolveMapHoverPeek({ kind: 'route', id: '1', direction: 0 }, context);

		expect(peek).toMatchObject({
			kind: 'route',
			longName: null,
			labelInferred: true,
		});
		expect(peek).not.toHaveProperty('direction');
	});

	it('builds the stop code and vehicle count while preserving unavailable departure truth', () => {
		const peek = resolveMapHoverPeek({ kind: 'stop', id: 'stop-2' }, context);

		expect(peek).toEqual({
			kind: 'stop',
			id: 'stop-2',
			title: 'Sherbrooke / Saint-Denis',
			nameAbsent: false,
			code: '202',
			vehicleCount: 2,
			departureCount: null,
			alerts: null,
		});
	});

	it('recomputes stale age from the shared server clock without any lease or fetch input', () => {
		const first = resolveMapHoverPeek({ kind: 'vehicle', id: 'bus-24' }, context);
		const second = resolveMapHoverPeek(
			{ kind: 'vehicle', id: 'bus-24' },
			{ ...context, clock: { serverNow: now + 60_000 } },
		);

		expect(first).toMatchObject({ notReportingAgeS: 180 });
		expect(second).toMatchObject({ notReportingAgeS: 240 });
	});

	it('restores useful hover truth from already-loaded trip, alert, departure, and route data', () => {
		const enrichedContext: MapHoverPeekContext = {
			...context,
			index: {
				...context.index,
				byStopId: new Map([
					[
						'stop-2',
						[
							{ route: '24', trip: 'trip-a', eta_utc: '2026-07-31T12:05:00Z' as IsoUtc },
							{ route: '24', trip: 'trip-b', eta_utc: '2026-07-31T12:10:00Z' as IsoUtc },
						],
					],
				]),
			},
			departuresAvailable: true,
			alerts: [routeAlert, stopAlert],
			hoverRoute: routeFile,
		};

		expect(resolveMapHoverPeek({ kind: 'vehicle', id: 'bus-24' }, enrichedContext)).toMatchObject({
			kind: 'vehicle',
			tripId: 'trip-secret',
			alerts: [routeAlert, stopAlert],
		});
		expect(
			resolveMapHoverPeek({ kind: 'route', id: '24', direction: 0 }, enrichedContext),
		).toMatchObject({
			kind: 'route',
			directionLabel: 'toward Sherbrooke / Saint-Denis',
			alerts: [routeAlert],
		});
		expect(
			resolveMapHoverPeek(
				{ kind: 'route', id: '24', direction: 0 },
				{ ...enrichedContext, locale: 'fr' },
			),
		).toMatchObject({ directionLabel: 'vers Sherbrooke / Saint-Denis' });
		expect(resolveMapHoverPeek({ kind: 'stop', id: 'stop-2' }, enrichedContext)).toMatchObject({
			kind: 'stop',
			departureCount: 2,
			alerts: [stopAlert],
		});
	});

	it('keeps unavailable departures distinct from an honestly empty loaded board', () => {
		const unavailable = resolveMapHoverPeek({ kind: 'stop', id: 'stop-2' }, context);
		const empty = resolveMapHoverPeek(
			{ kind: 'stop', id: 'stop-2' },
			{
				...context,
				index: {
					...context.index,
					byStopId: new Map(),
				},
				departuresAvailable: true,
			},
		);

		expect(unavailable).toMatchObject({ departureCount: null });
		expect(empty).toMatchObject({ departureCount: 0 });
	});
});

it('uses the provider cutoff for vehicle hover silence', () => {
	const selection = { kind: 'vehicle', id: 'bus-24' } as const;
	expect(resolveMapHoverPeek(selection, context)).toMatchObject({ notReportingAgeS: 180 });
	expect(resolveMapHoverPeek(selection, { ...context, staleCutoffS: 210 })).toMatchObject({
		notReportingAgeS: null,
	});
});

describe('peekRepeatsDetail', () => {
	const vehicle = { kind: 'vehicle', id: 'bus-24' } as const;

	it('matches only the same kind and id as the open panel', () => {
		expect(peekRepeatsDetail(vehicle, vehicle)).toBe(true);
		expect(peekRepeatsDetail(vehicle, { kind: 'vehicle', id: 'bus-25' })).toBe(false);
		expect(peekRepeatsDetail(vehicle, { kind: 'stop', id: 'bus-24' })).toBe(false);
	});

	it('treats any direction of the selected line as the same line', () => {
		expect(peekRepeatsDetail({ kind: 'route', id: '24' }, { kind: 'route', id: '24' })).toBe(true);
	});

	it('never hides the peek without both a peek and an open panel selection', () => {
		expect(peekRepeatsDetail(null, vehicle)).toBe(false);
		expect(peekRepeatsDetail(vehicle, null)).toBe(false);
	});
});

describe('placeMapHoverPeek', () => {
	const safe = { left: 260, top: 80, right: 1080, bottom: 820 };
	const card = { width: 280, height: 160 };

	it('offsets right and below the cursor when room exists', () => {
		expect(placeMapHoverPeek({ x: 500, y: 400 }, card, safe)).toEqual({ x: 516, y: 416 });
	});

	it('flips left near the right safe edge and above near the bottom safe edge', () => {
		expect(placeMapHoverPeek({ x: 960, y: 740 }, card, safe)).toEqual({ x: 664, y: 564 });
	});

	it('clamps cleanly inside the safe area when the cursor is near a margin', () => {
		const placed = placeMapHoverPeek({ x: 100, y: 40 }, card, safe);
		expect(placed.x).toBeGreaterThanOrEqual(safe.left);
		expect(placed.y).toBeGreaterThanOrEqual(safe.top);
		expect(placed.x + card.width).toBeLessThanOrEqual(safe.right);
		expect(placed.y + card.height).toBeLessThanOrEqual(safe.bottom);
	});
});

describe('buildRecordHoverPeek', () => {
	const stretchMark: RecordMark = {
		id: '["A","B",2,1]',
		name: 'Sherbrooke → Atwater',
		fromStop: 'A',
		toStop: 'B',
		value: 9,
		sample: 42,
		state: 3,
		clearRunSeconds: 9,
		medianSeconds: 18,
		timeLostSeconds: 9,
		totalTimeLostSeconds: 840,
		clearRunSpeedKmh: 28,
		typicalSpeedKmh: 18,
		lengthM: 101,
		piece: 1,
		pieces: 2,
		geometry: {
			type: 'LineString',
			coordinates: [
				[-73.6, 45.5],
				[-73.59, 45.5],
			],
		},
	};

	it('formats Traffic delay and Clean speed stretch peeks in English and French', () => {
		const delayEn = buildRecordHoverPeek(stretchMark, {
			layer: 'clear-run',
			locale: 'en',
			stateLabel: 'Measured',
			lineBadge: 'Line 24',
		});
		expect(delayEn.kindLabel).toBe('Traffic delay');
		expect(delayEn.lineCode).toBe('Line 24');
		expect(delayEn.subtitle).toBe('Part 1 of 2');
		expect(delayEn.facts.map((fact) => [fact.label, fact.value, fact.detail])).toEqual([
			['Traffic delay', '+9\u00a0s', '14\u00a0min total'],
			['Run speed', '18\u00a0km/h', 'vs 28\u00a0km/h clean'],
			['Pass time', '18\u00a0s', 'vs 9\u00a0s clean · 101\u00a0m'],
			['Observed', '42 observed passes', undefined],
		]);

		const speedFr = buildRecordHoverPeek(
			{ ...stretchMark, value: 28 },
			{ layer: 'speed', locale: 'fr', stateLabel: 'Mesuré' },
		);
		expect(speedFr.kindLabel).toBe('Vitesse libre');
		expect(speedFr.facts[0]).toMatchObject({
			label: 'Vitesse libre',
			value: '28\u00a0km/h',
			detail: 'vitesse réelle 18\u00a0km/h',
		});
	});

	it('formats Late stops, Schedule delay, and Extra wait peeks honestly', () => {
		const stopPeek = buildRecordHoverPeek(
			{
				id: 'MR1',
				stop: 'MR1',
				name: 'Mont-Royal',
				value: 185,
				sample: 90,
				state: 3,
				geometry: { type: 'Point', coordinates: [-73.58, 45.51] },
			},
			{ layer: 'stops', locale: 'en', stateLabel: 'Measured', stopCode: '51234' },
		);
		expect(stopPeek.kindLabel).toBe('Late stops');
		expect(stopPeek.subtitle).toBe('Stop 51234');
		expect(stopPeek.facts[0]?.value).toBe('18.5%');

		const waitPeek = buildRecordHoverPeek(
			{
				id: '["24",0,"MR1"]',
				stop: 'MR1',
				line: '24',
				direction: 0,
				name: 'Mont-Royal',
				value: 46,
				sample: 35,
				state: 3,
				readingState: 'measured',
				geometry: { type: 'Point', coordinates: [-73.58, 45.51] },
			},
			{
				layer: 'waits',
				locale: 'fr',
				stateLabel: 'Mesuré',
				stopCode: '51234',
				lineBadge: 'Ligne 24',
			},
		);
		expect(waitPeek.kindLabel).toBe('Attente en plus');
		expect(waitPeek.lineCode).toBe('Ligne 24');
		expect(waitPeek.facts[0]?.value).toBe('+46\u00a0s');
		expect(waitPeek.facts[1]?.value).toBe('35 intervalles observés');

		const corridorPeek = buildRecordHoverPeek(
			{
				id: '[0,"A","B"]',
				name: 'Alpha → Bravo',
				fromStop: 'A',
				toStop: 'B',
				value: 42,
				sample: 34,
				state: 3,
				geometry: {
					type: 'LineString',
					coordinates: [
						[-73.6, 45.5],
						[-73.59, 45.5],
					],
				},
			},
			{ layer: 'corridors', locale: 'en', stateLabel: 'Measured', lineBadge: 'Line 24' },
		);
		expect(corridorPeek.kindLabel).toBe('Schedule delay');
		expect(corridorPeek.facts[0]?.value).toBe('+42\u00a0s');
		expect(corridorPeek.facts[1]?.value).toBe('34 observed runs');
	});
});
