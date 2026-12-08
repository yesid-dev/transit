import { validCityId } from '#lib/engine/cityId.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { DownloadListing } from '#lib/server/downloads.ts';

export const OPEN_DATA_ORIGIN = 'https://data.yesid.dev';
export const DUCKLAKE_LATEST_URL = `${OPEN_DATA_ORIGIN}/v2/open-data/catalog.ducklake`;
export const OPEN_DATA_CATALOG_URL = `${OPEN_DATA_ORIGIN}/v2/open-data/catalog.json`;
export const OPEN_DATA_FILES_BASE = `${OPEN_DATA_ORIGIN}/v2/open-data/files`;

export const SQL_EXPLORER_TABLES = [
	'stop_events',
	'trip_days',
	'scheduled_stop_times',
	'vehicle_positions',
	'feed_polls',
	'prediction_samples',
	'segment_runs',
	'alerts',
] as const;

export type SqlExplorerTable = (typeof SQL_EXPLORER_TABLES)[number];

export interface BrowserStarterQuery {
	id: string;
	title: { en: string; fr: string };
	description: { en: string; fr: string };
	tables: readonly SqlExplorerTable[];
	sql: string;
}

export const BROWSER_STARTER_QUERIES: readonly [BrowserStarterQuery, ...BrowserStarterQuery[]] = [
	{
		id: 'on-time-by-line',
		title: {
			en: 'On-time share by line',
			fr: 'Ponctualité par ligne',
		},
		description: {
			en: 'Top 15 lines by observed stop arrivals in the selected dates.',
			fr: 'Les 15 lignes avec le plus de passages observés aux dates sélectionnées.',
		},
		tables: ['stop_events'],
		sql: `SELECT
  route_id AS line,
  COUNT(*) AS observed_stops,
  ROUND(100.0 * AVG(CASE WHEN delay_seconds BETWEEN -60 AND 300 THEN 1 ELSE 0 END), 1) AS on_time_pct,
  ROUND(MEDIAN(delay_seconds)) AS median_delay_s
FROM stop_events
WHERE delay_seconds IS NOT NULL
  AND route_has_live_data
GROUP BY route_id
HAVING COUNT(*) >= 30
ORDER BY observed_stops DESC
LIMIT 15;`,
	},
	{
		id: 'missing-data-split',
		title: {
			en: 'Vehicle silent vs. feed down',
			fr: 'Véhicule muet vs flux indisponible',
		},
		description: {
			en: 'Daily stop arrivals split by observed, silent vehicle, and feed gap.',
			fr: 'Passages quotidiens répartis entre observés, véhicule muet et panne de flux.',
		},
		tables: ['stop_events'],
		sql: `SELECT
  service_date,
  COUNT(*) AS scheduled_stops,
  COUNT(*) FILTER (WHERE delay_seconds IS NOT NULL) AS observed,
  COUNT(*) FILTER (WHERE delay_seconds IS NULL AND coalesce(trip_exclusion_reason, '') != 'capture_gap') AS vehicle_silent,
  COUNT(*) FILTER (WHERE delay_seconds IS NULL AND trip_exclusion_reason = 'capture_gap') AS feed_down
FROM stop_events
WHERE route_has_live_data
GROUP BY service_date
ORDER BY service_date DESC;`,
	},
	{
		id: 'trip-outcomes',
		title: {
			en: 'Scheduled vs. ran vs. cancelled trips',
			fr: 'Trajets prévus, effectués et annulés',
		},
		description: {
			en: 'Trip delivery counts by operating state across the selected dates.',
			fr: 'Nombre de trajets selon leur état d’exploitation aux dates sélectionnées.',
		},
		tables: ['trip_days'],
		sql: `SELECT
  service_date,
  state,
  COUNT(*) AS trips
FROM trip_days
WHERE route_has_live_data
GROUP BY service_date, state
ORDER BY service_date DESC, trips DESC;`,
	},
	{
		id: 'feed-polls',
		title: {
			en: 'Live feed poll health',
			fr: 'État des vérifications de flux',
		},
		description: {
			en: 'Poll counts by feed family and result.',
			fr: 'Nombre de vérifications par famille de flux et par résultat.',
		},
		tables: ['feed_polls'],
		sql: `SELECT
  feed,
  result,
  COUNT(*) AS polls
FROM feed_polls
GROUP BY feed, result
ORDER BY feed, polls DESC;`,
	},
];

function sanitizeCity(city: string): string {
	return validCityId(city) ? city : 'city';
}

export function duckLakeCliSnippet(city: string, ducklakeUrl = DUCKLAKE_LATEST_URL): string {
	const safeCity = sanitizeCity(city);
	return `INSTALL ducklake;
LOAD ducklake;
ATTACH 'ducklake:${ducklakeUrl}' AS transit (READ_ONLY);

SELECT
  service_date,
  COUNT(*) FILTER (WHERE delay_seconds IS NOT NULL) AS observed_stops,
  ROUND(100.0 * AVG(CASE WHEN delay_seconds BETWEEN -60 AND 300 THEN 1 ELSE 0 END), 1) AS on_time_pct
FROM transit.stop_events
WHERE provider = '${safeCity}'
  AND service_date >= CURRENT_DATE - INTERVAL 7 DAY
GROUP BY service_date
ORDER BY service_date DESC;`;
}

export function duckLakePythonSnippet(city: string, ducklakeUrl = DUCKLAKE_LATEST_URL): string {
	const safeCity = sanitizeCity(city);
	return `import duckdb

con = duckdb.connect()
con.execute("INSTALL ducklake; LOAD ducklake;")
con.execute("ATTACH 'ducklake:${ducklakeUrl}' AS transit (READ_ONLY);")

df = con.execute("""
    SELECT route_id, COUNT(*) AS stops
    FROM transit.stop_events
    WHERE provider = '${safeCity}'
    GROUP BY route_id
    ORDER BY stops DESC
    LIMIT 10
""").df()
print(df)`;
}

export function liveArrivalsSnippet(city: string, origin = OPEN_DATA_ORIGIN): string {
	const safeCity = sanitizeCity(city);
	return `curl "${origin}/v2/${safeCity}/live-arrivals?stops=STOP_ID_1,STOP_ID_2&limit=8"`;
}

export function recordApiSnippet(
	city: string,
	from: string,
	to: string,
	origin = OPEN_DATA_ORIGIN,
): string {
	const safeCity = sanitizeCity(city);
	return `# Missing data split (vehicle silent vs. feed down) + hours covered
curl "${origin}/v2/${safeCity}/missing-data?from=${from}&to=${to}"

# GPS position integrity diagnostics
curl "${origin}/v2/${safeCity}/gps-integrity?from=${from}&to=${to}"`;
}

export type ListedDownloadDay = Pick<
	DownloadListing,
	'service_date' | 'cleaning_version' | 'status' | 'files'
> & {
	city: string;
};

export function buildOpenDataTableUrls(
	listings: readonly ListedDownloadDay[],
	origin = OPEN_DATA_ORIGIN,
): Record<string, string[]> {
	const byTable: Record<string, string[]> = {};
	const allowed = new Set<string>(SQL_EXPLORER_TABLES);
	for (const day of listings) {
		if (day.status !== 'complete') continue;
		const city = encodeURIComponent(day.city);
		const version = day.cleaning_version.replace(/^v/i, '');
		for (const file of day.files) {
			if (!file.name.endsWith('.parquet')) continue;
			const table = file.name.slice(0, -'.parquet'.length);
			if (!allowed.has(table)) continue;
			const url = `${origin}/v2/open-data/files/${city}/${day.service_date}/v${version}/${table}.parquet`;
			(byTable[table] ??= []).push(url);
		}
	}
	return byTable;
}

export function referencedExplorerTables(
	sql: string,
	tableUrls: Record<string, readonly string[]>,
): SqlExplorerTable[] {
	const available = SQL_EXPLORER_TABLES.filter((table) => (tableUrls[table]?.length ?? 0) > 0);
	const matched = available.filter((table) => new RegExp(`\\b${table}\\b`, 'i').test(sql));
	return matched.length ? matched : available;
}

export function buildCreateViewStatements(
	tableUrls: Record<string, readonly string[]>,
	onlyTables: readonly SqlExplorerTable[] = SQL_EXPLORER_TABLES,
): string[] {
	const statements: string[] = [];
	for (const table of onlyTables) {
		const urls = tableUrls[table];
		if (!urls?.length) continue;
		const list = urls.map((url) => `'${url.replaceAll("'", "''")}'`).join(', ');
		statements.push(
			`CREATE OR REPLACE VIEW ${table} AS SELECT * FROM read_parquet([${list}], union_by_name = true);`,
		);
	}
	return statements;
}

export function formatSqlCell(value: unknown): string {
	if (value === null || value === undefined) return '';
	if (typeof value === 'bigint') return value.toString();
	if (value instanceof Date) return value.toISOString();
	if (typeof value === 'object') return JSON.stringify(value);
	return String(value);
}

export function serializeResultsCsv(
	columns: readonly string[],
	rows: readonly Record<string, string>[],
): string {
	const escape = (cell: string) =>
		/[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
	const lines = [
		columns.map(escape).join(','),
		...rows.map((row) => columns.map((col) => escape(row[col] ?? '')).join(',')),
	];
	return lines.join('\r\n') + '\r\n';
}

export function explorerCopy(locale: Locale) {
	const fr = locale === 'fr';
	return {
		sectionTitle: fr ? 'Interroger dans le navigateur (SQL)' : 'Query in the browser (SQL)',
		sectionLead: fr
			? 'Exécutez du SQL directement sur les fichiers Parquet propres de la période sélectionnée avec DuckDB-WASM. Tout tourne localement dans votre navigateur par requêtes HTTP Range.'
			: 'Run SQL directly against the clean Parquet files for the selected dates using DuckDB-WASM. Everything runs locally in your browser over HTTP Range requests.',
		startersLabel: fr ? 'Requêtes de départ' : 'Starter queries',
		editorLabel: fr ? 'Requête SQL DuckDB' : 'DuckDB SQL query',
		run: fr ? 'Exécuter la requête' : 'Run query',
		running: fr ? 'Exécution…' : 'Running…',
		loadingEngine: fr
			? 'Chargement de DuckDB dans votre navigateur…'
			: 'Loading DuckDB in your browser…',
		reset: fr ? 'Réinitialiser' : 'Reset',
		copySql: fr ? 'Copier le SQL' : 'Copy SQL',
		copied: fr ? 'Copié' : 'Copied',
		downloadCsv: fr ? 'Télécharger CSV' : 'Download CSV',
		downloadJson: fr ? 'Télécharger JSON' : 'Download JSON',
		noFiles: fr
			? 'Aucun fichier Parquet confirmé pour les dates affichées. Choisissez des jours complets pour lancer des requêtes.'
			: 'No confirmed Parquet files for the dates shown. Pick complete days to run queries.',
		availableViews: fr
			? 'Tables prêtes pour cette période\u00a0:'
			: 'Tables ready for this window:',
		rowCapNote: (shown: number, total: number) =>
			fr
				? `Affichage des ${shown} premières lignes sur ${total}. Exportez en CSV ou JSON pour tout récupérer.`
				: `Showing first ${shown} of ${total} rows. Export CSV or JSON for the full result.`,
		queryStats: (rows: number, ms: number) =>
			fr ? `${rows} lignes en ${ms} ms` : `${rows} rows in ${ms} ms`,
		emptyResult: fr ? 'La requête n’a retourné aucune ligne.' : 'The query returned no rows.',
	};
}
