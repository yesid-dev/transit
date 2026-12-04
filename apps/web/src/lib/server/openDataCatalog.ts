import { z } from 'zod';
import { query } from './engine.ts';

const bilingual = z.object({ en: z.string(), fr: z.string() });

const openDataColumn = z.object({
	name: z.string(),
	type: z.string(),
	nullable: z.boolean(),
});

const openDataTable = z.object({
	description: bilingual,
	columns: z.array(openDataColumn),
	file_count: z.int().nonnegative(),
	total_bytes: z.int().nonnegative(),
});

const openDataProvider = z.object({
	id: z.string(),
	city: bilingual,
	operator: bilingual,
	timezone: z.string(),
	first_date: z.iso.date().nullable(),
	last_date: z.iso.date().nullable(),
	day_count: z.int().nonnegative(),
	total_bytes: z.int().nonnegative(),
	tables: z.array(z.string()),
});

const starterQuery = z.object({
	id: z.string(),
	title: bilingual,
	description: bilingual,
	sql: z.string(),
});

export const openDataCatalogSchema = z.object({
	version: z.int().positive(),
	format: z.string(),
	generated_at: z.string(),
	cleaning_version: z.int().positive(),
	ducklake_url: z.url(),
	snapshot_url: z.url(),
	snapshot_sha256: z.string(),
	files_base_url: z.url(),
	providers: z.record(z.string(), openDataProvider),
	tables: z.record(z.string(), openDataTable),
	live_api: z.object({
		snapshot_url_template: z.string(),
		trips_url_template: z.string(),
		arrivals_url_template: z.string(),
	}),
	starter_queries: z.array(starterQuery),
});

export type OpenDataCatalog = z.infer<typeof openDataCatalogSchema>;

export function getOpenDataCatalog(visitorIp?: string | null) {
	return query(
		{ path: '/open-data/catalog.json', parameters: {} },
		openDataCatalogSchema,
		visitorIp,
	);
}
