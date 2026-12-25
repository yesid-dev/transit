import { fireEvent, render, within } from '@testing-library/svelte';
import { createRawSnippet, tick, type ComponentProps } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from '$app/state';
import LineLive from '#lib/features/lines/LineLive.svelte';
import { mapEntryCopy } from '#lib/features/mapEntry/mapEntry.copy.ts';
import { WHOLE_POSTER } from '#lib/features/mapEntry/posterProjection.ts';
import NetworkLive from '#lib/features/network/NetworkLive.svelte';
import StopLive from '#lib/features/stops/StopLive.svelte';
import { parseCityId } from '#lib/engine/cityId.ts';
import { lineIdSchema, stopIdSchema } from '#lib/schemas/types.ts';
import { configureV1Runtime } from './runtime.ts';
import {
	captureDisplayState,
	feedState,
	type CaptureFeed,
	type CaptureSnapshot,
	type CaptureTripReport,
} from './captureSnapshot.ts';

const { trackMapOpen } = vi.hoisted(() => ({ trackMapOpen: vi.fn() }));
vi.mock('#lib/site/analytics.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/analytics.ts')>()),
	trackMapOpen,
}));

vi.mock('$app/state', () => ({
	page: {
		url: new URL('https://transit.yesid.dev/lines/10?provider=example-city&frameMode=live'),
		data: {
			provider: {
				inputs: {},
				labels: { en: { operator: 'Example Transit' } },
				download_licence: { source: { fr: 'd’Example Transit' } },
			},
		},
	},
}));

const CITY = parseCityId('example-city');
const LINE = lineIdSchema().parse('10');
const STOP = stopIdSchema().parse('S1');
const NOW = Date.parse('2026-06-21T12:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
const URL_BASE = new URL('https://transit.yesid.dev/lines/10?provider=example-city&frameMode=live');
const heading = createRawSnippet(() => ({ render: () => '<h1>Line 10</h1>' }));

function feed(family: CaptureFeed['family'], overrides: Partial<CaptureFeed> = {}): CaptureFeed {
	return {
		family,
		captured_at: ago(10),
		source_at: ago(10),
		fresh_for_seconds: 60,
		source_lag_seconds: 0,
		read_failed: false,
		expected_every_seconds: 30,
		...overrides,
	};
}

function snapshot(vehicleFeed?: CaptureFeed): CaptureSnapshot {
	return {
		version: 2,
		city: CITY,
		published_at: ago(5),
		stable_vehicle_ids: true,
		feeds: vehicleFeed ? { vehicle_positions: vehicleFeed } : {},
		vehicle_positions: [],
		alerts: [],
		scheduled_now: null,
		non_responding: null,
		cancelled_now: null,
		non_responding_by_route: null,
		silent_trips: null,
		by_route_type: null,
		schedule: null,
	};
}

function tripReport(tripFeed: CaptureFeed): CaptureTripReport {
	return {
		version: 2,
		city: CITY,
		feed: tripFeed,
		trip_updates: [],
	};
}

let restoreRuntime: (() => void) | null = null;

beforeEach(() => {
	trackMapOpen.mockClear();
	vi.useFakeTimers();
	vi.setSystemTime(NOW);
	restoreRuntime = configureV1Runtime({
		clock: {
			get serverNow() {
				return NOW;
			},
			noteServerEpochMs: () => {},
			subscribe: () => () => {},
		},
	});
});

afterEach(() => {
	restoreRuntime?.();
	restoreRuntime = null;
	vi.useRealTimers();
});

describe('LineLive capture-state parity with c30d15cf, no-data wording and stamp age', () => {
	const cases = [
		{
			name: 'not_tracked (no feed entry)',
			feed: undefined,
			oldState: 'not_tracked',
			oldMark: 'no_live_data',
			mark: 'no_live_data',
			sentence: 'Live vehicle positions are temporarily unavailable.',
			stamp: null,
		},
		{
			name: 'no_live_data (never captured)',
			feed: feed('vehicle_positions', { captured_at: null, source_at: null }),
			oldState: 'no_live_data',
			oldMark: 'no_live_data',
			mark: 'no_live_data',
			sentence: 'Live vehicle positions are temporarily unavailable.',
			stamp: null,
		},
		{
			name: 'refresh_unavailable (current but unread)',
			feed: feed('vehicle_positions', { read_failed: true }),
			oldState: 'refresh_unavailable',
			oldMark: 'no_live_data',
			mark: 'no_live_data',
			sentence: 'Live vehicle positions are temporarily unavailable.',
			stamp: 'Live · updated 10\u00a0s ago',
		},
		{
			name: 'stale (unknown cause, hides rows)',
			feed: feed('vehicle_positions', { captured_at: ago(600), source_at: ago(600) }),
			oldState: 'stale',
			oldMark: 'not_reporting',
			mark: 'not_reporting',
			sentence: 'Live data is late. Last update: 10\u00a0minutes ago.',
			stamp: 'Live · updated 10\u00a0minutes ago · not current',
		},
		{
			name: 'stale with frozen source_at (stamp and notice agree)',
			feed: feed('vehicle_positions', { captured_at: ago(10), source_at: ago(600) }),
			oldState: 'stale',
			oldMark: 'not_reporting',
			mark: 'not_reporting',
			sentence: 'Live data is late. Last update: 10\u00a0minutes ago.',
			stamp: 'Live · updated 10\u00a0minutes ago · not current',
		},
		{
			name: 'unknown (future capture time: unknown age, stamp shows no age)',
			feed: feed('vehicle_positions', { captured_at: ago(-600), source_at: ago(-600) }),
			oldState: 'unknown',
			oldMark: 'no_live_data',
			mark: 'not_reporting',
			sentence: 'Live data is late, and its last update time is unknown.',
			stamp: 'Live · update time unknown · not current',
		},
		{
			name: 'live (no vehicles on known line)',
			feed: feed('vehicle_positions'),
			oldState: 'live',
			oldMark: null,
			mark: null,
			sentence: 'No vehicle is reporting on this line now.',
			stamp: 'Live · updated 10\u00a0s ago',
		},
	] as const;

	it.each(cases)('$name', ({ feed: entry, oldState, mark, sentence, stamp }) => {
		const snap = snapshot(entry);
		expect(captureDisplayState(entry, NOW, snap.published_at)).toBe(oldState);
		const view = render(LineLive, {
			props: {
				heading,
				line: LINE,
				name: 'Line 10',
				city: CITY,
				locale: 'en',
				url: URL_BASE,
				operator: 'Example Transit',
				timeZone: 'America/Toronto',
				scheduleOnly: false,
				knownLine: true,
				tracksVehicles: false,
				hasAlerts: false,
				mainStops: [],
				realTime: true,
				mapPicture: null,
				capture: snap,
				trips: null,
				record: null,
				stopNames: {},
				headsigns: {},
				predictionHeadsigns: {},
			},
		});
		const answer = view.container.querySelector('#line-detail-profile')!;
		expect(
			answer.querySelector('[data-record-state]')?.getAttribute('data-record-state') ?? null,
		).toBe(mark);
		expect(answer.textContent).toContain(sentence);
		expect(answer.textContent).not.toMatch(/\bShowing\b/);
		expect(answer.querySelector('[data-slot="stamp"]')?.textContent?.trim() ?? null).toBe(stamp);
	});
});

describe('the map entry card on Line Live', () => {
	const vehicle = (id: string, delay: number, stop: string | null, trip: string | null = id) => ({
		id,
		vehicle_id: id,
		route_id: LINE,
		trip_id: trip,
		direction_id: null,
		stop_id: stop,
		observed_at: ago(5),
		delay,
		latitude: 45.5,
		longitude: -73.6,
	});
	const capture = (...vehicles: ReturnType<typeof vehicle>[]) =>
		({
			...snapshot(feed('vehicle_positions')),
			feeds: {
				vehicle_positions: feed('vehicle_positions'),
				trip_updates: feed('trip_updates'),
			},
			vehicle_positions: vehicles,
		}) as unknown as CaptureSnapshot;
	const unasked = { kind: 'unconfigured' };
	const punctuality = (answer: unknown) => ({
		city: CITY,
		line: LINE,
		period: { from: '2026-06-14', to: '2026-06-20' },
		directionalFrequency: unasked,
		sections: [
			{ section: 'punctuality', answer },
			{ section: 'frequency', answer: unasked },
			{ section: 'boundaries', answer: unasked },
		],
	});
	const measure = (state: string, classified: number) => ({
		kind: 'answer',
		answer: {
			form: 'measure',
			state,
			state_text: { en: state, fr: state },
			evidence: { counts: { classified } },
		},
	});
	const show = (props: Record<string, unknown>) =>
		render(LineLive, {
			props: {
				heading,
				line: LINE,
				name: 'Line 10',
				city: CITY,
				locale: 'en',
				url: URL_BASE,
				operator: 'Example Transit',
				timeZone: 'America/Toronto',
				scheduleOnly: false,
				knownLine: true,
				tracksVehicles: false,
				hasAlerts: false,
				mainStops: [],
				realTime: true,
				mapPicture: null,
				capture: capture(),
				trips: null,
				record: null,
				stopNames: { [STOP]: 'Main & 1st' },
				headsigns: {},
				predictionHeadsigns: {},
				...props,
			} as unknown as ComponentProps<typeof LineLive>,
		});
	const card = (view: ReturnType<typeof show>) =>
		view.container.querySelector<HTMLElement>('[data-slot="map-entry"]');

	it('names the latest vehicle of the page’s own list', () => {
		const view = show({ capture: capture(vehicle('1', 330, null), vehicle('2', 510, STOP)) });
		expect(card(view)).toHaveTextContent('Furthest behind: 8.5 min, next stop Main & 1st');
		expect(view.container.querySelector('#line-detail-live')?.textContent).toContain('8.5 min');
	});

	it('shows its static line at once, and goes only when the line is timetable only', async () => {
		const quiet = capture(vehicle('1', 0, null, null));
		for (const [answer, shown] of [
			[measure('measured', 900), true],
			[{ kind: 'busy' }, true],
			[measure('not_measured', 0), false],
		] as const) {
			const pending = Promise.withResolvers<unknown>();
			const view = show({ record: punctuality(pending.promise), capture: quiet });
			expect(card(view)).toHaveTextContent('Where its vehicles are');
			pending.resolve(answer);
			await vi.waitFor(() => expect(card(view) !== null).toBe(shown));
			view.unmount();
		}
	});

	it('stays the same card when the capture and then the record arrive', async () => {
		const [captured, answered] = [Promise.withResolvers(), Promise.withResolvers()];
		const view = show({ capture: captured.promise, record: punctuality(answered.promise) });
		const first = card(view);
		expect(first).toHaveTextContent('Where its vehicles are');
		captured.resolve(capture(vehicle('1', 510, STOP, null)));
		await vi.waitFor(() => expect(first).toHaveTextContent('Furthest behind: 8.5 min'));
		expect(
			view.container.querySelector('#line-detail-profile [data-record-pending]'),
		).not.toBeNull();
		answered.resolve(measure('measured', 900));
		await vi.waitFor(() =>
			expect(view.container.querySelector('#line-detail-profile [data-record-pending]')).toBeNull(),
		);
		expect(card(view)).toBe(first);
	});

	it('says nothing of the predictions while only they have arrived', async () => {
		const view = show({
			capture: new Promise(() => {}),
			trips: Promise.resolve(tripReport(feed('trip_updates'))),
			mainStops: [{ id: STOP, name: 'Main & 1st', code: '1001' }],
		});
		await tick();
		await tick();
		const predictions = view.container.querySelector('#line-detail-directions')!;
		expect(predictions.querySelector('[data-record-pending]')).not.toBeNull();
		expect(predictions).not.toHaveTextContent('No current prediction');
	});

	it('is absent without real-time data, published positions, or a measured record', () => {
		const inputs = page.data.provider!.inputs;
		expect(card(show({ realTime: false }))).toBeNull();
		inputs.vehicle_positions = false;
		expect(card(show({}))).toBeNull();
		delete (inputs as Partial<typeof inputs>).vehicle_positions;
		// Timetable only: its record has no arrival to count, and no vehicle is on a trip now.
		const record = punctuality(measure('not_measured', 0));
		expect(card(show({ record, capture: capture(vehicle('1', 0, null, null)) }))).toBeNull();
		expect(card(show({ record, capture: capture(vehicle('1', 0, null)) }))).not.toBeNull();
	});
});

describe('StopLive capture-state parity with c30d15cf, not-published precedence and stamp age', () => {
	const cases = [
		{
			name: 'not_tracked (null report, published)',
			report: null,
			tripUpdatesPublished: true,
			oldState: 'not_tracked',
			mark: 'no_live_data',
			sentence: 'Live predictions for this stop are temporarily unavailable.',
			stamp: null,
		},
		{
			name: 'no_live_data (never captured, published)',
			report: tripReport(feed('trip_updates', { captured_at: null, source_at: null })),
			tripUpdatesPublished: true,
			oldState: 'no_live_data',
			mark: 'no_live_data',
			sentence: 'Live predictions for this stop are temporarily unavailable.',
			stamp: null,
		},
		{
			name: 'not published comes before stale',
			report: tripReport(feed('trip_updates', { captured_at: ago(600), source_at: ago(600) })),
			tripUpdatesPublished: false,
			oldState: 'stale',
			mark: 'not_tracked',
			sentence: 'Example Transit does not publish live arrival predictions.',
			stamp: null,
		},
		{
			name: 'stale (hides predictions, says Last update)',
			report: tripReport(feed('trip_updates', { captured_at: ago(600), source_at: ago(600) })),
			tripUpdatesPublished: true,
			oldState: 'stale',
			mark: 'not_reporting',
			sentence: 'Live data is late. Last update: 10\u00a0minutes ago.',
			stamp: 'Live · updated 10\u00a0minutes ago · not current',
		},
		{
			name: 'stale with older source_at than captured_at (stamp and notice agree)',
			report: tripReport(feed('trip_updates', { captured_at: ago(10), source_at: ago(600) })),
			tripUpdatesPublished: true,
			oldState: 'stale',
			mark: 'not_reporting',
			sentence: 'Live data is late. Last update: 10\u00a0minutes ago.',
			stamp: 'Live · updated 10\u00a0minutes ago · not current',
		},
		{
			name: 'unknown (future capture time: stamp shows no age)',
			report: tripReport(feed('trip_updates', { captured_at: ago(-600), source_at: ago(-600) })),
			tripUpdatesPublished: true,
			oldState: 'unknown',
			mark: 'not_reporting',
			sentence: 'Live data is late, and its last update time is unknown.',
			stamp: 'Live · update time unknown · not current',
		},
		{
			name: 'live with empty predictions',
			report: tripReport(feed('trip_updates')),
			tripUpdatesPublished: true,
			oldState: 'live',
			mark: null,
			sentence: 'No vehicle is predicted now.',
			stamp: 'Live · updated 10\u00a0s ago',
		},
	] as const;

	it.each(cases)('$name', ({ report, tripUpdatesPublished, oldState, mark, sentence, stamp }) => {
		expect(feedState(report?.feed, NOW)).toBe(oldState);
		const view = render(StopLive, {
			props: {
				id: STOP,
				code: '1001',
				lines: [LINE],
				realTime: true,
				mapPicture: null,
				name: 'Main & 1st',
				operator: 'Example Transit',
				locale: 'en',
				city: CITY,
				url: URL_BASE,
				timeZone: 'America/Toronto',
				capture: snapshot(feed('vehicle_positions')),
				trips: report,
				scheduleOnly: false,
				tripUpdatesPublished,
				hasAlerts: false,
				heading,
			},
		});
		const answer = view.container.querySelector('#stop-detail-departures')!;
		const predictions = view.container.querySelector('[data-slot="stop-live-predictions"]')!;
		const markOf = (part: Element) =>
			part.querySelector('[data-record-state]')?.getAttribute('data-record-state') ?? null;
		expect(markOf(answer)).toBe(mark);
		expect(markOf(predictions)).toBe(mark);
		expect(answer.textContent).toContain(sentence);
		// The card below says the same thing: a late feed by its mark, anything else in words.
		if (mark !== 'not_reporting') expect(predictions.textContent).toContain(sentence);
		expect(predictions.textContent).not.toMatch(/No live data|not tracked in this city/);
		expect(answer.textContent).not.toMatch(/\bShowing\b/);
		expect(answer.querySelector('[data-slot="stamp"]')?.textContent?.trim() ?? null).toBe(stamp);
		// The map entry card keeps its static line without a prediction, and needs a feed of them.
		const card = view.container.querySelector('[data-slot="map-entry"]');
		expect(card !== null).toBe(tripUpdatesPublished);
		if (card) {
			expect(answer.nextElementSibling).toBe(card);
			expect(card.textContent).toContain('Vehicles on their way to this stop');
		}
	});
});

describe('NetworkLive capture-state parity with c30d15cf and no-data wording', () => {
	const cases = [
		{
			name: 'not_tracked (no feed entry)',
			feed: undefined,
			oldState: 'not_tracked',
			mark: 'no_live_data',
			sentence: 'No live data',
		},
		{
			name: 'no_live_data (never captured)',
			feed: feed('vehicle_positions', { captured_at: null, source_at: null }),
			oldState: 'no_live_data',
			mark: 'no_live_data',
			sentence: 'No live data',
		},
		{
			name: 'refresh_unavailable (current but unread)',
			feed: feed('vehicle_positions', { read_failed: true }),
			oldState: 'refresh_unavailable',
			mark: 'no_live_data',
			sentence: 'No live data',
		},
		{
			name: 'stale (hides counts, says Last update)',
			feed: feed('vehicle_positions', { captured_at: ago(600), source_at: ago(600) }),
			oldState: 'stale',
			mark: 'not_reporting',
			sentence: 'Live data is late. Last update: 10\u00a0minutes ago.',
		},
		{
			name: 'stale unreadable (hides counts, says Last readable update)',
			feed: feed('vehicle_positions', {
				captured_at: ago(600),
				source_at: ago(600),
				attempted_at: ago(5),
				attempt_failure: 'source_unreadable',
			}),
			oldState: 'stale',
			mark: 'not_reporting',
			sentence:
				'Example Transit published a live file that could not be read. Last readable update: 10\u00a0minutes ago.',
		},
		{
			name: 'unknown (future capture time)',
			feed: feed('vehicle_positions', { captured_at: ago(-600), source_at: ago(-600) }),
			oldState: 'unknown',
			mark: 'not_reporting',
			sentence: 'Live data is late, and its last update time is unknown.',
		},
	] as const;

	it.each(cases)('$name', ({ feed: entry, oldState, mark, sentence }) => {
		const snap = snapshot(entry);
		expect(captureDisplayState(entry, NOW, snap.published_at)).toBe(oldState);
		const view = render(NetworkLive, {
			props: {
				capture: snap,
				subject: 'Example City',
				operator: 'Example Transit',
				healthLink: '/status?provider=example-city&frameMode=live',
				locale: 'en',
				city: CITY,
				schedule: null,
				url: URL_BASE,
			},
		});
		const answer = view.container.querySelector('[data-slot="screen-answer"]')!;
		expect(answer.querySelector('[data-record-state]')?.getAttribute('data-record-state')).toBe(
			mark,
		);
		expect(answer.textContent).toContain(sentence);
		expect(answer.textContent).not.toMatch(/\bShowing\b/);
	});

	const picture = {
		posters: { light: '/map/light.avif', dark: '/map/dark.avif' },
		frame: WHOLE_POSTER,
	};
	const liveFleet = (delays: readonly (number | null)[]): CaptureSnapshot => ({
		...snapshot(feed('vehicle_positions')),
		feeds: { vehicle_positions: feed('vehicle_positions'), trip_updates: feed('trip_updates') },
		vehicle_positions: delays.map((delay, i) => ({
			id: `r-${i}` as never,
			vehicle_id: `v-${i}` as never,
			route_id: LINE,
			trip_id: `t-${i}` as never,
			start_date: null,
			start_time: null,
			direction_id: 0,
			status: 1,
			delay,
			stop_id: null,
			stop_sequence: null,
			occupancy: null,
			occupancy_percentage: null,
			latitude: 45.5,
			longitude: -73.6,
			bearing: null,
			speed_mps: null,
			observed_at: ago(10),
		})),
	});
	const base = {
		subject: 'Example City',
		operator: 'Example Transit',
		healthLink: '/status?provider=example-city&frameMode=live',
		city: CITY,
		schedule: null,
	};

	it.each(['en', 'fr'] as const)(
		'places the live map entry card after the answer, keeps controls, updates fact, and tracks clicks (%s)',
		async (locale) => {
			const params =
				'provider=example-city&frameMode=live&period=28-days&recordFrom=2026-11-08&recordTo=2026-11-14&day_type=weekend&time_band=evening&route_type=3';
			const url = new URL(`https://transit.test${locale === 'fr' ? '/fr' : ''}/network?${params}`);
			const pending = new Promise<CaptureSnapshot | null>(() => {});
			const { container, rerender } = render(NetworkLive, {
				props: { ...base, locale, url, capture: pending, mapPicture: picture },
			});
			const words = mapEntryCopy[locale].network.live;
			const door = () =>
				within(container.querySelector('[data-slot="map-entry"]')!).getByRole('link', {
					name: words.title,
				});
			expect(
				container.querySelector('[data-slot="map-entry"]')?.previousElementSibling,
			).toHaveAttribute('data-slot', 'screen-answer');
			expect(door()).toHaveAccessibleDescription(words.line);
			const target = new URL(door().getAttribute('href')!, url);
			expect(target.pathname).toBe(locale === 'fr' ? '/fr/map' : '/map');
			expect(target.searchParams.toString()).toBe(params);

			await rerender({ capture: liveFleet([0, 420, 480, null]) });
			expect(door()).toHaveAccessibleDescription(
				locale === 'fr' ? '2 véhicules en retard' : '2 vehicles late now',
			);
			await fireEvent.click(door());
			expect(trackMapOpen).toHaveBeenCalledExactlyOnceWith('live', 'network');

			await rerender({ capture: liveFleet([0, 0]) });
			expect(door()).toHaveAccessibleDescription(mapEntryCopy[locale].noneLate);

			await rerender({ capture: liveFleet([null, null]) });
			expect(door()).toHaveAccessibleDescription(words.line);
		},
	);

	it('omits the live map entry card without a city or live mode, and renders words-only without a poster', () => {
		const url = new URL('https://transit.test/network?provider=example-city&frameMode=live');
		const noCity = render(NetworkLive, {
			props: { ...base, locale: 'en', url, city: null, capture: liveFleet([420]) },
		});
		expect(noCity.container.querySelector('[data-slot="map-entry"]')).toBeNull();
		const noLiveMode = render(NetworkLive, {
			props: {
				...base,
				locale: 'en',
				url,
				capture: liveFleet([420]),
				modeNotice: { short: 'No live data', long: 'No real-time data for this type.' },
			},
		});
		expect(noLiveMode.container.querySelector('[data-slot="map-entry"]')).toBeNull();
		expect(noLiveMode.container.querySelector('a[href*="/map"]')).toBeNull();
		const wordsOnly = render(NetworkLive, {
			props: { ...base, locale: 'en', url, capture: liveFleet([420]) },
		});
		expect(wordsOnly.container.querySelector('[data-slot="map-entry"]')).not.toBeNull();
		expect(wordsOnly.container.querySelector('[data-slot="map-entry"] img')).toBeNull();
	});
});
