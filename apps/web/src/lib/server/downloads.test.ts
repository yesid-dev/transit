import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineQuestion } from './engineQuestion.ts';
import type { EngineResult } from './engineTransport.ts';

const queryMock =
	vi.fn<
		(
			question: EngineQuestion,
			schema: unknown,
			visitorIp?: string | null,
		) => Promise<EngineResult<unknown>>
	>();

vi.mock('./engine.ts', () => ({
	query: (...args: Parameters<typeof queryMock>) => queryMock(...args),
}));

import { downloadWindow, getDownloadWindow } from './downloads.ts';
import { parseCityId } from '#lib/engine/cityId.ts';
import { openDataCatalogSchema } from './openDataCatalog.ts';

const DEMO = parseCityId('demo');

const licence = {
	name: { en: 'CC BY 4.0', fr: 'CC BY 4.0' },
	checked_on: '2026-11-22',
	attribution: { en: 'Demo Transit', fr: 'Demo Transit' },
	url: { en: 'https://example.org/licence', fr: 'https://example.org/licence' },
	changes: { en: 'Modified', fr: 'Modifié' },
	non_endorsement: { en: 'Independent', fr: 'Indépendant' },
	limits: { en: 'As is', fr: 'Tel quel' },
	contact: 'contact@yesid.dev',
};

function dayListing(serviceDate: string) {
	return {
		city: 'demo',
		service_date: serviceDate,
		cleaning_version: '13',
		status: 'complete' as const,
		alerts_not_tracked: false,
		files: [
			{
				name: 'stop_events.parquet',
				byte_size: 4_800_000,
				sha256: '1'.repeat(64),
				url: `https://data.yesid.dev/v2/demo/download/${serviceDate}/stop_events.parquet?version=13`,
			},
		],
		readme_url: null,
		licence,
	};
}

describe('downloads server loader', () => {
	beforeEach(() => {
		queryMock.mockReset();
	});

	it('keeps the full selected period without 7-day slicing', () => {
		expect(downloadWindow({ from: '2026-10-13', to: '2026-11-27' })).toEqual({
			from: '2026-10-13',
			to: '2026-11-27',
		});
	});

	it('fetches multi-day download periods in one range request', async () => {
		queryMock.mockResolvedValue({
			kind: 'answer',
			answer: {
				city: 'demo',
				from: '2026-11-01',
				to: '2026-11-10',
				cleaning_version: '13',
				unavailable: false,
				days: Array.from({ length: 10 }, (_, i) =>
					dayListing(`2026-11-${String(i + 1).padStart(2, '0')}`),
				),
			},
		});

		const result = await getDownloadWindow(
			DEMO,
			{ from: '2026-11-01', to: '2026-11-10' },
			'192.0.2.1',
		);

		expect(queryMock).toHaveBeenCalledTimes(1);
		expect(queryMock.mock.calls[0]?.[0]).toMatchObject({
			path: '/demo/download',
			parameters: { from: '2026-11-01', to: '2026-11-10' },
		});
		expect(result.kind).toBe('answer');
		expect(result.unavailable).toBe(false);
		expect(result.listings).toHaveLength(10);
	});

	it('falls back to per-day requests when an older proxy rejects range params with 400', async () => {
		queryMock
			.mockResolvedValueOnce({ kind: 'unreachable', status: 400 })
			.mockResolvedValueOnce({ kind: 'answer', answer: dayListing('2026-11-01') })
			.mockResolvedValueOnce({ kind: 'answer', answer: dayListing('2026-11-02') });

		const result = await getDownloadWindow(DEMO, { from: '2026-11-01', to: '2026-11-02' });

		expect(queryMock).toHaveBeenCalledTimes(3);
		expect(result.kind).toBe('answer');
		expect(result.unavailable).toBe(false);
		expect(result.listings.map((day) => day.service_date)).toEqual(['2026-11-01', '2026-11-02']);
	});

	it('parses the real /v2/open-data/catalog.json shape served by the data proxy', () => {
		const parsed = openDataCatalogSchema.parse({
			format_version: 1,
			generated_at_utc: '2026-12-07T16:27:50.440492+00:00',
			cleaning_version: '13',
			builder_git_commit: 'e0b68a9004cab6c2188206cb51d1f6ad3304ccc0',
			ducklake: {
				url: 'https://data.yesid.dev/v2/open-data/catalog.ducklake',
				snapshot_url:
					'https://data.yesid.dev/v2/open-data/snapshots/transit-d7726492dbb513ce.ducklake',
				sha256: 'd'.repeat(64),
				byte_size: 6_565_888,
				duckdb_min_version: '1.3.0',
				attach_sql:
					"INSTALL ducklake; LOAD ducklake;\nATTACH 'ducklake:https://data.yesid.dev/v2/open-data/catalog.ducklake' AS transit (READ_ONLY);",
			},
			files_base_url: 'https://data.yesid.dev/v2/open-data/files/',
			live_api: {
				snapshot_url_template: 'https://data.yesid.dev/v2/{city}/live',
				trips_url_template: 'https://data.yesid.dev/v2/{city}/live-trips?stop={stop_id}',
				arrivals_url_template:
					'https://data.yesid.dev/v2/{city}/live-arrivals?stops={stop_ids}&limit=10',
			},
			summary: {
				providers: 1,
				days: 2,
				files: 16,
				total_bytes: 3_259_287,
			},
			providers: [
				{
					id: 'demo',
					name: 'Demo Transit',
					timezone: 'America/Toronto',
					labels: {
						en: { city: 'Demo', operator: 'Demo Transit' },
						fr: { city: 'Demo', operator: 'Demo Transit' },
					},
					record_from: '2026-12-05',
					record_through: '2026-12-06',
					days_measured: 2,
					latest_source_date: null,
					alerts_tracked: true,
					total_bytes: 3_259_287,
					total_rows: 282_596,
					licence: {
						checked_on: '2026-12-05',
						source_date_required: false,
						latest_source_date: null,
						name: licence.name,
						attribution: licence.attribution,
						url: licence.url,
						limits: licence.limits,
						non_endorsement: licence.non_endorsement,
					},
					days: [
						{
							service_date: '2026-12-05',
							alerts_tracked: true,
							files: {
								stop_events: {
									rows: 21_785,
									byte_size: 277_772,
									sha256: 'e'.repeat(64),
									path: 'demo/2026-12-05/v13/stop_events.parquet',
								},
							},
						},
					],
				},
			],
			tables: [
				{
					name: 'stop_events',
					file: 'stop_events.parquet',
					primary_key: ['provider', 'service_date', 'trip_id', 'stop_sequence'],
					description: { en: 'Stop arrivals.', fr: 'Passages aux arrets.' },
					columns: [{ name: 'provider', type: 'VARCHAR', nullable: false }],
				},
			],
			starter_queries: [
				{
					id: 'daily_on_time',
					title: { en: 'Daily on-time share', fr: 'Part a l heure' },
					description: { en: 'Daily share.', fr: 'Part quotidienne.' },
					sql: 'SELECT 1;',
				},
			],
		});
		expect(parsed.providers[0]?.days_measured).toBe(2);
		expect(parsed.providers[0]?.record_from).toBe('2026-12-05');
	});
});
