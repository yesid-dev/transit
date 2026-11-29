import { describe, it, expect } from 'vitest';
import type { z } from 'zod';
import {
	StatusCodeSchema,
	OccupancyCodeSchema,
	SeverityCodeSchema,
	GrainSchema,
	ManifestSchema,
	LabelsFileSchema,
	NetworkFileSchema,
	VehiclesFileSchema,
	TripsFileSchema,
	StopDeparturesFileSchema,
	AlertsFileSchema,
	RoutesIndexSchema,
	RouteFileSchema,
	StopsIndexSchema,
	StopFileSchema,
	BasemapFileSchema,
} from './index';

const ISO = '2026-06-15T03:14:00Z';

type Case = [string, z.ZodTypeAny, unknown];

const CASES: Case[] = [
	['status', StatusCodeSchema, 'on_time'],
	['occupancy', OccupancyCodeSchema, 'few_seats'],
	['severity', SeverityCodeSchema, 'high'],
	['grain', GrainSchema, 'day'],
	[
		'manifest',
		ManifestSchema,
		{
			provider: 'stm',
			display_name: 'Société de transport de Montréal',
			short_name: 'STM',
			city: 'Montréal',
			bbox: [-73.97, 45.4, -73.47, 45.7],
			attribution: 'STM',
			dataset_version: '2026.06.15',
			labels: { on_time: 'On time' },
			files: { live: { generated_utc: ISO } },
			surfaces: ['network-health'],
		},
	],
	['labels', LabelsFileSchema, { generated_utc: ISO, labels: { on_time: 'On time' } }],
	[
		'network',
		NetworkFileSchema,
		{
			generated_utc: ISO,
			vehicles_in_service: 812,
			on_time_pct: 82,
			status_dist: {},
			delay_p50_min: 2,
			delay_p90_min: 9,
			non_responding: 14,
			feed_freshness_s: 31,
			coverage_pct: 96,
		},
	],
	[
		'vehicles',
		VehiclesFileSchema,
		{
			generated_utc: ISO,
			vehicles: [{ id: 'v1', lat: 45.5, lon: -73.6, status: 'late', updated_utc: ISO }],
		},
	],
	['trips', TripsFileSchema, { generated_utc: ISO, trips: { t1: { status: 'on_time' } } }],
	['stop_departures', StopDeparturesFileSchema, { generated_utc: ISO }],
	[
		'alerts',
		AlertsFileSchema,
		{
			generated_utc: ISO,
			alerts: [{ id: 'a1', severity: 'watch', header_key: 'Travaux sur la ligne' }],
		},
	],
	[
		'routes_index',
		RoutesIndexSchema,
		{ generated_utc: ISO, routes: [{ id: '165', short: '165', type: 3 }] },
	],
	['route', RouteFileSchema, { generated_utc: ISO, id: '165' }],
	[
		'stops_index',
		StopsIndexSchema,
		{ generated_utc: ISO, stops: [{ id: 's1', name: 'Côte-des-Neiges', lat: 45.5, lon: -73.6 }] },
	],
	[
		'stop',
		StopFileSchema,
		{ generated_utc: ISO, id: 's1', name: 'Côte-des-Neiges', lat: 45.5, lon: -73.6 },
	],
	[
		'basemap',
		BasemapFileSchema,
		{ url: 'https://x/basemap.pmtiles', attribution: 'STM', generated_utc: ISO },
	],
];

describe('schema round-trip: every live family parses a minimal valid fixture', () => {
	for (const [label, schema, fixture] of CASES) {
		it(`[${label}] parses its minimal valid fixture`, () => {
			expect(() => schema.parse(fixture)).not.toThrow();
		});
	}
});

describe('network: delay_histogram + non_responding_by_route round-trip (additive optional)', () => {
	it('parses a network file carrying the 8-bucket delay histogram + per-route silent counts', () => {
		const fixture = {
			generated_utc: ISO,
			vehicles_in_service: 812,
			on_time_pct: 82,
			status_dist: {},
			delay_p50_min: 2,
			delay_p90_min: 9,
			non_responding: 14,
			feed_freshness_s: 31,
			coverage_pct: 96,
			delay_histogram: [
				{ lo_min: null, hi_min: -5, count: 3 },
				{ lo_min: -5, hi_min: -2, count: 12 },
				{ lo_min: -2, hi_min: 0, count: 40 },
				{ lo_min: 0, hi_min: 2 },
				{ lo_min: 2, hi_min: 5, count: 90 },
				{ lo_min: 5, hi_min: 10, count: 30 },
				{ lo_min: 10, hi_min: 15, count: 8 },
				{ lo_min: 15, hi_min: null, count: 2 },
			],
			non_responding_by_route: [
				{ route_id: '51', count: 9 },
				{ route_id: '105', count: 5 },
			],
		};
		expect(() => NetworkFileSchema.parse(fixture)).not.toThrow();
	});

	it('parses a network file with both new fields explicitly null (honest empty)', () => {
		const fixture = {
			generated_utc: ISO,
			vehicles_in_service: 812,
			on_time_pct: 82,
			status_dist: {},
			delay_p50_min: 2,
			delay_p90_min: 9,
			non_responding: 0,
			feed_freshness_s: 31,
			coverage_pct: 96,
			delay_histogram: null,
			non_responding_by_route: null,
		};
		expect(() => NetworkFileSchema.parse(fixture)).not.toThrow();
	});

	it('rejects a non_responding_by_route entry missing its required count', () => {
		const bad = {
			generated_utc: ISO,
			vehicles_in_service: 812,
			on_time_pct: 82,
			status_dist: {},
			delay_p50_min: 2,
			delay_p90_min: 9,
			non_responding: 1,
			feed_freshness_s: 31,
			coverage_pct: 96,
			non_responding_by_route: [{ route_id: '51' }],
		};
		expect(() => NetworkFileSchema.parse(bad)).toThrow();
	});
});

describe('stops_index: optional mode + routes round-trip', () => {
	it('parses a populated entry (mode + routes) alongside a minimal one (neither)', () => {
		const fixture = {
			generated_utc: ISO,
			stops: [
				{
					id: 's1',
					name: 'Berri-UQAM',
					lat: 45.51,
					lon: -73.56,
					mode: 'metro',
					routes: ['1', '165'],
				},
				{ id: 's2', name: 'Côte-des-Neiges', lat: 45.5, lon: -73.6 },
			],
		};
		expect(() => StopsIndexSchema.parse(fixture)).not.toThrow();
	});
});

describe('alerts: additive cause/effect/severity_level + url/active_periods round-trip', () => {
	it('parses alerts carrying cause/effect/severity_level, url/url_en, and active_periods', () => {
		const fixture = {
			generated_utc: ISO,
			alerts: [
				{
					id: 'a1',
					severity: 'high',
					header_key: 'Détour sur la ligne 33',
					cause: 'CONSTRUCTION',
					effect: 'DETOUR',
					severity_level: 'WARNING',
					url: 'https://stm.info/a',
					url_en: 'https://stm.info/en/a',
					active_periods: [
						{ start_utc: '2026-06-01T00:00:00Z', end_utc: '2026-06-02T00:00:00Z' },
						{ start_utc: '2026-06-10T00:00:00Z', end_utc: null },
					],
				},
				{ id: 'a2', severity: 'watch', header_key: 'Travaux' },
			],
		};
		expect(() => AlertsFileSchema.parse(fixture)).not.toThrow();
	});
});
