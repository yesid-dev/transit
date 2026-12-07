import { afterEach, expect, it, vi } from 'vitest';
import { captureAlerts, captureNetwork, captureVehicles } from '#lib/live/captureProjection.ts';
import { captureSnapshotSchema } from '#lib/live/captureSnapshot.ts';
import { AlertsFileSchema } from '#lib/schemas/alerts.ts';
import { ManifestSchema } from '#lib/schemas/manifest.ts';
import { liveSummary, liveSummarySchema } from './liveSummary';
import {
	liveSummaryReader,
	liveSummaryReaderFor,
	summaryAlertCount,
	summaryLateLines,
} from './liveSummaryReader';
import { lateLines } from './overviewRecord';
import { defined } from '../../../tests/defined.ts';

const now = Date.now();
const stamp = new Date(now).toISOString();
const feed = (family: string) => ({
	family,
	captured_at: stamp,
	source_at: stamp,
	fresh_for_seconds: 60,
	source_lag_seconds: 0,
	read_failed: false,
});

// Delays in seconds: four lines, ties on the late count, one vehicle without a line.
const delays: [string | null, number | null][] = [
	['51', 420],
	['51', 600],
	['51', 0],
	['24', 900],
	['24', 380],
	['24', -30],
	['90', 1200],
	['90', 60],
	['105', 700],
	['105', 30],
	['7', null],
	[null, 800],
];

function capture(city: string, withAlerts = true) {
	return {
		version: 2,
		city,
		published_at: stamp,
		stable_vehicle_ids: true,
		feeds: {
			vehicles: feed('vehicle_positions'),
			trips: feed('trip_updates'),
			...(withAlerts ? { alerts: feed('alerts') } : {}),
		},
		vehicle_positions: delays.map(([route, delay], index) => ({
			id: `report-${index}`,
			vehicle_id: `4000${index}`,
			trip_id: `trip-${index}`,
			start_date: null,
			start_time: null,
			route_id: route,
			direction_id: 0,
			latitude: 45.5,
			longitude: -73.6,
			bearing: null,
			speed_mps: null,
			stop_id: null,
			stop_sequence: null,
			status: 2,
			occupancy: index % 3,
			occupancy_percentage: null,
			observed_at: stamp,
			delay,
		})),
		alerts: withAlerts
			? ['detour', 'elevator', 'snow'].map((id) => ({
					id,
					header: { fr: `Avis ${id}`, en: `Notice ${id}` },
					description: { fr: 'Texte long', en: 'Long text' },
					url: {},
					cause: null,
					effect: null,
					severity: null,
					routes: ['51'],
					stops: [],
					periods: [[stamp, null]],
				}))
			: null,
		scheduled_now: 14,
		non_responding: 2,
		cancelled_now: 1,
	};
}

const manifest = ManifestSchema.parse({
	provider: 'stm',
	display_name: 'STM',
	bbox: [],
	attribution: '',
	dataset_version: 'demo',
	labels: {},
	surfaces: [],
	files: { live: { generated_utc: stamp, ttl_s: 30 } },
});

afterEach(() => vi.unstubAllGlobals());

it('carries the same figures the full capture gives the card', () => {
	const snapshot = captureSnapshotSchema.parse(capture('stm'));
	const summary = liveSummary(snapshot, now);
	const vehicles = captureVehicles(snapshot, now).vehicles;
	const alerts = captureAlerts(snapshot, now);

	expect(summary.network).toEqual({
		...captureNetwork(snapshot, now),
		late_lines: lateLines(vehicles),
	});
	// Worked by hand: 51 and 24 have two late vehicles each, 90 and 105 one each; ties by id.
	expect(summary.network.late_lines).toEqual([
		{ id: '24', late: 2, total: 3 },
		{ id: '51', late: 2, total: 3 },
		{ id: '105', late: 1, total: 2 },
	]);
	expect(summary.network.vehicles_in_service).toBe(delays.length);
	expect(summary.alerts?.alert_count).toBe(3);
	expect(summaryAlertCount(summary.alerts)).toBe(alerts.alerts.length);
	expect(summary.alerts).toEqual({ ...alerts, alerts: [], alert_count: 3 });
	// What crosses the wire reads back unchanged in the browser.
	expect(liveSummarySchema.parse(JSON.parse(JSON.stringify(summary)))).toEqual(summary);
});

it('leaves the alerts out when the capture has no alerts feed', () => {
	const summary = liveSummary(captureSnapshotSchema.parse(capture('stm', false)), now);
	expect(summary.alerts).toBeNull();
	expect(summaryAlertCount(summary.alerts)).toBeUndefined();
	expect(summary.network.late_lines).toHaveLength(3);
});

it('asks the summary once per refresh for both families', async () => {
	const summary = liveSummary(captureSnapshotSchema.parse(capture('stm')), now);
	const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
		Response.json(summary),
	);
	vi.stubGlobal('fetch', request);
	const signal = new AbortController().signal;
	const onPollDelayMs = vi.fn();
	const context = { manifest, signal, onPollDelayMs, requestCache: 'no-cache' as const };

	const [network, alerts] = await Promise.all([
		liveSummaryReader.network(context),
		liveSummaryReader.alerts(context),
	]);

	expect(request).toHaveBeenCalledTimes(1);
	expect(request).toHaveBeenCalledWith('/api/live-summary?city=stm', {
		signal,
		cache: 'no-cache',
	});
	expect(onPollDelayMs).toHaveBeenCalledWith(30_000);
	expect(summaryLateLines(network)).toEqual(summary.network.late_lines);
	expect(network.status_dist).toEqual(summary.network.status_dist);
	expect(summaryAlertCount(alerts)).toBe(3);
});

it.each([
	['missing', () => Response.json({ state: 'unavailable' }, { status: 503 })],
	['from another city', () => Response.json({ version: 1, city: 'other' })],
])('works the same figures out of the full capture when the summary is %s', async (_, reply) => {
	const body = capture('stm');
	const request = vi.fn(async (url: RequestInfo | URL) =>
		String(url).startsWith('/api/live-summary?') ? reply() : Response.json(body),
	);
	vi.stubGlobal('fetch', request);
	const context = { manifest, signal: new AbortController().signal };

	const [network, alerts] = await Promise.all([
		liveSummaryReader.network(context),
		liveSummaryReader.alerts(context),
	]);

	const expected = liveSummary(captureSnapshotSchema.parse(body), now);
	expect(summaryLateLines(network)).toEqual(expected.network.late_lines);
	expect(network.vehicles_in_service).toBe(expected.network.vehicles_in_service);
	expect(summaryAlertCount(alerts)).toBe(3);
	// One full capture read serves both families, as the full reader does.
	expect(request.mock.calls.filter(([url]) => String(url).startsWith('/api/live?'))).toHaveLength(
		1,
	);
});

it('counts the notices in effect now once each, as Service alerts does live', async () => {
	const body = capture('stm');
	const later = new Date(now + 3_600_000).toISOString();
	const detour = defined(body.alerts?.[0], 'the detour notice');
	body.alerts!.push(
		// A reissue of the detour under another ID is the same notice.
		{ ...detour, id: 'detour-reissue' },
		// A notice that starts in an hour is not in effect now.
		{
			...detour,
			id: 'tomorrow',
			header: { fr: 'Plus tard', en: 'Later' },
			periods: [[later, null]],
		},
	);
	const summary = liveSummary(captureSnapshotSchema.parse(body), now);
	expect(summary.alerts?.alert_count).toBe(3);

	// The fallback reads the published alerts file and agrees.
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: RequestInfo | URL) =>
			String(url).startsWith('/api/live-summary?')
				? Response.json({ state: 'unavailable' }, { status: 503 })
				: Response.json(body),
		),
	);
	const alerts = await liveSummaryReader.alerts({ manifest, signal: new AbortController().signal });
	expect(summaryAlertCount(alerts)).toBe(3);
});

it('reads the alerts as unavailable when the summary has none', async () => {
	const summary = liveSummary(captureSnapshotSchema.parse(capture('stm', false)), now);
	vi.stubGlobal(
		'fetch',
		vi.fn(async () => Response.json(summary)),
	);
	await expect(
		liveSummaryReader.alerts({ manifest, signal: new AbortController().signal }),
	).rejects.toThrow('Alerts unavailable');
});

// The same capture with each vehicle's type and per-type trip totals: line 7 is a metro line.
function typedCapture() {
	const body = capture('stm');
	return {
		...body,
		vehicle_positions: body.vehicle_positions.map((vehicle) => ({
			...vehicle,
			route_type: vehicle.route_id === '7' ? 1 : vehicle.route_id ? 3 : null,
		})),
		by_route_type: {
			'1': { scheduled_now: 3, non_responding: 1, cancelled_now: 0 },
			'3': { scheduled_now: 11, non_responding: 1, cancelled_now: 1 },
		},
	};
}

it('counts only the chosen vehicle type in the summary', () => {
	const snapshot = captureSnapshotSchema.parse(typedCapture());
	const bus = liveSummary(snapshot, now, 3);
	expect(bus.network.vehicles_in_service).toBe(10);
	expect([bus.network.scheduled_now, bus.network.non_responding]).toEqual([11, 1]);
	expect(bus.network.cancelled_now).toBe(1);
	expect(bus.network.late_lines.map(({ id }) => id)).toEqual(['24', '51', '105']);

	const metro = liveSummary(snapshot, now, 1);
	expect(metro.network.vehicles_in_service).toBe(1);
	expect([metro.network.scheduled_now, metro.network.non_responding]).toEqual([3, 1]);
	expect(metro.network.late_lines).toEqual([]);

	// A type with nothing scheduled now reads zero, not unknown.
	const tram = liveSummary(snapshot, now, 0);
	expect(tram.network.vehicles_in_service).toBe(0);
	expect([tram.network.scheduled_now, tram.network.non_responding]).toEqual([0, 0]);
	// The alerts stay the city's: an agency's notices are not split by vehicle type.
	expect(bus.alerts?.alert_count).toBe(3);
	expect(liveSummarySchema.parse(JSON.parse(JSON.stringify(bus)))).toEqual(bus);
});

it('leaves trip totals unknown for a type when the capture predates per-type totals', () => {
	const summary = liveSummary(captureSnapshotSchema.parse(capture('stm')), now, 3);
	expect(summary.network.scheduled_now).toBeNull();
	expect(summary.network.non_responding).toBeNull();
	// Vehicles published before they carried a type match no type.
	expect(summary.network.vehicles_in_service).toBe(0);
});

it('asks the summary for the chosen vehicle type', async () => {
	const summary = liveSummary(captureSnapshotSchema.parse(typedCapture()), now, 3);
	const request = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
		Response.json(summary),
	);
	vi.stubGlobal('fetch', request);
	const signal = new AbortController().signal;
	const network = await liveSummaryReaderFor(3).network({ manifest, signal });
	expect(request).toHaveBeenCalledWith('/api/live-summary?city=stm&route_type=3', {
		signal,
		cache: undefined,
	});
	expect(network.vehicles_in_service).toBe(10);
});

it('places older vehicles by their line when it falls back to the full capture', async () => {
	vi.stubGlobal(
		'fetch',
		vi.fn(async (url: RequestInfo | URL) =>
			String(url).startsWith('/api/live-summary?')
				? Response.json({ state: 'unavailable' }, { status: 503 })
				: Response.json(capture('stm')),
		),
	);
	const lines = new Map([
		['7', 1],
		['51', 3],
		['24', 3],
		['90', 3],
		['105', 3],
	]);
	const network = await liveSummaryReaderFor(1, lines).network({
		manifest,
		signal: new AbortController().signal,
	});
	expect(network.vehicles_in_service).toBe(1);
	expect(summaryLateLines(network)).toEqual([]);
	const bus = await liveSummaryReaderFor(3, lines).network({
		manifest,
		signal: new AbortController().signal,
	});
	expect(bus.vehicles_in_service).toBe(10);
	expect(summaryLateLines(bus).map(({ id }) => id)).toEqual(['24', '51', '105']);
});

it('preserves untagged ("") and BCP-47 alert text in captureAlerts', () => {
	const raw = {
		...capture('comoxvalley'),
		alerts: [
			{
				id: 'untagged-1',
				header: { '': 'STOP CLOSURE - Robb Ave Roadwork' },
				description: { '': 'Detour along Cooke Avenue.' },
				url: { '': 'https://bctransit.com/alerts/1' },
				cause: 'CONSTRUCTION',
				effect: 'DETOUR',
				severity: 'WARNING',
				routes: ['3-COM'],
				stops: ['111327'],
				periods: [[stamp, null]],
			},
			{
				id: 'regional-1',
				header: { 'fr-CA': 'Fermeture du pont', 'en-CA': 'Bridge closure' },
				description: { 'en-CA': 'Use detour.' },
				url: {},
				cause: null,
				effect: 'DETOUR',
				severity: null,
				routes: ['1'],
				stops: [],
				periods: [[stamp, null]],
			},
			{
				id: 'mixed-en-untagged',
				header: { en: 'Your stop', '': 'Stop 402 moved north' },
				description: { en: 'Follow posted signs.', '': 'Follow posted signs.' },
				url: {},
				cause: null,
				effect: 'DETOUR',
				severity: null,
				routes: ['2'],
				stops: [],
				periods: [[stamp, null]],
			},
		],
	};
	const projected = captureAlerts(captureSnapshotSchema.parse(raw), now);
	expect(() => AlertsFileSchema.parse(projected)).not.toThrow();
	expect(projected.alerts[0]).toMatchObject({
		header_key: 'STOP CLOSURE - Robb Ave Roadwork',
		header_text: 'STOP CLOSURE - Robb Ave Roadwork',
		header_text_en: null,
		description: 'Detour along Cooke Avenue.',
		description_en: null,
		url: 'https://bctransit.com/alerts/1',
		url_en: null,
		message: {
			header_language: null,
			description_language: null,
			url_language: null,
		},
	});
	expect(projected.alerts[1]).toMatchObject({
		header_key: 'Fermeture du pont',
		header_text: 'Fermeture du pont',
		header_text_en: 'Bridge closure',
		description: null,
		description_en: 'Use detour.',
		message: {
			header_language: 'fr',
			description_language: null,
			url_language: null,
		},
	});
	expect(projected.alerts[2]).toMatchObject({
		header_text: 'Stop 402 moved north',
		header_text_en: 'Your stop',
		description: 'Follow posted signs.',
		description_en: 'Follow posted signs.',
		message: {
			header_language: null,
			description_language: null,
			url_language: null,
		},
	});
});

it.each([
	[
		'tagged en plus untagged copy of identical text',
		[
			{ header: { en: 'Detour on Main' }, description: { en: 'Use 5th Ave.' } },
			{ header: { '': 'Detour on Main' }, description: { '': 'Use 5th Ave.' } },
		],
		1,
	],
	[
		'tagged fr plus untagged copy of identical text',
		[
			{ header: { fr: 'Travaux sur Beaubien' }, description: { fr: 'Utilisez le détour.' } },
			{ header: { '': 'Travaux sur Beaubien' }, description: { '': 'Utilisez le détour.' } },
		],
		1,
	],
	[
		'only untagged text with duplicate copy',
		[
			{ header: { '': 'STOP CLOSURE - Robb Ave' }, description: { '': 'Use Cooke Ave.' } },
			{ header: { '': 'STOP CLOSURE - Robb Ave' }, description: { '': 'Use Cooke Ave.' } },
		],
		1,
	],
	[
		'fully tagged en and fr notices',
		[
			{
				header: { en: 'Bridge closure', fr: 'Fermeture du pont' },
				description: { en: 'Shuttle in service.', fr: 'Navette en service.' },
			},
			{
				header: { en: 'Bridge closure', fr: 'Fermeture du pont' },
				description: { en: 'Shuttle in service.', fr: 'Navette en service.' },
			},
			{
				header: { en: 'Stop moved', fr: 'Arrêt déplacé' },
				description: { en: '50 m north.', fr: '50 m au nord.' },
			},
		],
		2,
	],
] as const)(
	'counts %s alike on the summary and fallback paths',
	async (_label, entries, expectedCount) => {
		const raw = {
			...capture('stm'),
			alerts: entries.map((entry, index) => ({
				id: `alert-${index}`,
				header: entry.header,
				description: entry.description,
				url: {},
				cause: null,
				effect: null,
				severity: null,
				routes: ['24'],
				stops: [],
				periods: [[stamp, null]],
			})),
		};
		const snapshot = captureSnapshotSchema.parse(raw);
		const summary = liveSummary(snapshot, now);
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: RequestInfo | URL) =>
				String(url).startsWith('/api/live-summary?')
					? Response.json({ state: 'unavailable' }, { status: 503 })
					: Response.json(raw),
			),
		);
		const fallbackAlerts = await liveSummaryReader.alerts({
			manifest,
			signal: new AbortController().signal,
		});
		expect(summaryAlertCount(fallbackAlerts)).toBe(summary.alerts?.alert_count);
		expect(summary.alerts?.alert_count).toBe(expectedCount);
		expect(summaryAlertCount(fallbackAlerts)).toBe(expectedCount);
	},
);
