import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCityId } from '#lib/engine/cityId.ts';
import type { DownloadListing } from '#lib/server/downloads.ts';
import { BROWSER_STARTER_QUERIES } from './openDataSnippets.ts';
import type { SqlQueryResult } from './duckdbBrowser.ts';
import SqlExplorer from './SqlExplorer.svelte';
import { defined } from '../../../tests/defined.ts';

const runBrowserSql =
	vi.fn<(sql: string, tableUrls: Record<string, readonly string[]>) => Promise<SqlQueryResult>>();

vi.mock('./duckdbBrowser.ts', () => ({
	runBrowserSql: (...args: Parameters<typeof runBrowserSql>) => runBrowserSql(...args),
}));

const sampleListing: DownloadListing = {
	city: parseCityId('demo'),
	service_date: '2026-12-02',
	cleaning_version: '13',
	status: 'complete',
	alerts_not_tracked: false,
	files: [
		{
			name: 'stop_events.parquet',
			byte_size: 4_800_000,
			sha256: '1'.repeat(64),
			url: 'https://data.yesid.dev/v2/demo/download/2026-12-02/stop_events.parquet?version=13',
		},
		{
			name: 'feed_polls.parquet',
			byte_size: 200_000,
			sha256: '2'.repeat(64),
			url: 'https://data.yesid.dev/v2/demo/download/2026-12-02/feed_polls.parquet?version=13',
		},
	],
	readme_url: null,
	licence: {
		name: { en: 'CC BY 4.0', fr: 'CC BY 4.0' },
		checked_on: '2026-11-22',
		attribution: { en: 'Demo Transit', fr: 'Demo Transit' },
		url: {
			en: 'https://creativecommons.org/licenses/by/4.0/',
			fr: 'https://creativecommons.org/licenses/by/4.0/',
		},
		changes: { en: 'Modified', fr: 'Modifié' },
		non_endorsement: { en: 'Independent', fr: 'Indépendant' },
		limits: { en: 'As is', fr: 'Tel quel' },
		contact: 'contact@yesid.dev',
	},
};

describe('SqlExplorer', () => {
	beforeEach(() => {
		runBrowserSql.mockReset();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it('runs queries, switches starters, resets SQL and results, copies SQL, and exports full CSV/JSON', async () => {
		const allRows = [
			{ line: '80', observed_stops: '120' },
			{ line: '51', observed_stops: '95' },
		];
		runBrowserSql.mockResolvedValue({
			columns: ['line', 'observed_stops'],
			rows: allRows.slice(0, 1),
			allRows,
			totalRows: 2,
			truncated: true,
			durationMs: 42,
		});

		const writeText = vi.fn().mockResolvedValue(undefined);
		Object.defineProperty(navigator, 'clipboard', {
			value: { writeText },
			configurable: true,
		});

		const downloadedBlobs: Array<{ filename: string; text: string }> = [];
		const originalCreateObjectURL = URL.createObjectURL;
		const originalRevokeObjectURL = URL.revokeObjectURL;
		const blobMap = new Map<string, Blob>();
		URL.createObjectURL = vi.fn((blob: Blob) => {
			const url = `blob:test-${blobMap.size + 1}`;
			blobMap.set(url, blob);
			return url;
		});
		URL.revokeObjectURL = vi.fn();
		const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			const blob = blobMap.get(this.href);
			if (blob) {
				void blob.text().then((text) => {
					downloadedBlobs.push({ filename: this.download, text });
				});
			}
		});

		try {
			const { getByRole, getByLabelText, queryByRole, getByText } = render(SqlExplorer, {
				locale: 'en',
				listings: [sampleListing],
				city: 'demo',
			});

			const editor = getByLabelText('DuckDB SQL query') as HTMLTextAreaElement;
			expect(editor.value).toBe(BROWSER_STARTER_QUERIES[0].sql);

			// Switch starter button
			await fireEvent.click(
				getByRole('button', { name: defined(BROWSER_STARTER_QUERIES[3]).title.en }),
			);
			expect(editor.value).toBe(BROWSER_STARTER_QUERIES[3]?.sql);

			// Edit SQL and run query
			await fireEvent.input(editor, {
				target: { value: 'SELECT 1 AS line, 2 AS observed_stops;' },
			});
			await fireEvent.click(getByRole('button', { name: 'Run query' }));

			await waitFor(() => {
				expect(getByText(/2 rows in 42 ms/)).toBeTruthy();
			});
			expect(runBrowserSql).toHaveBeenCalledTimes(1);

			// Copy SQL
			await fireEvent.click(getByRole('button', { name: 'Copy SQL' }));
			await waitFor(() => {
				expect(writeText).toHaveBeenCalledWith('SELECT 1 AS line, 2 AS observed_stops;');
				expect(getByRole('button', { name: 'Copied' })).toBeTruthy();
			});

			// Download CSV and JSON export full allRows (2 rows, not just the 1-row display slice)
			await fireEvent.click(getByRole('button', { name: 'Download CSV' }));
			await fireEvent.click(getByRole('button', { name: 'Download JSON' }));
			await waitFor(() => {
				expect(downloadedBlobs).toHaveLength(2);
			});
			const csv = downloadedBlobs.find((item) => item.filename.endsWith('.csv'));
			const json = downloadedBlobs.find((item) => item.filename.endsWith('.json'));
			expect(csv?.filename).toBe('transit-demo-query.csv');
			expect(csv?.text).toContain('80,120');
			expect(csv?.text).toContain('51,95');
			expect(json?.filename).toBe('transit-demo-query.json');
			expect(JSON.parse(json!.text)).toEqual(allRows);

			// Reset restores the active starter SQL and clears results + export buttons
			await fireEvent.click(getByRole('button', { name: 'Reset' }));
			expect(editor.value).toBe(BROWSER_STARTER_QUERIES[3]?.sql);
			expect(queryByRole('button', { name: 'Download CSV' })).toBeNull();
			expect(queryByRole('button', { name: 'Download JSON' })).toBeNull();
			expect(queryByRole('table')).toBeNull();
		} finally {
			clickSpy.mockRestore();
			URL.createObjectURL = originalCreateObjectURL;
			URL.revokeObjectURL = originalRevokeObjectURL;
		}
	});
});
