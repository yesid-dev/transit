import { z } from 'zod';

/**
 * A link from the audit, kept only when it is a plain web address. Anything else (a script
 * address, a relative path, an empty string) reads as no link, so the page never draws it.
 */
export function safeHttpUrl(value: string): string | null {
	try {
		const url = new URL(value);
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
	} catch {
		return null;
	}
}

const link = z.string().transform(safeHttpUrl);
const count = z.int().nonnegative();
const day = z.iso.date();
const stamp = z.iso.datetime({ offset: true });
const status = z.enum(['ok', 'unavailable', 'failed']);
const validator = z.object({
	name: z.string(),
	version: z.string().nullable(),
	source_url: link,
});

const scheduleNotice = z.object({
	code: z.string(),
	severity: z.enum(['ERROR', 'WARNING', 'INFO']),
	total_notices: count,
	rules_url: link,
	samples: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
});

const realtimeNotice = z.object({
	code: z.string(),
	severity: z.enum(['ERROR', 'WARNING']),
	title: z.string(),
	description: z.string(),
	total_occurrences: count,
	families: z.array(z.string()),
	endpoints: z.array(z.string()),
	rules_url: link,
	samples: z.array(z.string()),
	capture_interval_note: z.boolean(),
});

const realtimeEndpoint = z.object({
	endpoint: z.string(),
	family: z.enum(['trip_updates', 'vehicle_positions', 'service_alerts']),
	poll_count: count,
	polling_interval_seconds: z.number().nonnegative(),
	latest_captured_at_utc: stamp.nullable(),
	latest_header_timestamp: stamp.nullable(),
	status,
	error: z.string().nullable(),
});

/** One city's published feed audit: its timetable and live files checked against the GTFS specifications. */
export const FeedValidationReportSchema = z.object({
	schema_version: z.literal(1),
	city: z.string(),
	service_date: day,
	audited_at_utc: stamp,
	country_code: z.string().nullable(),
	schedule: z.object({
		status,
		validator,
		edition: z
			.object({
				effective_date: day,
				captured_at_utc: stamp.nullable(),
				sha256: z.string(),
				merged_parts: count,
			})
			.nullable(),
		counts: z
			.object({
				error_types: count,
				errors: count,
				warning_types: count,
				warnings: count,
				info_types: count,
				infos: count,
			})
			.nullable(),
		system_error_count: count.nullable(),
		notices: z.array(scheduleNotice),
		error: z.string().nullable(),
	}),
	realtime: z.object({
		status,
		validator,
		endpoints: z.array(realtimeEndpoint),
		counts: z
			.object({
				error_types: count,
				errors: count,
				warning_types: count,
				warnings: count,
			})
			.nullable(),
		notices: z.array(realtimeNotice),
		error: z.string().nullable(),
	}),
});

/** `GET /v2/<city>/feed-validation`: `validation` is null until an audit is published. */
export const FeedValidationResponseSchema = z.object({
	city: z.string(),
	validation: FeedValidationReportSchema.nullable(),
});

export type FeedValidationReport = z.infer<typeof FeedValidationReportSchema>;
export type FeedValidationStatus = z.infer<typeof status>;
export type FeedValidationFamily = z.infer<typeof realtimeEndpoint>['family'];
export type ScheduleNotice = z.infer<typeof scheduleNotice>;
export type RealtimeNotice = z.infer<typeof realtimeNotice>;
export type RealtimeEndpoint = z.infer<typeof realtimeEndpoint>;
