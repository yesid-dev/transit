import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import { buildCreateViewStatements, formatSqlCell } from './openDataSnippets.ts';

export interface SqlQueryResult {
	columns: string[];
	rows: Record<string, string>[];
	totalRows: number;
	truncated: boolean;
	durationMs: number;
}

const MAX_DISPLAY_ROWS = 200;

let dbPromise: Promise<{ db: AsyncDuckDB; conn: AsyncDuckDBConnection }> | null = null;
let lastViewsSignature = '';

async function getBrowserDuckDb(): Promise<{ db: AsyncDuckDB; conn: AsyncDuckDBConnection }> {
	if (dbPromise) return dbPromise;
	dbPromise = (async () => {
		const duckdb = await import('@duckdb/duckdb-wasm');
		const bundles = duckdb.getJsDelivrBundles();
		const bundle = await duckdb.selectBundle(bundles);
		if (!bundle.mainWorker) {
			throw new Error('DuckDB-WASM worker bundle unavailable in this browser.');
		}
		// Fetch the pinned worker script and wrap it in a same-origin blob URL for strict CSP.
		const workerResponse = await fetch(bundle.mainWorker);
		if (!workerResponse.ok) {
			throw new Error(`Failed to fetch DuckDB worker (${workerResponse.status}).`);
		}
		const workerSource = await workerResponse.text();
		const workerBlob = new Blob([workerSource], { type: 'text/javascript' });
		const workerUrl = URL.createObjectURL(workerBlob);
		const worker = new Worker(workerUrl);
		const logger = new duckdb.ConsoleLogger(duckdb.LogLevel.WARNING);
		const db = new duckdb.AsyncDuckDB(logger, worker);
		await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
		URL.revokeObjectURL(workerUrl);
		const conn = await db.connect();
		return { db, conn };
	})().catch((error) => {
		dbPromise = null;
		throw error;
	});
	return dbPromise;
}

export async function runBrowserSql(
	sql: string,
	tableUrls: Record<string, readonly string[]>,
): Promise<SqlQueryResult> {
	const started = performance.now();
	const { conn } = await getBrowserDuckDb();
	const statements = buildCreateViewStatements(tableUrls);
	const signature = statements.join('\n');
	if (signature && signature !== lastViewsSignature) {
		for (const statement of statements) {
			await conn.query(statement);
		}
		lastViewsSignature = signature;
	}
	const table = await conn.query(sql);
	const columns = table.schema.fields.map((field) => field.name);
	const totalRows = table.numRows;
	const rawRows = table.toArray();
	const limited = rawRows.slice(0, MAX_DISPLAY_ROWS);
	const rows = limited.map((record) => {
		const plain =
			typeof (record as { toJSON?: () => Record<string, unknown> }).toJSON === 'function'
				? (record as { toJSON: () => Record<string, unknown> }).toJSON()
				: (record as Record<string, unknown>);
		const formatted: Record<string, string> = {};
		for (const col of columns) {
			formatted[col] = formatSqlCell(plain[col]);
		}
		return formatted;
	});
	return {
		columns,
		rows,
		totalRows,
		truncated: totalRows > MAX_DISPLAY_ROWS,
		durationMs: Math.max(1, Math.round(performance.now() - started)),
	};
}
