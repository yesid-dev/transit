import { z } from 'zod';
import type {
	LocalizedText,
	OpenDataCatalog,
	OpenDataColumn,
	OpenDataDay,
	OpenDataDayFile,
	OpenDataDuckLake,
	OpenDataLiveApi,
	OpenDataProvider,
	OpenDataProviderLicence,
	OpenDataStarterQuery,
	OpenDataSummary,
	OpenDataTable,
} from '../../../../../contracts/v2.ts';
import { cityIdSchema } from '#lib/schemas/types.ts';
import { query } from './engine.ts';

export type { OpenDataCatalog, OpenDataProvider, OpenDataTable };

const bilingual = z.object({ en: z.string(), fr: z.string() }) satisfies z.ZodType<LocalizedText>;
const links = z.object({ en: z.url(), fr: z.url() }) satisfies z.ZodType<LocalizedText>;

const openDataColumn = z.object({
	name: z.string(),
	type: z.string(),
	nullable: z.boolean(),
}) satisfies z.ZodType<OpenDataColumn>;

const openDataTable = z.object({
	name: z.string(),
	file: z.string(),
	primary_key: z.array(z.string()),
	description: bilingual,
	columns: z.array(openDataColumn),
}) satisfies z.ZodType<OpenDataTable>;

const openDataDayFile = z.object({
	rows: z.int().nonnegative(),
	byte_size: z.int().nonnegative(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	path: z.string(),
}) satisfies z.ZodType<OpenDataDayFile>;

const openDataDay = z.object({
	service_date: z.iso.date(),
	source_date: z.iso.date().optional(),
	alerts_tracked: z.boolean(),
	files: z.record(z.string(), openDataDayFile),
}) satisfies z.ZodType<OpenDataDay>;

const openDataProviderLicence = z.object({
	checked_on: z.iso.date(),
	source_date_required: z.boolean(),
	latest_source_date: z.iso.date().nullable(),
	name: bilingual,
	attribution: bilingual,
	url: links,
	limits: bilingual,
	non_endorsement: bilingual,
}) satisfies z.ZodType<OpenDataProviderLicence>;

const openDataProvider = z.object({
	id: cityIdSchema(),
	name: z.string(),
	timezone: z.string(),
	labels: z.record(z.string(), z.object({ city: z.string(), operator: z.string() })),
	record_from: z.iso.date().nullable(),
	record_through: z.iso.date().nullable(),
	days_measured: z.int().nonnegative(),
	latest_source_date: z.iso.date().nullable(),
	alerts_tracked: z.boolean(),
	total_bytes: z.int().nonnegative(),
	total_rows: z.int().nonnegative(),
	licence: openDataProviderLicence.nullable(),
	days: z.array(openDataDay),
}) satisfies z.ZodType<OpenDataProvider>;

const openDataDuckLake = z.object({
	url: z.url(),
	snapshot_url: z.url(),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	byte_size: z.int().nonnegative(),
	duckdb_min_version: z.string(),
	attach_sql: z.string(),
}) satisfies z.ZodType<OpenDataDuckLake>;

const openDataSummary = z.object({
	providers: z.int().nonnegative(),
	days: z.int().nonnegative(),
	files: z.int().nonnegative(),
	total_bytes: z.int().nonnegative(),
}) satisfies z.ZodType<OpenDataSummary>;

const openDataLiveApi = z.object({
	snapshot_url_template: z.string(),
	trips_url_template: z.string(),
	arrivals_url_template: z.string(),
}) satisfies z.ZodType<OpenDataLiveApi>;

const starterQuery = z.object({
	id: z.string(),
	title: bilingual,
	description: bilingual,
	sql: z.string(),
}) satisfies z.ZodType<OpenDataStarterQuery>;

export const openDataCatalogSchema = z.object({
	format_version: z.int().positive(),
	generated_at_utc: z.string(),
	cleaning_version: z.string(),
	builder_git_commit: z.string().nullable(),
	ducklake: openDataDuckLake,
	files_base_url: z.url(),
	live_api: openDataLiveApi,
	summary: openDataSummary,
	providers: z.array(openDataProvider),
	tables: z.array(openDataTable),
	starter_queries: z.array(starterQuery),
}) satisfies z.ZodType<OpenDataCatalog>;

const _exactOpenDataCatalog: z.infer<typeof openDataCatalogSchema> = {} as OpenDataCatalog;

export function getOpenDataCatalog(visitorIp?: string | null) {
	return query(
		{ path: '/open-data/catalog.json', parameters: {} },
		openDataCatalogSchema,
		visitorIp,
	);
}
