import { describe, expect, it } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { DownloadListing } from '#lib/server/downloads.ts';
import {
	BROWSER_STARTER_QUERIES,
	buildCreateViewStatements,
	buildOpenDataTableUrls,
	duckLakeCliSnippet,
	duckLakePythonSnippet,
	explorerCopy,
	formatSqlCell,
	liveArrivalsSnippet,
	recordApiSnippet,
	referencedExplorerTables,
	serializeResultsCsv,
} from './openDataSnippets.ts';

const sampleListing: DownloadListing = {
	city: parseCityId('octranspo'),
	service_date: '2026-11-20',
	cleaning_version: '13',
	status: 'complete',
	alerts_not_tracked: true,
	files: [
		{
			name: 'stop_events.parquet',
			byte_size: 4_800_000,
			sha256: '1'.repeat(64),
			url: 'https://data.yesid.dev/v2/octranspo/download/2026-11-20/stop_events.parquet?version=13',
		},
		{
			name: 'trip_days.parquet',
			byte_size: 500_000,
			sha256: '2'.repeat(64),
			url: 'https://data.yesid.dev/v2/octranspo/download/2026-11-20/trip_days.parquet?version=13',
		},
	],
	readme_url: null,
	licence: {
		name: { en: 'OGL', fr: 'LGO' },
		checked_on: '2026-11-22',
		attribution: { en: 'Ottawa', fr: 'Ottawa' },
		url: { en: 'https://ottawa.ca', fr: 'https://ottawa.ca' },
		changes: { en: 'Modified', fr: 'Modifié' },
		non_endorsement: { en: 'Independent', fr: 'Indépendant' },
		limits: { en: 'As is', fr: 'Tel quel' },
		contact: 'contact@yesid.dev',
	},
};

describe('openDataSnippets', () => {
	it('builds open-data Range URLs and DuckDB CREATE VIEW statements for complete days', () => {
		const urls = buildOpenDataTableUrls([
			sampleListing,
			{ ...sampleListing, service_date: '2026-11-19', status: 'missing', files: [] },
		]);
		expect(urls).toEqual({
			stop_events: [
				'https://data.yesid.dev/v2/open-data/files/octranspo/2026-11-20/v13/stop_events.parquet',
			],
			trip_days: [
				'https://data.yesid.dev/v2/open-data/files/octranspo/2026-11-20/v13/trip_days.parquet',
			],
		});
		const statements = buildCreateViewStatements(urls);
		expect(statements).toHaveLength(2);
		expect(statements[0]).toContain(
			'CREATE OR REPLACE VIEW stop_events AS SELECT * FROM read_parquet',
		);
		expect(statements[0]).toContain('union_by_name = true');
	});

	it('generates valid Frozen DuckLake, Live Arrivals, and Record API snippets', () => {
		expect(duckLakeCliSnippet('stm')).toContain(
			"ATTACH 'ducklake:https://data.yesid.dev/v2/open-data/catalog.ducklake' AS transit (READ_ONLY);",
		);
		expect(duckLakePythonSnippet('sto')).toContain("WHERE provider = 'sto'");
		expect(liveArrivalsSnippet('octranspo')).toBe(
			'curl "https://data.yesid.dev/v2/octranspo/live-arrivals?stops=STOP_ID_1,STOP_ID_2&limit=8"',
		);
		expect(recordApiSnippet('stm', '2026-11-01', '2026-11-07')).toContain('/v2/stm/missing-data');
		expect(recordApiSnippet('stm', '2026-11-01', '2026-11-07')).toContain('/v2/stm/gps-integrity');
	});

	it('provides 4 starter queries and bilingual copy with clean CSV serialization', () => {
		expect(BROWSER_STARTER_QUERIES).toHaveLength(4);
		const feedPollsStarter = BROWSER_STARTER_QUERIES.find((item) => item.id === 'feed-polls');
		expect(feedPollsStarter?.sql).toContain('SELECT\n  feed,\n  result,');
		expect(
			referencedExplorerTables('SELECT * FROM stop_events LIMIT 5', {
				stop_events: ['https://data.yesid.dev/a.parquet'],
				trip_days: ['https://data.yesid.dev/b.parquet'],
			}),
		).toEqual(['stop_events']);
		expect(explorerCopy('fr').availableViews).toContain('\u00a0:');
		expect(formatSqlCell(42n)).toBe('42');
		expect(formatSqlCell(null)).toBe('');
		expect(serializeResultsCsv(['line', 'note'], [{ line: '80', note: 'hello, "world"' }])).toBe(
			'line,note\r\n80,"hello, ""world"""\r\n',
		);
	});

	it('says vehicle, never bus, in the words and columns a visitor reads', () => {
		const split = BROWSER_STARTER_QUERIES.find(({ id }) => id === 'missing-data-split')!;
		expect(split.title.en).toBe('Vehicle silent vs. feed down');
		expect(split.sql).toContain('AS vehicle_silent');
		expect(recordApiSnippet('stm', '2026-12-01', '2026-12-02')).not.toMatch(/\bbus\b/i);
	});
});
