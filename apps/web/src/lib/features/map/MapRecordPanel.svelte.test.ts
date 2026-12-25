import { directionLabel } from '#lib/site/presenter.ts';
import { fireEvent, render, waitFor } from '@testing-library/svelte';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { createRawSnippet } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { getScheduleShapes } from '#lib/providers/repositories/scheduleShapes.ts';
import { getRoute } from '#lib/providers/repositories/static.ts';
import { RouteFileSchema } from '#lib/schemas/route.ts';
import { clearCorridorPathCache } from './corridorMap';
import { clearMapRecordCache } from './mapRecordFetch';
import { attachRecordMap } from './recordMapLayers';
import { MAP_RECORD_STATE } from './recordMapAnswer';
import MapRecordPanel from './MapRecordPanel.svelte';
import MapRecordPanelHarness from './__fixtures__/MapRecordPanelHarness.svelte';

vi.mock('#lib/live/boot.ts', () => ({ getV1Context: () => ({ provider: null }) }));
vi.mock('#lib/site/transitDisplayContext.ts', () => ({
	transitDisplay: () => ({ lineName: (id: string) => ({ label: id }), directionLabel }),
}));
vi.mock('#lib/providers/repositories/static.ts', () => ({ getRoute: vi.fn() }));
vi.mock('#lib/providers/repositories/scheduleShapes.ts', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('#lib/providers/repositories/scheduleShapes.ts')>();
	return { ...actual, getScheduleShapes: vi.fn() };
});
vi.mock('./recordMapLayers', () => ({
	attachRecordMap: vi.fn(),
	setRecordMeasuredLinesHidden: vi.fn(),
	updateRecordMapPaint: vi.fn(),
}));

afterEach(() => {
	clearMapRecordCache();
	clearCorridorPathCache();
	vi.unstubAllGlobals();
});

it('draws a line answer before shapes arrive and uses straight segments for unavailable or network geometry', async () => {
	const stops = [
		{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 },
		{ id: 'b', name: 'Bravo', lon: -73.59, lat: 45.5 },
	];
	const straight = stops.map(({ lon, lat }) => [lon, lat]);
	const bend = [-73.595, 45.501];
	const direction = {
		dir: 0,
		headsign: 'Bravo',
		stops: [
			{ id: 'a', seq: 1 },
			{ id: 'b', seq: 2 },
		],
	};
	const route = RouteFileSchema.parse({
		id: 'L1',
		generated_utc: '2026-11-23T00:00:00Z',
		directions: [direction],
	});
	const scheduleMap = {
		date: '2026-11-23',
		route_shapes: {
			L1: [
				{
					dir: 0,
					headsign: 'Bravo',
					shape: { type: 'LineString' as const, coordinates: [straight[0]!, bend, straight[1]!] },
				},
			],
		},
	};
	const loadShapes = vi.mocked(getScheduleShapes);
	let supplyShape!: (maps: [typeof scheduleMap]) => void;
	loadShapes.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				supplyShape = resolve;
			}),
	);
	loadShapes.mockRejectedValueOnce(new Error('Schedule map unavailable'));
	vi.mocked(getRoute).mockImplementation(async (id) => ({ ...route, id }));
	const fetch = vi.fn(async (url: string) => {
		const line = new URL(url, 'https://transit.example').searchParams.get('line');
		return Response.json({
			measure: 'mean_time_lost',
			...(line ? { direction: [0] } : {}),
			from_stop: ['a'],
			to_stop: ['b'],
			state: [3],
			sample: [25],
			value: [8],
			evidence: { days_not_measured: [] },
		});
	});
	vi.stubGlobal('fetch', fetch);
	const map = {
		getContainer: () => document.createElement('div'),
		fitBounds: vi.fn(),
	} as unknown as MapLibreMap;
	const { rerender } = render(MapRecordPanel, {
		props: {
			map,
			layer: 'corridors',
			line: '',
			direction: '',
			city: 'demo',
			period: { from: '2026-11-23', to: '2026-11-23', preset: null },
			url: new URL('https://transit.example/map'),
			locale: 'en',
			stops,
			routes: [],
			children: createRawSnippet(() => ({ render: () => '<div></div>' })),
			onlinefilters: vi.fn(),
			onsourcedate: vi.fn(),
		},
	});
	const draw = vi.mocked(attachRecordMap);
	const drawn = () =>
		draw.mock.lastCall?.[1].features.find((f) => f.properties.state === MAP_RECORD_STATE.measured);
	await waitFor(() => expect(drawn()?.geometry.coordinates).toEqual(straight));
	expect(draw.mock.lastCall?.[3]).toMatchObject({ network: true, waits: false });
	expect(loadShapes).not.toHaveBeenCalled();

	await rerender({ line: 'L1' });
	await waitFor(() =>
		expect(draw.mock.lastCall?.[3]).toMatchObject({ network: false, waits: false }),
	);
	expect(loadShapes).toHaveBeenCalledExactlyOnceWith(
		['L1'],
		expect.objectContaining({ providerId: 'demo' }),
	);
	expect(vi.mocked(getRoute)).toHaveBeenCalledTimes(1);
	expect(drawn()?.geometry.coordinates).toEqual(straight);
	supplyShape([scheduleMap]);
	await waitFor(() => expect(drawn()?.geometry.coordinates).toContainEqual(bend));

	await rerender({ line: 'L2' });
	await waitFor(() => {
		expect(loadShapes).toHaveBeenLastCalledWith(['L2'], expect.anything());
		expect(drawn()?.geometry.coordinates).toEqual(straight);
	});
});

const camera = {
	center: [-73.6, 45.5] as [number, number],
	zoom: 10,
	bearing: 0,
	pitch: 0,
	width: 1000,
	height: 1000,
	bbox: { west: -74, south: 45, east: -73, north: 46 },
	project: () => ({ x: 500, y: 500 }),
};
const panelProps = {
	map: { getContainer: () => document.createElement('div'), fitBounds: vi.fn() },
	line: '',
	direction: '',
	city: 'demo',
	period: { from: '2026-11-23', to: '2026-11-23', preset: null },
	url: new URL('https://transit.example/map'),
	routes: [],
	reportCamera: camera,
	onlinefilters: vi.fn(),
	onsourcedate: vi.fn(),
};
const columns = (n: number, value: (i: number) => unknown) =>
	Array.from({ length: n }, (_, i) => value(i));

function answerWith(body: unknown) {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) =>
			url.startsWith('/api/corridor-map')
				? new Response(null, { status: 404 })
				: Response.json(body),
		),
	);
}

it.each([
	['en', 'transitstats.ca has no archived timetable for 13 to 15 October 2026.'],
	['fr', 'transitstats.ca n’a pas d’horaire archivé pour la période du 13 au 15 octobre 2026.'],
] as const)(
	'shows a dated archive gap once when the October selection has no readings (%s)',
	async (locale, note) => {
		const days = ['2026-10-13', '2026-10-14', '2026-10-15'];
		answerWith({
			measure: 'mean_time_lost',
			lines: [],
			from_stop: [],
			to_stop: [],
			state: [],
			sample: [],
			value: [],
			evidence: {
				days_measured: [],
				days_not_measured: days,
				days_not_measured_reasons: Object.fromEntries(
					days.map((day) => [day, 'no_schedule_edition']),
				),
			},
		});
		const view = render(MapRecordPanelHarness, {
			props: {
				...panelProps,
				layer: 'corridors',
				locale,
				stops: [],
				period: { from: days[0], to: days[2], preset: null },
			} as never,
		});
		expect(await view.findByText(note)).toBeVisible();
		expect(view.container.querySelector('[data-slot="map-record-gaps"]')?.children).toHaveLength(1);
		expect(view.container.querySelector('[data-slot="map-in-view"]')).toBeNull();
		expect(view.queryByText(/No locations|Aucun emplacement/u)).toBeNull();
	},
);

it.each([
	['en', '12 to 13 November 2026: 2 days excluded (under 25% of scheduled stops observed).'],
	[
		'fr',
		'Du 12 au 13 novembre 2026\u00a0: 2 jours exclus (moins de 25\u00a0% des passages prévus observés).',
	],
] as const)(
	'explains an empty Stops map when every day has low coverage (%s)',
	async (locale, note) => {
		const days = ['2026-11-12', '2026-11-13'];
		answerWith({
			measure: 'late',
			stop: [],
			state: [],
			sample: [],
			value: [],
			evidence: {
				days_measured: days,
				days_not_measured: [],
				days_included: [],
				days_excluded_low_coverage: days,
			},
		});
		const oncount = vi.fn();
		const view = render(MapRecordPanelHarness, {
			props: {
				...panelProps,
				layer: 'stops',
				locale,
				oncount,
				stops: [{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 }],
				period: { from: days[0], to: days[1], preset: null },
			} as never,
		});
		const gaps = await waitFor(() => {
			const found = view.container.querySelector('[data-slot="map-record-gaps"]');
			expect(found).not.toBeNull();
			return found!;
		});
		expect(gaps.textContent).toBe(note);
		expect(oncount).toHaveBeenLastCalledWith(0);
		expect(view.container.querySelector('[data-slot="map-in-view"]')).toBeNull();
		expect(view.queryByText(/No locations|Aucun emplacement/u)).toBeNull();
	},
);

it('names the low-coverage days beside the stops it still ranks', async () => {
	answerWith({
		measure: 'late',
		stop: ['a'],
		state: [3],
		sample: [60],
		value: [333],
		evidence: {
			days_measured: ['2026-11-12', '2026-11-13'],
			days_not_measured: [],
			days_included: ['2026-11-12'],
			days_excluded_low_coverage: ['2026-11-13'],
		},
	});
	const oncount = vi.fn();
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			layer: 'stops',
			locale: 'en',
			oncount,
			stops: [{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 }],
			period: { from: '2026-11-12', to: '2026-11-13', preset: null },
		} as never,
	});
	expect(
		await view.findByText(
			'13 November 2026: 1 day excluded (under 25% of scheduled stops observed).',
		),
	).toBeVisible();
	expect(oncount).toHaveBeenLastCalledWith(1);
});

for (const locale of ['en', 'fr'] as const) {
	it(`answers Waits with its worst reading in view and draws all stops at far zoom without capping (${locale})`, async () => {
		const stops = columns(301, (i) => ({ id: `s${i}`, name: `Stop ${i}`, lon: -73.6, lat: 45.5 }));
		answerWith({
			measure: 'excess_wait_time',
			minimum_sample: 20,
			line: columns(301, () => '24'),
			direction: columns(301, () => 0),
			stop: columns(301, (i) => `s${i}`),
			value: columns(301, (i) => i + 1),
			sample: columns(301, () => 40),
			state: columns(301, () => 'measured'),
			low_coverage: columns(301, () => false),
			evidence: { days_not_measured: [] },
		});
		const oncount = vi.fn();
		const { container, getByTestId } = render(MapRecordPanelHarness, {
			props: { ...panelProps, layer: 'waits', locale, stops, oncount } as never,
		});
		const fr = locale === 'fr';
		await waitFor(() =>
			expect(getByTestId('record-headline')).toHaveTextContent(fr ? '5,0 min' : '5.0 min'),
		);
		expect(container.querySelector('[data-slot="screen-answer"]')?.textContent).toContain(
			fr
				? 'est la plus longue attente en plus en vue\u00a0: ligne 24 à Stop 300.'
				: 'is the longest extra wait in view: line 24 at Stop 300.',
		);
		expect(oncount).toHaveBeenLastCalledWith(301);
		expect(container.querySelector('[data-record-cap-note]')).toBeNull();
		const draw = vi.mocked(attachRecordMap).mock.lastCall!;
		expect(draw[1].features).toHaveLength(301);
		// The method follows the answer and the list, never before the figure.
		const method = container.querySelector('[data-record-method]')!;
		const list = container.querySelector('[data-slot="map-in-view"]')!;
		expect(list.compareDocumentPosition(method) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
	});

	it(`passes all stretch marks at far zoom with progressive overview split and no cap banner (${locale})`, async () => {
		const stops = columns(305, (i) => ({
			id: `st${i}`,
			name: `Stop ${i}`,
			lon: -73.6 + i * 0.0002,
			lat: 45.5,
		}));
		answerWith({
			measure: 'stretch_time_lost',
			minimum_sample: 20,
			from_stop: columns(304, (i) => `st${i}`),
			to_stop: columns(304, (i) => `st${i + 1}`),
			pieces: columns(304, () => 1),
			piece: columns(304, () => 1),
			length_m: columns(304, () => 200),
			from_lat: columns(304, () => 45.5),
			from_lon: columns(304, (i) => -73.6 + i * 0.0002),
			to_lat: columns(304, () => 45.5),
			to_lon: columns(304, (i) => -73.6 + (i + 1) * 0.0002),
			passes: columns(304, () => 30),
			clear_run_seconds: columns(304, () => 30),
			median_seconds: columns(304, (i) => 30 + i),
			time_lost_seconds: columns(304, (i) => i),
			total_time_lost_seconds: columns(304, (i) => i * 30),
			clear_run_speed_kmh: columns(304, () => 24),
			value: columns(304, (i) => i),
			state: columns(304, () => 'measured'),
			evidence: { days_not_measured: [] },
		});
		const { container } = render(MapRecordPanelHarness, {
			props: {
				...panelProps,
				reportCamera: { ...camera, zoom: 8.5 },
				layer: 'clear-run',
				locale,
				stops,
			} as never,
		});
		await waitFor(() =>
			expect(vi.mocked(attachRecordMap).mock.lastCall?.[1].features).toHaveLength(304),
		);
		expect(vi.mocked(attachRecordMap).mock.lastCall?.[3]).toMatchObject({
			network: true,
			corridorOverview: true,
		});
		expect(container.querySelector('[data-record-cap-note]')).toBeNull();
	});

	it(`answers Traffic delay and Clean speed stretches and lists a shared stretch without a plate (${locale})`, async () => {
		const stops = [
			{ id: 'a', name: 'Alpha', code: '61263', lon: -73.6, lat: 45.5 },
			{ id: 'b', name: 'Bravo', lon: -73.59, lat: 45.5 },
		];
		answerWith({
			measure: 'stretch_time_lost',
			minimum_sample: 20,
			from_stop: ['a'],
			to_stop: ['b'],
			pieces: [1],
			piece: [1],
			length_m: [250],
			from_lat: [45.5],
			from_lon: [-73.6],
			to_lat: [45.5],
			to_lon: [-73.59],
			passes: [30],
			clear_run_seconds: [120],
			median_seconds: [396],
			time_lost_seconds: [276],
			total_time_lost_seconds: [8280],
			clear_run_speed_kmh: [24],
			value: [276],
			state: ['measured'],
			evidence: { days_not_measured: [] },
		});
		const fr = locale === 'fr';
		const onhover = vi.fn();
		const clear = render(MapRecordPanelHarness, {
			props: { ...panelProps, layer: 'clear-run', locale, stops, onhover } as never,
		});
		await waitFor(() =>
			expect(clear.container.querySelector('[data-slot="screen-answer"]')?.textContent).toContain(
				fr
					? 'est le plus grand ralentissement en vue\u00a0: de Alpha à Bravo.'
					: 'is the most traffic delay in view: Alpha to Bravo.',
			),
		);
		const hoverCallback = vi.mocked(attachRecordMap).mock.lastCall?.[3].onhover;
		hoverCallback?.({ id: '["a","b",1,1]', point: { x: 240, y: 180 } });
		expect(onhover).toHaveBeenLastCalledWith(
			expect.objectContaining({
				point: { x: 240, y: 180 },
				peek: expect.objectContaining({
					kind: 'record',
					title: 'Alpha → Bravo',
				}),
			}),
		);
		clear.unmount();

		answerWith({
			measure: 'stretch_clear_run_speed',
			minimum_sample: 20,
			from_stop: ['a'],
			to_stop: ['b'],
			pieces: [1],
			piece: [1],
			length_m: [250],
			from_lat: [45.5],
			from_lon: [-73.6],
			to_lat: [45.5],
			to_lon: [-73.59],
			passes: [30],
			clear_run_seconds: [40],
			median_seconds: [60],
			time_lost_seconds: [20],
			total_time_lost_seconds: [600],
			clear_run_speed_kmh: [14],
			value: [14],
			state: ['measured'],
			evidence: { days_not_measured: [] },
		});
		const speed = render(MapRecordPanelHarness, {
			props: { ...panelProps, layer: 'speed', locale, stops } as never,
		});
		await waitFor(() =>
			expect(speed.getByTestId('record-headline')).toHaveTextContent(/14\s+km\/h/u),
		);
		expect(speed.container.querySelector('[data-slot="screen-answer"]')?.textContent).toContain(
			fr
				? 'est la vitesse la plus lente en vue\u00a0: de Alpha à Bravo.'
				: 'is the slowest speed in view: Alpha to Bravo.',
		);
		speed.unmount();

		answerWith({
			measure: 'mean_time_lost',
			lines: [['24', '51']],
			from_stop: ['a'],
			to_stop: ['b'],
			state: [3],
			sample: [25],
			value: [240],
			evidence: { days_not_measured: [] },
		});
		const shared = render(MapRecordPanelHarness, {
			props: { ...panelProps, layer: 'corridors', locale, stops } as never,
		});
		const row = await waitFor(() => {
			const found = shared.container.querySelector('[data-map-panel-row]');
			expect(found).not.toBeNull();
			return found!;
		});
		const multiBadge = row.querySelector('[data-map-multi-line]');
		expect(multiBadge).not.toBeNull();
		expect(multiBadge?.getAttribute('title')).toBe(
			fr ? '2 lignes\u00a0: 24, 51' : '2 lines: 24, 51',
		);
		await fireEvent(
			multiBadge!,
			new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(
			multiBadge!,
			new PointerEvent('pointerup', { bubbles: true, pointerId: 1, pointerType: 'touch' }),
		);
		await fireEvent(multiBadge!, new PointerEvent('click', { bubbles: true, pointerType: '' }));
		const badgeDialog = await waitFor(() => {
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog).not.toBeNull();
			return dialog!;
		});
		expect(badgeDialog).toHaveTextContent(fr ? '2 lignes' : '2 lines');
		expect(badgeDialog).toHaveTextContent('24, 51');
		await fireEvent.keyDown(document, { key: 'Escape' });
		await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
		expect(row.querySelector('[data-slot="route-plate"]')).toBeNull();
		expect(row.querySelector('a[data-map-row-name]')?.getAttribute('href')).toMatch(/\/stop\/a\?/u);
		expect(row.querySelector('small')).toHaveTextContent(fr ? 'à Bravo' : 'to Bravo');
		shared.unmount();

		// A corridor without any line list collapses the badge column instead of leaving a blank gap.
		answerWith({
			measure: 'mean_time_lost',
			from_stop: ['a'],
			to_stop: ['b'],
			state: [3],
			sample: [25],
			value: [180],
			evidence: { days_not_measured: [] },
		});
		const unbadged = render(MapRecordPanelHarness, {
			props: { ...panelProps, layer: 'corridors', locale, stops } as never,
		});
		const unbadgedRow = await waitFor(() => {
			const found = unbadged.container.querySelector('[data-map-panel-row]');
			expect(found).not.toBeNull();
			return found!;
		});
		expect(unbadgedRow).toHaveAttribute('data-unbadged');
		expect(unbadgedRow.querySelector('[data-map-row-code]')).toBeNull();
	});
}

it('opens clicked stops and corridors at the top of the panel with direct Record links and Back return', async () => {
	const stops = [
		{ id: 's1', code: '51001', name: 'Berri / Sainte-Catherine', lon: -73.56, lat: 45.515 },
		{ id: 's2', code: '51002', name: 'Saint-Laurent / Sherbrooke', lon: -73.57, lat: 45.512 },
	];
	answerWith({
		measure: 'mean_time_lost',
		lines: [['24', '51']],
		from_stop: ['s1'],
		to_stop: ['s2'],
		state: [3],
		sample: [42],
		value: [120],
		evidence: { days_not_measured: [] },
	});
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			layer: 'corridors',
			locale: 'en',
			stops,
			url: new URL(
				'https://transit.example/map?frameMode=record&mapLayer=corridors&dayType=weekday&timeOfDay=morning',
			),
		} as never,
	});
	await waitFor(() => expect(view.container.querySelector('[data-map-panel-row]')).not.toBeNull());
	const onpick = vi.mocked(attachRecordMap).mock.lastCall![2];
	onpick('[null,"s1","s2"]');

	const detail = await waitFor(() => {
		const card = view.container.querySelector('[data-slot="record-map-selection"]');
		expect(card).not.toBeNull();
		return card!;
	});
	// Detail replaces the list at the top of the panel, keeps in-panel search mounted, and preserves filters.
	expect(view.container.querySelector('[data-slot="map-in-view"]')).toBeNull();
	expect(view.getByRole('searchbox')).toBeInTheDocument();
	expect(detail).toHaveTextContent('Berri / Sainte-Catherine → Saint-Laurent / Sherbrooke');
	expect(detail).toHaveTextContent('2.0 min');
	const links = [...detail.querySelectorAll('a')].map((a) => a.getAttribute('href'));
	expect(
		links.some(
			(href) =>
				href?.includes('/lines/24?') &&
				href.includes('day_type=weekday') &&
				href.includes('time_band=morning'),
		),
	).toBe(true);
	expect(links.some((href) => href?.includes('/lines/51?'))).toBe(true);
	expect(links.some((href) => href?.includes('/stop/s1?'))).toBe(true);

	await fireEvent.click(detail.querySelector('[data-map-detail-back]')!);
	await waitFor(() =>
		expect(view.container.querySelector('[data-slot="map-in-view"]')).not.toBeNull(),
	);
	expect(view.container.querySelector('[data-slot="record-map-selection"]')).toBeNull();
});

it('shows decoupled Near Me location bar, nearby stops with Record readings, and direct stop Record links', async () => {
	const stops = [
		{ id: 's1', code: '51001', name: 'Berri / Sainte-Catherine', lon: -73.56, lat: 45.515 },
		{ id: 's2', code: '51002', name: 'Saint-Laurent / Sherbrooke', lon: -73.57, lat: 45.512 },
	];
	answerWith({
		measure: 'late',
		stop: ['s1'],
		state: [3],
		sample: [120],
		value: [312],
		evidence: { days_not_measured: [] },
	});
	const onClearNearby = vi.fn();
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			layer: 'stops',
			locale: 'en',
			stops,
			url: new URL(
				'https://transit.example/map?frameMode=record&mapLayer=stops&dayType=weekend&timeOfDay=afternoon',
			),
			nearOrigin: {
				lat: 45.515,
				lon: -73.56,
				label: '5333 Avenue Casgrain',
				precision: 'address',
			},
			nearbyStops: [
				{ ...stops[0]!, distanceM: 120 },
				{ ...stops[1]!, distanceM: 340 },
			],
			nearbyDetails: new Map([['s1', 'Lines 24, 55']]),
			onClearNearby,
		} as never,
	});
	await waitFor(() =>
		expect(view.container.querySelector('[data-slot="record-near-bar"]')).not.toBeNull(),
	);
	expect(view.container.querySelector('[data-slot="record-near-bar"]')).toHaveTextContent(
		'Near 5333 Avenue Casgrain',
	);
	const nearby = view.container.querySelector('[data-slot="map-nearby-stops"]')!;
	// The near bar draws at once; the stop's reading follows the Record answer.
	await waitFor(() => expect(nearby).toHaveTextContent('31.2%'));
	expect(nearby).toHaveTextContent('120 m');
	const firstLink = nearby.querySelector('a[data-map-row-name]')!.getAttribute('href');
	expect(firstLink).toContain('/stop/s1?');
	expect(firstLink).toContain('frameMode=record');
	expect(firstLink).toContain('day_type=weekend');
	expect(firstLink).toContain('time_band=afternoon');

	await fireEvent.click(view.container.querySelector('[data-slot="record-near-bar"] button')!);
	expect(onClearNearby).toHaveBeenCalledOnce();
});

it('shows map-specific loading label while fetching a Record layer and handles focused stop fallback on corridor layers', async () => {
	const stops = [
		{ id: 's1', code: '51001', name: 'Berri / Sainte-Catherine', lon: -73.56, lat: 45.515 },
	];
	let resolveRecord!: (response: Response) => void;
	vi.stubGlobal(
		'fetch',
		vi.fn((url: string) =>
			url.startsWith('/api/corridor-map')
				? Promise.resolve(new Response(null, { status: 404 }))
				: new Promise<Response>((resolve) => {
						resolveRecord = resolve;
					}),
		),
	);
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			layer: 'corridors',
			locale: 'en',
			stops,
		} as never,
	});
	expect(view.container.querySelector('[data-slot="map-record-loading"]')).toHaveTextContent(
		'Loading schedule delay…',
	);
	resolveRecord(
		Response.json({
			measure: 'mean_time_lost',
			from_stop: [],
			to_stop: [],
			state: [],
			sample: [],
			value: [],
			evidence: { days_not_measured: [] },
		}),
	);
	await waitFor(() =>
		expect(view.container.querySelector('[data-slot="map-record-loading"]')).toBeNull(),
	);

	await view.rerender({
		...panelProps,
		layer: 'corridors',
		locale: 'en',
		stops,
		focusedStopRequest: { id: 's1', nonce: 1 },
	} as never);
	const fallback = await waitFor(() => {
		const card = view.container.querySelector('[data-slot="record-map-selection"]');
		expect(card).not.toBeNull();
		return card!;
	});
	expect(fallback).toHaveTextContent('Berri / Sainte-Catherine');
	expect(fallback.querySelector('a')?.getAttribute('href')).toContain('/stop/s1?');
});

it('scopes Late stops route fitBounds to active route and direction without leaking opposite-direction stops', async () => {
	const stops = [
		{ id: 'r24-0a', name: 'Route 24 Dir 0 A', lon: -73.58, lat: 45.51, routes: ['24'] },
		{ id: 'r24-0b', name: 'Route 24 Dir 0 B', lon: -73.56, lat: 45.52, routes: ['24'] },
		{ id: 'r24-1a', name: 'Route 24 Dir 1 Far', lon: -73.42, lat: 45.6, routes: ['24'] },
		{ id: 'r80-far', name: 'Route 80 Far', lon: -73.95, lat: 45.4, routes: ['80'] },
	];
	const requestedUrls: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			requestedUrls.push(url);
			return Response.json({
				measure: 'late',
				stop: ['r24-0a'],
				state: [3],
				sample: [40],
				value: [200],
				evidence: { days_not_measured: [] },
			});
		}),
	);
	const fitBounds = vi.fn();
	const map = { getContainer: () => document.createElement('div'), fitBounds };
	const routeDirections = {
		24: [
			{
				dir: 0,
				headsign: 'Eastbound',
				stops: [
					{ id: 'r24-0a', seq: 1 },
					{ id: 'r24-0b', seq: 2 },
				],
			},
			{
				dir: 1,
				headsign: 'Westbound',
				stops: [{ id: 'r24-1a', seq: 1 }],
			},
		],
	};
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			map,
			layer: 'stops',
			line: '24',
			lines: ['24'],
			readings: { direction: 0 },
			locale: 'en',
			stops,
			routeDirections,
		} as never,
	});
	await waitFor(() => expect(fitBounds).toHaveBeenCalledOnce());
	expect(fitBounds).toHaveBeenCalledWith(
		[
			[-73.58, 45.51],
			[-73.56, 45.52],
		],
		expect.objectContaining({ maxZoom: 15, duration: 0 }),
		{ cameraIntent: 'focus' },
	);
	const params = new URL(requestedUrls.at(-1)!, 'https://transit.example').searchParams;
	expect(params.get('lines')).toBe('["24"]');
	expect(params.get('direction')).toBe('0');
	expect(params.has('line')).toBe(false);
	// Opposite-direction stop r24-1a and other-route stop r80-far must not leak into rendered marks.
	const drawnIds = vi
		.mocked(attachRecordMap)
		.mock.lastCall![1].features.map((feature) => feature.properties.id);
	expect(drawnIds).toEqual(['r24-0a', 'r24-0b']);
	expect(view.container).not.toHaveTextContent('Route 24 Dir 1 Far');
});

it('queries lines and direction on Late stops when recordLine and recordDirection are set without lines[]', async () => {
	const stops = [
		{ id: 'r24-0a', name: 'Route 24 Dir 0 A', lon: -73.58, lat: 45.51, routes: ['24'] },
		{ id: 'r24-1a', name: 'Route 24 Dir 1 A', lon: -73.44, lat: 45.59, routes: ['24'] },
		{ id: 'r24-1b', name: 'Route 24 Dir 1 B', lon: -73.42, lat: 45.6, routes: ['24'] },
		{ id: 'r80-far', name: 'Route 80 Far', lon: -73.95, lat: 45.4, routes: ['80'] },
	];
	const requestedUrls: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			requestedUrls.push(url);
			return Response.json({
				measure: 'late',
				stop: ['r24-1a', 'r24-1b'],
				state: [3, 3],
				sample: [45, 55],
				value: [210, 340],
				evidence: { days_not_measured: [] },
			});
		}),
	);
	const fitBounds = vi.fn();
	const map = { getContainer: () => document.createElement('div'), fitBounds };
	const routeDirections = {
		24: [
			{ dir: 0, headsign: 'Eastbound', stops: [{ id: 'r24-0a', seq: 1 }] },
			{
				dir: 1,
				headsign: 'Westbound',
				stops: [
					{ id: 'r24-1a', seq: 1 },
					{ id: 'r24-1b', seq: 2 },
				],
			},
		],
	};
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			map,
			layer: 'stops',
			line: '24',
			lines: [],
			direction: '1',
			locale: 'en',
			stops,
			routeDirections,
		} as never,
	});
	await waitFor(() => expect(fitBounds).toHaveBeenCalledOnce());
	const params = new URL(requestedUrls.at(-1)!, 'https://transit.example').searchParams;
	expect(params.get('lines')).toBe('["24"]');
	expect(params.get('direction')).toBe('1');
	expect(params.has('line')).toBe(false);
	expect(fitBounds).toHaveBeenCalledWith(
		[
			[-73.44, 45.59],
			[-73.42, 45.6],
		],
		expect.objectContaining({ maxZoom: 15, duration: 0 }),
		{ cameraIntent: 'focus' },
	);
	const drawnIds = vi
		.mocked(attachRecordMap)
		.mock.lastCall![1].features.map((feature) => feature.properties.id);
	expect(drawnIds).toEqual(['r24-1a', 'r24-1b']);
	expect(view.container).not.toHaveTextContent('Route 24 Dir 0 A');
});

it('avoids opposite-direction leak while routeDirections is undefined and upgrades fitBounds once loaded', async () => {
	const stops = [
		{ id: 'r24-0a', name: 'Route 24 Dir 0 A', lon: -73.58, lat: 45.51, routes: ['24'] },
		{ id: 'r24-0b', name: 'Route 24 Dir 0 B', lon: -73.56, lat: 45.52, routes: ['24'] },
		{ id: 'r24-0c', name: 'Route 24 Dir 0 C', lon: -73.52, lat: 45.54, routes: ['24'] },
		{ id: 'r24-1a', name: 'Route 24 Dir 1 Far', lon: -73.4, lat: 45.62, routes: ['24'] },
	];
	answerWith({
		measure: 'late',
		stop: ['r24-0a', 'r24-0b'],
		state: [3, 3],
		sample: [40, 50],
		value: [200, 350],
		evidence: { days_not_measured: [] },
	});
	const fitBounds = vi.fn();
	const map = { getContainer: () => document.createElement('div'), fitBounds };
	const baseProps = {
		...panelProps,
		map,
		layer: 'stops',
		line: '24',
		lines: ['24'],
		readings: { direction: 0 },
		locale: 'en',
		stops,
	};
	const view = render(MapRecordPanelHarness, {
		props: {
			...baseProps,
			routeDirections: undefined,
		} as never,
	});
	await waitFor(() => expect(fitBounds).toHaveBeenCalledTimes(1));
	// While routeDirections is undefined under an active direction, only answer.stop appears (no dir-1 leak).
	expect(fitBounds).toHaveBeenLastCalledWith(
		[
			[-73.58, 45.51],
			[-73.56, 45.52],
		],
		expect.objectContaining({ maxZoom: 15, duration: 0 }),
		{ cameraIntent: 'focus' },
	);
	expect(
		vi.mocked(attachRecordMap).mock.lastCall![1].features.map((feature) => feature.properties.id),
	).toEqual(['r24-0a', 'r24-0b']);

	// Once routeDirections loads, unmeasured same-direction stop r24-0c joins and fitBounds upgrades once.
	const loadedDirections = {
		24: [
			{
				dir: 0,
				headsign: 'Eastbound',
				stops: [
					{ id: 'r24-0a', seq: 1 },
					{ id: 'r24-0b', seq: 2 },
					{ id: 'r24-0c', seq: 3 },
				],
			},
			{
				dir: 1,
				headsign: 'Westbound',
				stops: [{ id: 'r24-1a', seq: 1 }],
			},
		],
	};
	await view.rerender({
		...baseProps,
		routeDirections: loadedDirections,
	} as never);
	await waitFor(() => expect(fitBounds).toHaveBeenCalledTimes(2));
	expect(fitBounds).toHaveBeenLastCalledWith(
		[
			[-73.58, 45.51],
			[-73.52, 45.54],
		],
		expect.objectContaining({ maxZoom: 15, duration: 0 }),
		{ cameraIntent: 'focus' },
	);
	expect(
		vi.mocked(attachRecordMap).mock.lastCall![1].features.map((feature) => feature.properties.id),
	).toEqual(['r24-0a', 'r24-0b', 'r24-0c']);
	expect(view.container).not.toHaveTextContent('Route 24 Dir 1 Far');
});

it('yields zero marks instead of city-wide stops when partial routeDirections omits the active line and answer.stop is empty', async () => {
	const stops = [
		{ id: 'r24-a', name: 'Route 24 A', lon: -73.58, lat: 45.51, routes: ['24'] },
		{ id: 'r80-a', name: 'Route 80 A', lon: -73.95, lat: 45.4, routes: ['80'] },
	];
	answerWith({
		measure: 'late',
		stop: [],
		state: [],
		sample: [],
		value: [],
		evidence: { days_not_measured: [] },
	});
	const fitBounds = vi.fn();
	const map = { getContainer: () => document.createElement('div'), fitBounds };
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			map,
			layer: 'stops',
			line: '24',
			lines: ['24'],
			readings: { direction: 0 },
			locale: 'en',
			stops,
			routeDirections: {
				80: [{ dir: 0, headsign: 'North', stops: [{ id: 'r80-a', seq: 1 }] }],
			},
		} as never,
	});
	expect(await view.findByText('No locations are available for this selection.')).toBeVisible();
	expect(view.container).not.toHaveTextContent('Route 80 A');
	expect(fitBounds).not.toHaveBeenCalled();
});

it.each(['constructor', 'toString', '__proto__'] as const)(
	'handles a stops-layer line filter naming an inherited Object property (%s) without throwing',
	async (protoKey) => {
		const stops = [{ id: 'r80-a', name: 'Route 80 A', lon: -73.95, lat: 45.4, routes: ['80'] }];
		answerWith({
			measure: 'late',
			stop: [],
			state: [],
			sample: [],
			value: [],
			evidence: { days_not_measured: [] },
		});
		const fitBounds = vi.fn();
		const map = { getContainer: () => document.createElement('div'), fitBounds };
		const view = render(MapRecordPanelHarness, {
			props: {
				...panelProps,
				map,
				layer: 'stops',
				line: protoKey,
				lines: [protoKey],
				readings: { direction: 0 },
				locale: 'en',
				stops,
				routeDirections: {
					80: [{ dir: 0, headsign: 'North', stops: [{ id: 'r80-a', seq: 1 }] }],
				},
			} as never,
		});
		expect(await view.findByText('No locations are available for this selection.')).toBeVisible();
		expect(fitBounds).not.toHaveBeenCalled();
	},
);

it('forwards canonical day_type/time_band and legacy/custom hour cuts from the URL to /api/map-record', async () => {
	const requestedUrls: string[] = [];
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: string) => {
			requestedUrls.push(url);
			return Response.json({
				measure: 'late',
				stop: ['s1'],
				state: [3],
				sample: [40],
				value: [200],
				evidence: { days_not_measured: [] },
			});
		}),
	);
	const stops = [{ id: 's1', name: 'Stop 1', lon: -73.58, lat: 45.51 }];
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			layer: 'stops',
			locale: 'en',
			stops,
			url: new URL(
				'https://transit.example/map?frameMode=record&mapLayer=stops&day_type=weekday&time_band=morning',
			),
		} as never,
	});
	await waitFor(() => expect(requestedUrls).toHaveLength(1));
	const canonicalParams = new URL(requestedUrls[0]!, 'https://transit.example').searchParams;
	expect(canonicalParams.get('day_type')).toBe('weekday');
	expect(canonicalParams.get('hour_from')).toBe('5');
	expect(canonicalParams.get('hour_to')).toBe('9');

	await view.rerender({
		...panelProps,
		layer: 'stops',
		locale: 'en',
		stops,
		url: new URL(
			'https://transit.example/map?frameMode=record&mapLayer=stops&dayType=weekend&timeOfDay=22-6',
		),
	} as never);
	await waitFor(() => expect(requestedUrls).toHaveLength(2));
	const customParams = new URL(requestedUrls[1]!, 'https://transit.example').searchParams;
	expect(customParams.get('day_type')).toBe('weekend');
	expect(customParams.get('hour_from')).toBe('22');
	expect(customParams.get('hour_to')).toBe('6');
});

it.each([
	[
		'en',
		'Waiting for a turn. The map asks again in a few seconds.',
		'The record is temporarily unavailable.',
		'Try again',
	],
	[
		'fr',
		'En attente de votre tour. La carte redemande dans quelques secondes.',
		'Le bilan est temporairement indisponible.',
		'Réessayer',
	],
] as const)(
	'waits for a turn when the Record is busy, tells the map, then loads (%s)',
	async (locale, waitingText, unavailableText, tryAgain) => {
		vi.useFakeTimers();
		// No jitter: the steps land exactly on their seconds.
		const random = vi.spyOn(Math, 'random').mockReturnValue(0);
		try {
			const answer = {
				measure: 'late',
				stop: ['a'],
				state: [3],
				sample: [40],
				value: [300],
				evidence: { days_not_measured: [] },
			};
			const busy = () =>
				Response.json({ state: 'busy' }, { status: 503, headers: { 'retry-after': '8' } });
			let busyReplies = 1;
			const fetch = vi.fn(async (url: string) => {
				if (url.startsWith('/api/corridor-map')) return new Response(null, { status: 404 });
				if (busyReplies > 0) {
					busyReplies -= 1;
					return busy();
				}
				return Response.json(answer);
			});
			vi.stubGlobal('fetch', fetch);
			const onstatus = vi.fn();
			const ondata = vi.fn();
			const view = render(MapRecordPanelHarness, {
				props: {
					...panelProps,
					layer: 'stops',
					locale,
					stops: [{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 }],
					onstatus,
					ondata,
				} as never,
			});
			const record = () =>
				fetch.mock.calls.filter(([url]) => String(url).startsWith('/api/map-record'));

			await vi.advanceTimersByTimeAsync(0);
			expect(view.container.querySelector('[data-slot="map-record-waiting"]')).toHaveTextContent(
				waitingText,
			);
			expect(view.container.querySelector('[data-slot="map-record-unavailable"]')).toBeNull();
			expect(onstatus).toHaveBeenLastCalledWith({ text: waitingText, retry: null, busy: true });
			// The map shows this state at once rather than holding its loading screen.
			expect(ondata).toHaveBeenLastCalledWith(true);
			// The Record asked for 8 s: nothing is asked again before its turn.
			await vi.advanceTimersByTimeAsync(7_000);
			expect(record()).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1_000);
			expect(record()).toHaveLength(2);
			expect(view.container.querySelector('[data-slot="map-record-waiting"]')).toBeNull();
			expect(onstatus).toHaveBeenLastCalledWith(null);

			// Busy on every step (asks at 0, 8 and 23 s): the honest end state, and one way to ask
			// again once the last 8 s window has closed, at 31 s.
			busyReplies = 3;
			await view.rerender({
				...panelProps,
				period: { from: '2026-11-22', to: '2026-11-22', preset: null },
				layer: 'stops',
				locale,
				stops: [{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 }],
				onstatus,
			} as never);
			await vi.advanceTimersByTimeAsync(30_000);
			expect(
				view.container.querySelector('[data-slot="map-record-unavailable"]'),
			).toHaveTextContent(unavailableText);
			expect(onstatus).toHaveBeenLastCalledWith({
				text: unavailableText,
				retry: null,
				busy: false,
			});
			const button = Array.from(view.container.querySelectorAll('button')).find(
				(element) => element.textContent?.trim() === tryAgain,
			);
			expect(button).toBeDisabled();
			await vi.advanceTimersByTimeAsync(1_000);
			expect(button).toBeEnabled();
			expect(onstatus).toHaveBeenLastCalledWith({
				text: unavailableText,
				retry: expect.any(Function),
				busy: false,
			});
			expect(record()).toHaveLength(5);
			await fireEvent.click(button!);
			await vi.advanceTimersByTimeAsync(0);
			expect(view.container.querySelector('[data-slot="map-record-unavailable"]')).toBeNull();
			expect(record()).toHaveLength(6);
		} finally {
			random.mockRestore();
			vi.useRealTimers();
		}
	},
);

it('opens "Try again" once the last window has passed, even if the clock steps back meanwhile', async () => {
	vi.useFakeTimers();
	const random = vi.spyOn(Math, 'random').mockReturnValue(0);
	try {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				url.startsWith('/api/corridor-map')
					? new Response(null, { status: 404 })
					: Response.json({ state: 'busy' }, { status: 503, headers: { 'retry-after': '8' } }),
			),
		);
		const view = render(MapRecordPanelHarness, {
			props: {
				...panelProps,
				layer: 'stops',
				locale: 'en',
				stops: [{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 }],
			} as never,
		});
		// Asks at 0, 8 and 23 s; the last 8 s window closes at 31 s.
		await vi.advanceTimersByTimeAsync(23_000);
		const button = () =>
			Array.from(view.container.querySelectorAll('button')).find(
				(element) => element.textContent?.trim() === 'Try again',
			);
		expect(button()).toBeDisabled();
		// The wall clock steps back 5 s before the window closes.
		vi.setSystemTime(Date.now() - 5_000);
		await vi.advanceTimersByTimeAsync(8_000);
		expect(button()).toBeEnabled();
	} finally {
		random.mockRestore();
		vi.useRealTimers();
	}
});

it('holds "Try again" for the whole window on a second busy failure after the clock steps back', async () => {
	vi.useFakeTimers();
	const random = vi.spyOn(Math, 'random').mockReturnValue(0);
	try {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string) =>
				url.startsWith('/api/corridor-map')
					? new Response(null, { status: 404 })
					: Response.json({ state: 'busy' }, { status: 503, headers: { 'retry-after': '8' } }),
			),
		);
		const view = render(MapRecordPanelHarness, {
			props: {
				...panelProps,
				layer: 'stops',
				locale: 'en',
				stops: [{ id: 'a', name: 'Alpha', lon: -73.6, lat: 45.5 }],
			} as never,
		});
		const button = () =>
			Array.from(view.container.querySelectorAll('button')).find(
				(element) => element.textContent?.trim() === 'Try again',
			)!;
		// First failure: asks at 0, 8 and 23 s; "Try again" opens at 31 s.
		await vi.advanceTimersByTimeAsync(31_000);
		expect(button()).toBeEnabled();
		// The wall clock steps back by more than a whole cycle, then the visitor asks again.
		vi.setSystemTime(Date.now() - 60_000);
		await fireEvent.click(button());
		await vi.advanceTimersByTimeAsync(23_000);
		expect(button()).toBeDisabled();
		await vi.advanceTimersByTimeAsync(7_000);
		expect(button()).toBeDisabled();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(button()).toBeEnabled();
	} finally {
		random.mockRestore();
		vi.useRealTimers();
	}
});

it('reports fromFocus only while a URL-focused stop selection is active', async () => {
	answerWith({
		measure: 'late',
		stop: ['s1', 's2'],
		state: [3, 3],
		sample: [40, 50],
		value: [200, 350],
		evidence: { days_not_measured: [] },
	});
	const stops = [
		{ id: 's1', name: 'Alpha', lon: -73.58, lat: 45.51 },
		{ id: 's2', name: 'Beta', lon: -73.56, lat: 45.52 },
	];
	const onselectionchange = vi.fn();
	const map = { getContainer: () => document.createElement('div') };
	const view = render(MapRecordPanelHarness, {
		props: {
			...panelProps,
			map,
			layer: 'stops',
			locale: 'en',
			stops,
			focusedStopRequest: { id: 's1', nonce: 1 },
			onselectionchange,
		} as never,
	});
	await view.findByText('20.0%');
	expect(onselectionchange).toHaveBeenLastCalledWith('s1', true);

	// Clearing via Back drops both the selection and its focus origin.
	await fireEvent.click(view.getByRole('button', { name: 'Back' }));
	await waitFor(() => expect(onselectionchange).toHaveBeenLastCalledWith(null, false));

	// Selecting a stop directly from the map is not marked as link-focused.
	const onPick = vi.mocked(attachRecordMap).mock.lastCall![2];
	onPick('s2');
	await waitFor(() => expect(onselectionchange).toHaveBeenLastCalledWith('s2', false));
});
