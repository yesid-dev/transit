import { directionLabel } from '#lib/site/presenter.ts';
import { fireEvent, render, waitFor } from '@testing-library/svelte';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { createRawSnippet } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { getMapRoutes } from '#lib/providers/repositories/scheduleShapes.ts';
import { getRoute } from '#lib/providers/repositories/static.ts';
import { RouteFileSchema } from '#lib/schemas/route.ts';
import { attachRecordMap } from './recordMapLayers';
import MapRecordPanel from './MapRecordPanel.svelte';
import MapRecordPanelHarness from './__fixtures__/MapRecordPanelHarness.svelte';

vi.mock('#lib/live/boot.ts', () => ({ getV1Context: () => ({ provider: null }) }));
vi.mock('#lib/site/transitDisplayContext.ts', () => ({
	transitDisplay: () => ({ lineName: (id: string) => ({ label: id }), directionLabel }),
}));
vi.mock('#lib/providers/repositories/static.ts', () => ({ getRoute: vi.fn() }));
vi.mock('#lib/providers/repositories/scheduleShapes.ts', () => ({ getMapRoutes: vi.fn() }));
vi.mock('./recordMapLayers', () => ({ attachRecordMap: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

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
	const shaped = {
		...route,
		directions: [
			{
				...direction,
				shape: { type: 'LineString', coordinates: [straight[0], bend, straight[1]] },
			},
		],
	};
	const loadShapes = vi.mocked(getMapRoutes);
	let supplyShape!: (routes: [typeof shaped]) => void;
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
	const drawn = () => draw.mock.lastCall?.[1].features.find((f) => f.properties.state === 3);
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
	expect(drawn()?.geometry.coordinates).toEqual(straight);
	supplyShape([shaped]);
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
	['en', 'Transit has no archived timetable for 13 to 15 October 2026.'],
	['fr', 'Transit n’a pas d’horaire archivé pour la période du 13 au 15 octobre 2026.'],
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
				? 'est la plus longue attente en plus en vue : ligne 24 à Stop 300.'
				: 'is the longest extra wait in view: line 24 at Stop 300.',
		);
		expect(oncount).toHaveBeenLastCalledWith(301);
		expect(container.querySelector('[data-record-cap-note]')).toBeNull();
		const draw = vi.mocked(attachRecordMap).mock.lastCall!;
		expect(draw[1].features).toHaveLength(301);
		expect(draw[3].underlay).toBeUndefined();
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
					? 'est le plus grand ralentissement en vue : de Alpha à Bravo.'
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
				? 'est la vitesse la plus lente en vue : de Alpha à Bravo.'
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
