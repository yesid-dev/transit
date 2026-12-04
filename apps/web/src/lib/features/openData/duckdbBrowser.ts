import type { AsyncDuckDB, AsyncDuckDBConnection } from '@duckdb/duckdb-wasm';
import {
	buildCreateViewStatements,
	formatSqlCell,
	referencedExplorerTables,
} from './openDataSnippets.ts';

export interface SqlQueryResult {
	columns: string[];
	rows: Record<string, string>[];
	allRows: Record<string, string>[];
	totalRows: number;
	truncated: boolean;
	durationMs: number;
}

const MAX_DISPLAY_ROWS = 200;

interface BrowserDuckDbSession {
	db: AsyncDuckDB;
	conn: AsyncDuckDBConnection;
	worker: Worker;
	views: Map<string, string>;
}

let dbPromise: Promise<BrowserDuckDbSession> | null = null;

function isFatalWasmError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /table index is out of bounds|memory access out of bounds|function signature mismatch|unreachable/i.test(
		message,
	);
}

async function resetBrowserDuckDb(session?: BrowserDuckDbSession): Promise<void> {
	dbPromise = null;
	if (!session) return;
	try {
		await session.conn.close();
	} catch {
		// Ignore teardown errors from a crashed worker.
	}
	try {
		await session.db.terminate();
	} catch {
		session.worker.terminate();
	}
}

async function getBrowserDuckDb(): Promise<BrowserDuckDbSession> {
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
		return { db, conn, worker, views: new Map<string, string>() };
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
	const session = await getBrowserDuckDb();
	try {
		const needed = referencedExplorerTables(sql, tableUrls);
		const toBind = needed.filter((table) => {
			const signature = (tableUrls[table] ?? []).join('|');
			return signature.length > 0 && session.views.get(table) !== signature;
		});
		if (toBind.length) {
			const statements = buildCreateViewStatements(tableUrls, toBind);
			for (let i = 0; i < toBind.length; i++) {
				await session.conn.query(statements[i]);
				session.views.set(toBind[i], (tableUrls[toBind[i]] ?? []).join('|'));
			}
		}
		const table = await session.conn.query(sql);
		const columns = table.schema.fields.map((field) => field.name);
		const totalRows = table.numRows;
		const rawRows = table.toArray();
		const allRows = rawRows.map((record) => {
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
		const rows = allRows.slice(0, MAX_DISPLAY_ROWS);
		return {
			columns,
			rows,
			allRows,
			totalRows,
			truncated: totalRows > MAX_DISPLAY_ROWS,
			durationMs: Math.max(1, Math.round(performance.now() - started)),
		};
	} catch (error) {
		if (isFatalWasmError(error)) {
			await resetBrowserDuckDb(session);
		}
		throw error;
	}
}
