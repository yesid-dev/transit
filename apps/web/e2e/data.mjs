import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { lineEngine } from './line-engine.mjs';
import { installLineRecordFixtures, lineRecordFixture } from './line-record-fixtures.mjs';
import { finderEngine, linesFixtureRoutes, stopsFixture } from './finder-engine.mjs';
import { overviewEngine, overviewCapturePlaces } from './overview-engine.mjs';
import { rankingReferenceFixture, rankingsEngine } from './rankings-engine.mjs';
import { stopEngine } from './stop-engine.mjs';
import {
	accessibilityEngine,
	networkEngine,
	networkFixtures,
	networkServiceFixture,
} from './network-engine.mjs';
import { vehicleEngine } from './vehicle-engine.mjs';
import {
	departureCaptureStops,
	departureDailyEngine,
	dailyReportLines,
	dailyReportStops,
} from './departure-daily-engine.mjs';
import { alertsEngine } from './alerts-engine.mjs';
import { alertLines } from './alert-fixture.mjs';
import { recordLayerEngine } from './record-layer-engine.mjs';

const read = (file) => readFileSync(new URL(file, import.meta.url));
const methodCatalog = read('method-catalog.json');
const cleanTableHealth = JSON.parse(read('clean-table-health.json'));
const downloadLicences = JSON.parse(
	read('../../data-proxy/test/fixtures/download-licences.golden.json'),
);
// The default city serves the listed feeds; the second city a manifest and provenance.
// Every /v1 path is a 404.
const files = Object.fromEntries(
	[
		['/v1/providers.json', 'providers.json'],
		['/v1/stm/manifest.json', 'manifest.json'],
		['/v1/stm/provenance.json', 'provenance.json'],
		['/v1/stm/static/stops/S1.json', 'stop.json'],
		['/v1/stm/static/stops_index.json', 'stops-index.json'],
		['/v1/stm/static/routes_index.json', 'routes-index.json'],
		['/v1/stm/live/stop_departures.json', 'departures.json'],
		['/v1/stm/live/alerts.json', 'alerts.json'],
		['/v1/stm/live/trips.json', 'trips.json'],
		['/v1/octranspo/provenance.json', 'provenance.json'],
	].map(([path, file]) => [path, read(`./${file}`)]),
);
const ottawa = JSON.parse(files['/v1/providers.json']).providers.find(
	({ id }) => id === 'octranspo',
);
files['/v1/octranspo/manifest.json'] = JSON.stringify({
	...JSON.parse(files['/v1/stm/manifest.json']),
	provider: ottawa.id,
	display_name: ottawa.labels.en.operator,
	bbox: ottawa.fit_bounds,
});
// The b9 bundle's static routes and stops seed the v2 schedule and search fixtures.
const { files: b9 } = JSON.parse(read('../scripts/__fixtures__/b9/rich.json'));
for (const [key, body] of Object.entries(b9)) {
	if (/^static\/(routes|stops)\//.test(key)) files[`/v1/stm/${key}`] ??= JSON.stringify(body);
}
// Long display names and two realtime capabilities in the published Line schedule.
const lineStops = Array.from({ length: 61 }, (_, i) => ({
	id: `t4-${i}`,
	seq: i + 1,
	name: `Station de l’Université / Boulevard Édouard-Montpetit et chemin de la Côte-des-Neiges ${i + 1}`,
}));
const lineLiveRoute = {
	id: '9003',
	short: '9003',
	long: 'Long destinations and live reports',
	type: 3,
};
const lineScheduleOnlyRoute = { ...lineLiveRoute, id: '9004', short: '9004', type: 1 };
const lineFixtureDirections = [61, 61, 25, 25].map((size, index) => ({
	dir: index % 2,
	headsign: ['Greenboro / Rockcliffe', 'Rockcliffe via station', 'Billings Bridge', 'Rideau'][
		index
	],
	stops: lineStops.slice(0, size),
}));

// Schedule index identities for a busy hub, a metro-only stop, and an unserved stop.
const t6HubLines = [
	'24',
	'51',
	'80',
	'105',
	'107',
	'129',
	'160',
	'161',
	'165',
	'166',
	'368',
	'747',
];
const t6Stop = (id, name, routes) =>
	JSON.stringify({
		generated_utc: '2026-06-15T12:00:00Z',
		id,
		code: id === 'T6-NONE' ? null : id.slice(3),
		name,
		lat: 45.5,
		lon: -73.6,
		routes_served: routes,
	});
files['/v1/stm/static/stops/T6-HUB.json'] = t6Stop(
	'T6-HUB',
	'Station Côte-des-Neiges / chemin de la Côte-Sainte-Catherine (Hôpital général juif)',
	t6HubLines,
);
files['/v1/stm/static/stops/T6-METRO.json'] = t6Stop('T6-METRO', 'Station Berri-UQAM', ['1-373']);
files['/v1/stm/static/stops/T6-NONE.json'] = t6Stop('T6-NONE', 'Arrêt temporaire', []);
files['/v1/stm/static/routes/9001.json'] = JSON.stringify({
	...b9['static/routes/24.json'],
	id: '9001',
	short: '9001',
	long: 'Seven decimal days',
});
files['/v1/stm/static/routes/9002.json'] = JSON.stringify({
	...b9['static/routes/24.json'],
	id: '9002',
	short: '9002',
	long: 'Long stop names and a month of history',
});
files['/v1/octranspo/static/routes/9002.json'] = files['/v1/stm/static/routes/9002.json'];

// The source line each declaration carries; French gives the form after "de".
const declaredSources = {
	stm: { en: 'STM', fr: 'de la STM' },
	octranspo: { en: 'OC Transpo', fr: 'd’OC Transpo' },
};
const sourceCredits = {
	stm: {
		en: 'Source: Société de transport de Montréal (STM), CC BY 4.0.',
		fr: 'Source\u00a0: Société de transport de Montréal (STM), CC BY 4.0.',
	},
	octranspo: {
		en: 'Contains information licensed under the Open Government Licence – City of Ottawa.',
		fr: 'Contient de l’information visée par la Licence du gouvernement ouvert – Ville d’Ottawa.',
	},
};

const heldResponsesByFixture = new Map();

const stopSearchTrials = new Map();
const fixtureHolds = new Set();
const registeredScheduleLines = new Set();

// A web server keeps a city's timetable once it has read it, so a test of a first request takes a
// city no test has opened before. The 'cold-city' catalogue lists them all.
const COLD_CITIES = 300;
let coldCitiesTaken = 0;
const isColdCity = (city) => /^cold_\d+$/.test(city);

// A hold named "...:identity" keeps only the question that says whether a departure or a vehicle
// exists; no other hold touches it.
function identityHold(request) {
	const key = request.headers['x-transit-fixture-hold'];
	return key?.endsWith(':identity') && fixtureHolds.has(key) ? key : undefined;
}

// A Record question carries the hold its test named (x-transit-fixture-hold); only that test's
// questions wait, whatever other tests ask for the same dates.
function activeTestHold(request, question, group) {
	const key = request.headers['x-transit-fixture-hold'];
	if (typeof key !== 'string' || !fixtureHolds.has(key) || key.endsWith(':identity'))
		return undefined;
	if (key.endsWith(':hour-grid')) return group === 'weekday_hour' ? key : undefined;
	// A hold named "...:measure" keeps only measure questions waiting, such as a ranking's network
	// reference, while the ranking itself answers.
	return !key.endsWith(':measure') || question === 'measure' ? key : undefined;
}

function sendFixtureResponse(response, fixture, send) {
	if (!fixture) return send();
	// Named holds survive release calls from other specs sharing this server.
	const held = heldResponsesByFixture.get(fixture) ?? new Set();
	held.add(send);
	heldResponsesByFixture.set(fixture, held);
	response.on('close', () => held.delete(send));
}

function releaseFixture(fixture) {
	fixtureHolds.delete(fixture);
	const trial = stopSearchTrials.get(fixture);
	if (trial) trial.holdNext = false;
	const held = heldResponsesByFixture.get(fixture);
	heldResponsesByFixture.delete(fixture);
	for (const send of held ?? []) send();
}

const server = createServer((request, response) => {
	// No Date header: the app anchors its clock to it, which would undo page.clock.
	response.sendDate = false;
	const url = new URL(request.url, 'http://127.0.0.1');
	if (url.pathname === '/__line-schedule/register') {
		const line = url.searchParams.get('line');
		if (!line || (!line.startsWith('recovery-') && !lineRecordFixture('stm', line)))
			return response.writeHead(400).end();
		if (request.method === 'POST') registeredScheduleLines.add(line);
		else if (request.method === 'DELETE') registeredScheduleLines.delete(line);
		else return response.writeHead(405).end();
		return response.writeHead(204).end();
	}
	if (request.method === 'POST' && url.pathname === '/__cold-city') {
		if (coldCitiesTaken === COLD_CITIES) return response.writeHead(410).end();
		return response
			.writeHead(200, { 'content-type': 'application/json' })
			.end(JSON.stringify(`cold_${coldCitiesTaken++}`));
	}
	const download = /^\/v2\/([a-z0-9_-]+)\/download$/.exec(url.pathname);
	if (download) {
		const city = download[1];
		const licence = downloadLicences.licences[city];
		if (!licence) return response.writeHead(404).end();
		const alerts_not_tracked = city === 'octranspo';
		const names = [
			'scheduled_stop_times',
			'trip_days',
			'stop_events',
			'vehicle_positions',
			'alerts',
			'feed_polls',
			'prediction_samples',
			'segment_runs',
		];
		const buildDay = (day) => {
			const status = day === '2026-11-07' ? 'missing' : 'complete';
			const prefix = `/v2/${city}/download/${day}`;
			const files = names
				.filter((name) => name !== 'alerts' || !alerts_not_tracked)
				.map((name, i) => ({
					name: name + '.parquet',
					byte_size: (i + 1) * 679_805,
					sha256: 'a'.repeat(64),
					url: `${prefix}/${name}.parquet?version=12`,
				}));
			return {
				city,
				service_date: day,
				cleaning_version: '12',
				status,
				alerts_not_tracked,
				files: status === 'complete' ? files : [],
				readme_url: status === 'complete' ? `${prefix}/README.txt?version=12` : null,
				licence: {
					...licence,
					changes: Object.fromEntries(
						Object.entries(licence.changes).map(([lang, text]) => [
							lang,
							text.replace(downloadLicences.date, day),
						]),
					),
				},
			};
		};
		const from = url.searchParams.get('from');
		const to = url.searchParams.get('to');
		if (from && to) {
			const days = [];
			let unavailable = false;
			for (
				let ms = Date.parse(`${from}T00:00:00Z`);
				ms <= Date.parse(`${to}T00:00:00Z`);
				ms += 86_400_000
			) {
				const day = new Date(ms).toISOString().slice(0, 10);
				if (day === '2026-11-01') {
					unavailable = true;
					continue;
				}
				days.push(buildDay(day));
			}
			return response.writeHead(200, { 'content-type': 'application/json' }).end(
				JSON.stringify({
					city,
					from,
					to,
					cleaning_version: '12',
					unavailable,
					days,
				}),
			);
		}
		const date = url.searchParams.get('date') ?? downloadLicences.date;
		if (date === '2026-11-01') return response.writeHead(502).end();
		return response
			.writeHead(200, { 'content-type': 'application/json' })
			.end(JSON.stringify(buildDay(date)));
	}
	if (url.pathname === '/v2/how-we-measure' && !url.search) {
		response.writeHead(200, { 'content-type': 'application/json' });
		sendFixtureResponse(response, activeTestHold(request), () => response.end(methodCatalog));
		return;
	}
	if (url.pathname === '/v2/health') {
		response.writeHead(200, { 'content-type': 'application/json' });
		response.end(JSON.stringify({ engine: 'ok' }));
		return;
	}
	if (url.pathname === '/v2/cities' && !url.search) {
		const { default_provider, providers } = JSON.parse(files['/v1/providers.json']);
		const scope = request.headers['x-transit-fixture-scope'];
		const [first] = providers;
		const cities =
			scope === 'cold-city'
				? [
						...providers,
						...Array.from({ length: COLD_CITIES }, (_, n) => ({ ...first, id: `cold_${n}` })),
					]
				: providers;
		const source = (id) => (isColdCity(id) ? first.id : id);
		response.writeHead(200, { 'content-type': 'application/json' }).end(
			JSON.stringify({
				default_provider,
				cleaning_version: 12,
				providers: [
					...cities.map((provider) => ({
						...provider,
						attribution: JSON.parse(files[`/v1/${source(provider.id)}/manifest.json`]).attribution,
						timezone: 'America/Toronto',
						...(scope === 'record-yesterday' || scope === 'first-day'
							? { record_through: '2026-11-25' }
							: process.env.TRANSIT_E2E_DAILY_ARTWORK === '1'
								? { record_through: '2026-11-23' }
								: {}),
						download_licence: {
							attribution: sourceCredits[source(provider.id)],
							source: declaredSources[source(provider.id)],
						},
						bounds: provider.max_bounds,
						...(provider.id === 'octranspo'
							? { name_separators: { ends: '<>', languages: '~', language_order: ['en', 'fr'] } }
							: {}),
						lines_without_live_data: [
							{
								route_types: [provider.id === 'stm' ? 1 : 0],
								route_ids: provider.id === 'stm' ? ['m2'] : [],
							},
						],
					})),
					...(scope === 'first-day'
						? [
								{
									id: 'first_day',
									labels: {
										en: { city: 'Harbourview', operator: 'Harbour Transit' },
										fr: {
											city: 'Havre-sur-Mer',
											operator: 'Transport du Havre',
											city_of: 'de Havre-sur-Mer',
										},
									},
									fit_bounds: [-73.62, 45.49, -73.57, 45.53],
									max_bounds: [-73.7, 45.45, -73.5, 45.57],
									bounds: [-73.7, 45.45, -73.5, 45.57],
									geocode_context: 'Harbourview, Québec',
									posters_url: null,
									alert_links: {},
									timezone: 'America/Toronto',
									record_from: new Intl.DateTimeFormat('en-CA', {
										timeZone: 'America/Toronto',
									}).format(new Date()),
									record_through: null,
									attribution: null,
									download_licence: {
										attribution: {
											en: 'Fixture open data licence.',
											fr: 'Licence de données ouvertes de test.',
										},
										source: { en: 'Harbour Transit', fr: 'de Transport du Havre' },
									},
									inputs: {
										static_schedule: true,
										gis_static: true,
										trip_updates: true,
										vehicle_positions: true,
										i3_alerts: true,
										service_alerts: false,
									},
									lines_without_live_data: [],
								},
							]
						: []),
					...(scope === 'long-credit'
						? [
								{
									id: 'translink',
									labels: {
										en: { city: 'Metro Vancouver', operator: 'TransLink' },
										fr: {
											city: 'Grand Vancouver',
											operator: 'TransLink',
											city_of: 'du Grand Vancouver',
										},
									},
									fit_bounds: [-123.28, 49.0, -122.45, 49.4],
									max_bounds: [-123.8, 48.8, -121.95, 49.7],
									bounds: [-123.55, 48.95, -122.2, 49.55],
									geocode_context: 'Vancouver, British Columbia',
									posters_url: null,
									alert_links: {
										en: 'https://www.translink.ca/alerts',
										fr: 'https://www.translink.ca/alerts',
									},
									timezone: 'America/Vancouver',
									attribution:
										'Some of the data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service. Route and arrival data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.',
									download_licence: {
										attribution: {
											en: 'Some of the data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service. Route and arrival data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.',
											fr: 'Some of the data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service. Route and arrival data used in this product or service is provided by permission of TransLink. TransLink assumes no responsibility for the accuracy or currency of the Data used in this product or service.',
										},
										source: { en: 'TransLink', fr: 'de TransLink' },
									},
									inputs: {
										static_schedule: true,
										gis_static: false,
										trip_updates: true,
										vehicle_positions: true,
										i3_alerts: false,
										service_alerts: true,
									},
									lines_without_live_data: [],
								},
							]
						: []),
					...(scope === 'neutral-labels'
						? [
								{
									id: 'sto',
									labels: {
										en: { city: 'Gatineau', operator: 'STO' },
										fr: { city: 'Gatineau', operator: 'STO', city_of: 'de Gatineau' },
									},
									fit_bounds: [-75.890305, 45.381251, -75.390882, 45.592916],
									max_bounds: [-76.25, 45.3, -75.23, 45.75],
									bounds: [-75.95, 45.35, -75.35, 45.63],
									geocode_context: 'Gatineau, Québec',
									posters_url: null,
									alert_links: {
										en: 'https://www.sto.ca/en/schedules-and-routes/system-overview/',
										fr: 'https://www.sto.ca/horaires-et-trajets/etat-du-reseau/',
									},
									timezone: 'America/Toronto',
									attribution:
										'This service incorporates the open data provided by the Société de transport de l’Outaouais (STO).',
									download_licence: {
										attribution: {
											en: 'This service incorporates the open data provided by the Société de transport de l’Outaouais (STO).',
											fr: 'Le présent service intègre les données ouvertes fournies par la Société de transport de l’Outaouais (STO).',
										},
										source: { en: 'the STO', fr: 'de la STO' },
									},
									inputs: {
										static_schedule: true,
										gis_static: false,
										trip_updates: true,
										vehicle_positions: true,
										i3_alerts: false,
										service_alerts: true,
									},
									lines_without_live_data: [],
								},
								{
									id: 'rtl',
									labels: {
										en: { city: 'Longueuil', operator: 'RTL' },
										fr: { city: 'Longueuil', operator: 'RTL', city_of: 'de Longueuil' },
									},
									fit_bounds: [-73.58, 45.38, -73.31, 45.64],
									max_bounds: [-73.85, 45.22, -73.08, 45.8],
									bounds: [-73.7, 45.3, -73.2, 45.72],
									geocode_context: 'Longueuil, Québec',
									posters_url: null,
									alert_links: {},
									timezone: 'America/Toronto',
									attribution:
										'Contains open data provided by the Réseau de transport de Longueuil (RTL).',
									download_licence: {
										attribution: {
											en: 'Contains open data provided by the Réseau de transport de Longueuil (RTL).',
											fr: 'Contient des données ouvertes fournies par le Réseau de transport de Longueuil (RTL).',
										},
										source: { en: 'the RTL', fr: 'du RTL' },
									},
									inputs: {
										static_schedule: true,
										gis_static: false,
										trip_updates: true,
										vehicle_positions: true,
										i3_alerts: false,
										service_alerts: true,
									},
									lines_without_live_data: [],
								},
							]
						: []),
				],
			}),
		);
		return;
	}
	const live = /^\/v2\/([a-z0-9_-]+)\/(live|live-trips)$/.exec(url.pathname);
	if (live) {
		const [, city] = live;
		if (
			!['stm', 'octranspo', 'first_day', 'sto', 'rtl', 'translink'].includes(city) &&
			!isColdCity(city)
		) {
			response.writeHead(404).end();
			return;
		}
		const timestamp = new Date().toISOString();
		const feed = (family, limit) => ({
			family,
			captured_at: timestamp,
			source_at: timestamp,
			fresh_for_seconds: limit,
			source_lag_seconds: 0,
			read_failed: false,
		});
		if (live[2] === 'live-trips') {
			const { generated_utc, trips } = JSON.parse(files['/v1/stm/live/trips.json']);
			const { stops: departures } = JSON.parse(files['/v1/stm/live/stop_departures.json']);
			const stopScope = url.searchParams.get('stop');
			const tripScope = url.searchParams.get('trip');
			if (tripScope === 'unavailable-trip') {
				response.statusCode = 503;
				response.end('{}');
				return;
			}
			if (tripScope === 'hours-late-trip') {
				const captured_at = new Date(Date.now() - 3 * 3_600_000).toISOString();
				const late = { ...feed('trip_updates', 60), captured_at, source_at: captured_at };
				response.writeHead(200, { 'content-type': 'application/json' });
				response.end(JSON.stringify({ version: 2, city, feed: late, trip_updates: [] }));
				return;
			}
			const lineScope = url.searchParams.get('line');
			const tripUpdate = (id, route, delay, stops) => ({
				trip_id: id,
				route_id: route,
				direction_id: null,
				start_date: null,
				start_time: null,
				relationship: 0,
				delay: delay == null ? null : delay * 60,
				stops: stops.map(({ stop, eta_utc, delay_min }, i) => ({
					stop_id: stop,
					sequence: i + 1,
					arrival: null,
					departure: Date.parse(eta_utc) / 1000,
					arrival_delay: null,
					departure_delay: delay_min == null ? null : delay_min * 60,
					relationship: 0,
				})),
			});
			const trip_updates = stopScope
				? (departures[stopScope] ?? []).map((row, i) =>
						tripUpdate(row.trip ?? `T${i + 1}`, row.route, row.delay_min, [
							{ ...row, stop: stopScope },
						]),
					)
				: Object.entries(trips)
						.filter(([id, trip]) => (tripScope ? id === tripScope : trip.route === lineScope))
						.map(([id, trip]) => tripUpdate(id, trip.route, trip.delay_min, trip.stops ?? []));
			if (tripScope === 'departure-without-vehicle') {
				trip_updates.push({
					...tripUpdate(tripScope, '24', 60, trips.T1.stops),
					direction_id: 0,
					start_time: '07:00:00',
				});
			}
			response.writeHead(200, { 'content-type': 'application/json' }).end(
				JSON.stringify({
					version: 2,
					city,
					feed: {
						...feed('trip_updates', 90),
						captured_at: tripScope || city === 'first_day' ? timestamp : generated_utc,
						source_at: tripScope || city === 'first_day' ? timestamp : generated_utc,
					},
					trip_updates,
				}),
			);
			return;
		}
		const vehicle = {
			id: 'sample-report',
			vehicle_id: '40061',
			trip_id: 'T1',
			start_date: null,
			start_time: null,
			route_id: '24',
			direction_id: null,
			latitude: 45.51,
			longitude: -73.59,
			bearing: 90,
			speed_mps: 10,
			stop_id: 'S1',
			stop_sequence: 1,
			status: 1,
			occupancy: 2,
			occupancy_percentage: null,
			observed_at: timestamp,
			delay: 240,
		};
		if (city === 'octranspo') Object.assign(vehicle, { latitude: 45.41, longitude: -75.69 });
		if (city === 'translink') Object.assign(vehicle, { latitude: 49.26, longitude: -123.12 });
		response.writeHead(200, { 'content-type': 'application/json' }).end(
			JSON.stringify({
				version: 2,
				city,
				published_at: timestamp,
				stable_vehicle_ids: true,
				feeds: {
					vehicle_positions: feed('vehicle_positions', 60),
					trip_updates: feed('trip_updates', 90),
					...(city !== 'octranspo' ? { i3_alerts: feed('alerts', 900) } : {}),
				},
				vehicle_positions: [vehicle],
				alerts: city !== 'octranspo' ? [] : null,
			}),
		);
		return;
	}
	const scheduleMap = /^\/v2\/([^/]+)\/schedule-map$/.exec(url.pathname);
	if (scheduleMap) {
		const [, city] = scheduleMap;
		const routePrefix = `/v1/${city}/static/routes/`;
		const route_shapes = Object.fromEntries(
			Object.entries(files)
				.filter(([key]) => key.startsWith(routePrefix))
				.map(([, body]) => JSON.parse(body))
				.filter((route) => route.id && route.directions?.some(({ shape }) => shape))
				.map((route) => [route.id, route.directions]),
		);
		if (city === 'stm') {
			route_shapes['1-373'] = [
				{
					dir: 0,
					headsign: 'Rail terminal',
					shape: {
						type: 'LineString',
						coordinates: [
							[-73.6, 45.5],
							[-73.59, 45.51],
						],
					},
					stops: [{ id: 'S1', seq: 1 }],
				},
			];
		}
		const lines = url.searchParams.get('lines');
		const selected = lines ? new Set(JSON.parse(lines)) : null;
		response.writeHead(200, { 'content-type': 'application/json' }).end(
			JSON.stringify({
				schedule: {
					date: '2026-11-21',
					route_shapes: selected
						? Object.fromEntries(Object.entries(route_shapes).filter(([id]) => selected.has(id)))
						: route_shapes,
				},
			}),
		);
		return;
	}
	const search = /^\/v2\/([^/]+)\/(search-index|schedule-index)$/.exec(url.pathname);
	if (search && (!url.search || (search[2] === 'search-index' && url.search === '?cache=only'))) {
		const [, city, kind] = search;
		const vehicles = [{ id: '40061' }, ...(city === 'octranspo' ? [{ id: '1' }] : [])];
		if (url.search) {
			response.writeHead(200, {
				'content-type': 'application/json',
				'cache-status': 'Transit; hit',
			});
			response.end(JSON.stringify({ vehicles, vehicle_state: 'ready' }));
			return;
		}
		const data = JSON.parse(
			files[`/v1/${city}/static/routes_index.json`] ?? read('routes-index.json'),
		);
		const stops = JSON.parse(
			files[`/v1/${city}/static/stops_index.json`] ?? read('stops-index.json'),
		);
		const route = JSON.parse(
			files[`/v1/${city}/static/routes/24.json`] ?? files['/v1/stm/static/routes/24.json'],
		);
		const stopsForLine = route.directions.flatMap(({ stops }) => stops);
		const fromRoute = Array.from(
			new Map(
				stopsForLine.map(({ id, name }) => [
					id,
					{ id, name, code: null, lat: 45.5, lon: -73.6, routes: ['24'] },
				]),
			).values(),
		);
		const editionStops = new Map(stops.stops.map((stop) => [stop.id, stop]));
		if (kind === 'schedule-index' && request.headers['x-transit-fixture-scope'] === 'stops') {
			for (const stop of stopsFixture(city)) editionStops.set(stop.id, stop);
		}
		if (
			kind === 'schedule-index' &&
			request.headers['x-transit-fixture-scope'] === 'stops-volume'
		) {
			for (let i = 0; i < 8630; i++) {
				const id = `volume-stop-${String(i).padStart(4, '0')}`;
				editionStops.set(id, {
					id,
					name: `Volume stop ${i}`,
					code: String(70000 + i),
					lat: 45.5,
					lon: -73.6,
					routes: ['24'],
				});
			}
		}
		if (kind === 'schedule-index' && process.env.TRANSIT_E2E_DEPARTURE_NAMED === '1') {
			for (const { id, name, code } of departureCaptureStops) {
				editionStops.set(id, { id, name, code, lat: 45.5, lon: -73.6, routes: ['24'] });
			}
		}
		const editionRoutes = new Map(data.routes.map((entry) => [entry.id, entry]));
		if (kind === 'schedule-index' && process.env.TRANSIT_E2E_DAILY_ARTWORK === '1') {
			for (const route of dailyReportLines) editionRoutes.set(route.id, route);
			for (const stop of dailyReportStops)
				editionStops.set(stop.id, { ...stop, lat: 45.5, lon: -73.6 });
		}
		const routeDirections = { 24: route.directions };
		if (
			(process.env.TRANSIT_E2E_LINES_PICTURES === '1' ||
				request.headers['x-transit-fixture-scope'] === 'lines-named') &&
			kind === 'schedule-index'
		) {
			for (const entry of linesFixtureRoutes(city)) {
				editionRoutes.set(entry.id, entry);
				routeDirections[entry.id] = [
					{ dir: 0, headsign: 'Terminus Central' },
					{ dir: 1, headsign: entry.long },
				];
			}
		}
		if (kind === 'search-index') {
			editionRoutes.set('display-names', {
				id: 'display-names',
				short: '501',
				long: 'Waller <> Hospital ~ Hôpital',
				type: 3,
			});
		}
		if (process.env.TRANSIT_E2E_LINE_RECORD_NAMED === '1')
			installLineRecordFixtures(city, editionRoutes, routeDirections, editionStops);
		for (const stop of fromRoute) {
			if (!editionStops.has(stop.id)) editionStops.set(stop.id, stop);
		}
		if (city === 'first_day' && editionStops.has('S1')) {
			editionStops.set('S1', { ...editionStops.get('S1'), routes: ['24'] });
		}
		if (city === 'stm' && kind === 'schedule-index') {
			for (const id of registeredScheduleLines) {
				const { short, long, type } = lineRecordFixture('stm', id) ?? {
					short: '9005',
					long: 'Rosemont / Beaubien',
					type: 3,
				};
				editionRoutes.set(id, { id, short, long, type });
			}
			editionRoutes.set(lineLiveRoute.id, lineLiveRoute);
			editionRoutes.set(lineScheduleOnlyRoute.id, lineScheduleOnlyRoute);
			routeDirections[lineLiveRoute.id] = lineFixtureDirections;
			routeDirections[lineScheduleOnlyRoute.id] = lineFixtureDirections;
			for (const { id, name } of lineStops)
				editionStops.set(id, { id, name, lat: 45.5, lon: -73.6, routes: [lineLiveRoute.id] });
			for (const [key, body] of Object.entries(files)) {
				if (key.startsWith('/v1/stm/static/routes/')) {
					const { id, short, long, type, directions = [] } = JSON.parse(body);
					if (!editionRoutes.has(id)) editionRoutes.set(id, { id, short, long, type });
					routeDirections[id] = directions;
					for (const { stops = [] } of directions)
						for (const { id: stopId, name } of stops)
							if (!editionStops.has(stopId))
								editionStops.set(stopId, {
									id: stopId,
									name: name ?? stopId,
									lat: 45.5,
									lon: -73.6,
									routes: [id],
								});
				}
				if (key.startsWith('/v1/stm/static/stops/')) {
					const { id, name, code, lat, lon, routes_served, wheelchair_boarding } = JSON.parse(body);
					if (Number.isFinite(lat) && Number.isFinite(lon))
						editionStops.set(id, {
							id,
							name,
							code,
							lat,
							lon,
							routes: routes_served,
							wheelchair_boarding,
						});
				}
			}
			routeDirections['1-373'] = [
				{ dir: 0, headsign: 'Rail terminal', stops: [{ id: 'S1', seq: 1 }] },
			];
			// Keep the keyboard pagination case independent of the search index fixture.
			const paginationCount =
				request.headers['x-transit-fixture-scope'] === 'stops-pagination' ? 45 : 25;
			for (let n = 1; n <= paginationCount; n++) {
				const id = `pagination-stop-${n}`;
				editionStops.set(id, {
					id,
					name: `Pagination sample ${n}`,
					code: String(99000 + n),
					lat: 45.5,
					lon: -73.6,
					routes: [],
				});
			}
		}
		if (kind === 'schedule-index') {
			const places = overviewCapturePlaces(city);
			for (const line of places.lines) editionRoutes.set(line.id, line);
			for (const stop of places.stops) editionStops.set(stop.id, stop);
		}
		if (city === 'stm' && kind === 'schedule-index' && process.env.TRANSIT_E2E_HEALTH_SCREENSHOTS) {
			const examples = JSON.parse(read('health-silent-trip-lines.json'));
			const namedDirections = new Map();
			for (const { line, name, direction, toward } of examples) {
				editionRoutes.set(line, { id: line, short: line, long: name, type: 3 });
				const branches = namedDirections.get(line) ?? [];
				branches.push({ dir: direction, headsign: toward });
				namedDirections.set(line, branches);
			}
			Object.assign(routeDirections, Object.fromEntries(namedDirections));
		}
		if (
			city === 'stm' &&
			kind === 'schedule-index' &&
			request.headers['x-transit-fixture-scope'] === 'alerts'
		) {
			for (const line of alertLines) editionRoutes.set(line.id, line);
		}
		if (
			kind === 'schedule-index' &&
			process.env.TRANSIT_E2E_STOP_RECORD_NAMED === '1' &&
			editionStops.has('S1')
		) {
			const stop = editionStops.get('S1');
			const service =
				city === 'stm'
					? [
							['51', 'Édouard-Montpetit', ['Gare Montréal-Ouest', 'Station Laurier']],
							['165', 'Côte-des-Neiges', ['Station Côte-Vertu', 'Station Guy-Concordia']],
							['368', 'Avenue-du-Mont-Royal', ['Station Mont-Royal', 'Station Frontenac']],
						]
					: [
							['80', 'Merivale', ['Barrhaven Centre', 'Tunney’s Pasture']],
							['111', 'Baseline', ['Baseline Station', 'Carleton University']],
						];
			editionStops.set('S1', {
				...stop,
				name: city === 'stm' ? 'Édouard-Montpetit / Louis-Colin' : 'Merivale / Viewmount',
				code: city === 'stm' ? '52847' : '3000',
				routes: service.map(([id]) => id),
			});
			for (const [id, long, destinations] of service) {
				editionRoutes.set(id, { id, short: id, long, type: 3 });
				routeDirections[id] ??= destinations.map((headsign, dir) => ({
					dir,
					headsign,
					stops: [{ id: 'S1', name: stop.name, seq: 15 }],
				}));
			}
		}

		const scheduleHold = request.headers['x-transit-fixture-schedule-hold'];
		if (kind === 'schedule-index' && scheduleHold?.endsWith(':refused'))
			return response.writeHead(502).end();
		const heldBy =
			kind === 'schedule-index' && fixtureHolds.has(scheduleHold) ? scheduleHold : undefined;
		response.writeHead(200, { 'content-type': 'application/json' });
		sendFixtureResponse(response, heldBy, () =>
			response.end(
				JSON.stringify({
					schedule: {
						date: '2026-11-21',
						routes: [...editionRoutes.values()],
						...(kind === 'schedule-index'
							? {
									route_directions: Object.fromEntries(
										Object.entries(routeDirections).map(([id, directions]) => [
											id,
											directions.map(({ dir, headsign, stops }) => ({ dir, headsign, stops })),
										]),
									),
								}
							: {}),
						stops: [
							...editionStops.values(),
							{
								id: 'clean-search-stop',
								name: 'Crémazie Clean',
								code: '98765',
								lat: 45.5,
								lon: -73.6,
								routes: [],
							},
						],
					},
					...(kind === 'search-index' ? { vehicles, vehicle_state: 'ready' } : {}),
				}),
			),
		);
		return;
	}
	const health = /^\/v2\/([^/]+)\/data-health$/.exec(url.pathname);
	if (health) {
		const from = url.searchParams.get('from');
		const to = url.searchParams.get('to');
		if (from === '2026-11-05') {
			response.writeHead(503).end();
			return;
		}
		const tables = [
			'scheduled_stop_times',
			'trip_days',
			'stop_events',
			'vehicle_positions',
			'alerts',
			'feed_polls',
		];
		let healthDays =
			from === '2026-10-26'
				? Array.from({ length: 28 }, (_, index) => {
						const date = new Date(Date.parse(from) + index * 86_400_000).toISOString().slice(0, 10);
						const missing = date === '2026-11-16';
						return {
							service_date: date,
							status: missing ? 'incomplete' : 'present',
							cleaning_version: '12',
							tables: Object.fromEntries(
								tables.map((table) => [
									table,
									{
										status:
											table === 'alerts' && health[1] === 'octranspo'
												? 'not_tracked'
												: missing && table === 'stop_events'
													? 'missing'
													: 'present',
									},
								]),
							),
						};
					})
				: cleanTableHealth.days;
		const cutoverRange = health[1] === 'stm' && from === '2026-10-13' && to === '2026-11-27';
		if (cutoverRange) {
			// Match the observed date and state pattern in the public answer for the cutover range.
			const cutoverTables = [
				'stop_events',
				'trip_days',
				'scheduled_stop_times',
				'vehicle_positions',
				'feed_polls',
				'alerts',
				'prediction_samples',
				'segment_runs',
			];
			healthDays = Array.from({ length: 46 }, (_, index) => {
				const status = index < 3 ? 'not_measured' : 'present';
				return {
					service_date: new Date(Date.parse(from) + index * 86_400_000).toISOString().slice(0, 10),
					status,
					...(index < 3 ? { reason: 'no_schedule_edition' } : {}),
					cleaning_version: '12',
					tables: Object.fromEntries(cutoverTables.map((table) => [table, { status }])),
				};
			});
		}
		response.writeHead(200, { 'content-type': 'application/json' });
		sendFixtureResponse(response, activeTestHold(request), () =>
			response.end(
				JSON.stringify({
					...cleanTableHealth,
					...(from === '2026-10-26' || cutoverRange ? { cleaning_version: '12' } : {}),
					city: health[1],
					from,
					to,
					days: healthDays.filter(({ service_date }) => service_date >= from && service_date <= to),
				}),
			),
		);
		return;
	}
	if (
		/^\/v2\/[^/]+\/measure$/.test(url.pathname) &&
		url.searchParams.get('measure') === 'fixture_delay' &&
		url.searchParams.get('format') === 'csv'
	) {
		const header = url.searchParams.get('lang') === 'fr' ? 'Mesure,Valeur' : 'Measure,Value';
		response
			.writeHead(200, { 'content-type': 'text/csv; charset=utf-8' })
			.end(`${header}\nfixture_delay,19\n`);
		return;
	}
	if (request.method === 'POST' && url.pathname === '/__overview/hold') {
		const fixture = url.searchParams.get('fixture');
		if (fixture) fixtureHolds.add(fixture);
		response.writeHead(fixture ? 204 : 400).end();
		return;
	}
	if (url.pathname === '/__stops-search') {
		const fixture = url.searchParams.get('fixture');
		if (!fixture?.startsWith('stops-search:')) return response.writeHead(400).end();
		const trial = stopSearchTrials.get(fixture);
		if (request.method === 'PUT') {
			if (trial) return response.writeHead(409).end();
			stopSearchTrials.set(fixture, { questions: 0, holdNext: false });
			return response.writeHead(204).end();
		}
		if (!trial) return response.writeHead(404).end();
		if (request.method === 'GET') {
			return response
				.writeHead(200, { 'content-type': 'application/json' })
				.end(JSON.stringify(trial.questions));
		}
		if (request.method === 'POST') {
			trial.holdNext = true;
			return response.writeHead(204).end();
		}
		if (request.method === 'DELETE') {
			releaseFixture(fixture);
			stopSearchTrials.delete(fixture);
			return response.writeHead(204).end();
		}
		return response.writeHead(405).end();
	}
	if (request.method === 'GET' && url.pathname === '/__overview/hold') {
		const fixture = url.searchParams.get('fixture');
		const waiting = heldResponsesByFixture.get(fixture)?.size ?? 0;
		response
			.writeHead(200, { 'content-type': 'application/json' })
			.end(JSON.stringify({ waiting }));
		return;
	}
	if (request.method === 'POST' && url.pathname === '/__overview/release') {
		const fixture = url.searchParams.get('fixture') ?? 'overview';
		releaseFixture(fixture);
		response.writeHead(204).end();
		return;
	}
	const question = /^\/v2\/([^/]+)\/(measure|ranking)$/.exec(url.pathname);
	if (question) {
		url.pathname = `/${question[2]}`;
		url.searchParams.set('city', question[1]);
		const recordLayer = recordLayerEngine(url);
		if (recordLayer) {
			response
				.writeHead(200, { 'content-type': 'application/json' })
				.end(JSON.stringify(recordLayer.body));
			return;
		}
		const dailyFixture = ['2026-11-17', '2026-11-18'].includes(url.searchParams.get('from'));
		const scope = request.headers['x-transit-fixture-scope'];
		const stopSearch =
			question[2] === 'measure' && url.searchParams.get('group') === 'stop_id'
				? stopSearchTrials.get(scope)
				: undefined;
		const holdStopSearch = stopSearch?.holdNext;
		if (stopSearch) {
			stopSearch.questions++;
			stopSearch.holdNext = false;
		}
		const dailyMessageHold = fixtureHolds.has(scope) ? scope : undefined;
		const finderFixture =
			question[2] === 'measure' && ['line', 'stop_id'].includes(url.searchParams.get('group'));
		const alertFixture =
			question[2] === 'measure' &&
			url.searchParams.get('measure') === 'alert_counts' &&
			(scope === 'alerts' ||
				!['2026-11-17', '2026-11-18'].includes(url.searchParams.get('from'))) &&
			!url.searchParams.has('line') &&
			!url.searchParams.has('stop');
		const isNetwork =
			question[2] === 'measure' && Object.hasOwn(networkFixtures, url.searchParams.get('measure'));
		const reportDate = url.searchParams.get('from');
		const reportFixture = !['line', 'stop', 'departure', 'vehicle'].some((cut) =>
			url.searchParams.has(cut),
		);
		const result =
			reportFixture && reportDate === '2026-11-14' && process.env.TRANSIT_E2E_DAILY_ARTWORK === '1'
				? { status: 503, body: {} }
				: reportFixture && reportDate === '2026-11-15'
					? departureDailyEngine(url, undefined, true)
					: ((reportFixture && question[2] === 'measure' ? rankingReferenceFixture(url) : null) ??
						(question[2] === 'measure' && !finderFixture ? networkServiceFixture(url) : null) ??
						(url.searchParams.get('measure') === 'accessible_trips'
							? accessibilityEngine(url)
							: isNetwork
								? networkEngine(url)
								: alertFixture
									? alertsEngine(url)
									: question[2] === 'measure' &&
										  url.searchParams.get('measure')?.startsWith('vehicle')
										? vehicleEngine(url)
										: url.searchParams.has('departure')
											? departureDailyEngine(url)
											: url.searchParams.has('stop')
												? stopEngine(url, { shortHourGrid: scope === 'held-reading-stop' })
												: url.searchParams.has('line')
													? lineEngine(url, { stableRanking: scope === 'held-reading-line' })
													: question[2] === 'ranking' && url.searchParams.get('limit') === '500'
														? rankingsEngine(url, question[1])
														: finderFixture
															? finderEngine(url)
															: dailyFixture
																? departureDailyEngine(url, dailyMessageHold)
																: overviewEngine(url, scope)));
		if (result.csv) {
			response.setHeader('content-type', 'text/csv; charset=utf-8');
			response.end(result.csv);
			return;
		}
		const { hold, body, status = 200, headers = {} } = result;
		const richMessageHold =
			reportFixture &&
			reportDate === '2026-11-15' &&
			url.searchParams.get('measure') === 'alert_counts'
				? dailyMessageHold
				: undefined;
		// A departure's identity decides whether its page exists, before any answer: a test that
		// holds the answers still lets the page draw its head and waiting cards.
		const departureIdentity =
			url.searchParams.has('departure') &&
			url.searchParams.get('measure') === 'trips_run' &&
			url.searchParams.get('group') === 'departure';
		const vehicleIdentity =
			url.searchParams.has('vehicle') &&
			url.searchParams.get('measure') === 'vehicle_days_in_service';
		const heldBy = holdStopSearch
			? scope
			: (richMessageHold ??
				(vehicleIdentity ? identityHold(request) : undefined) ??
				(departureIdentity
					? identityHold(request)
					: activeTestHold(request, question[2], url.searchParams.get('group'))) ??
				(hold === true ? 'overview' : hold));
		response.writeHead(status, { 'content-type': 'application/json', ...headers });
		sendFixtureResponse(response, heldBy, () => response.end(JSON.stringify(body)));
		return;
	}
	response.writeHead(404).end();
});
// Playwright's route.fetch reuses keep-alive sockets. With Node's 5 s default the server
// can close an idle socket just as the client reuses it, and the request fails with
// "socket hang up". Idle sockets stay open instead; the client still closes its own.
server.keepAliveTimeout = 0;
server.listen(Number(process.env.TRANSIT_E2E_DATA_PORT ?? 4318), '127.0.0.1');
