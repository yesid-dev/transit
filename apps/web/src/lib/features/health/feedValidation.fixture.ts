import type { z } from 'zod';
import type { FeedValidationReportSchema } from '#lib/schemas/feed_validation.ts';

type Payload = z.input<typeof FeedValidationReportSchema>;

/** One audit as the engine sends it: a timetable with findings and three live feeds, one silent. */
export function feedValidationPayload(): Payload {
	return {
		schema_version: 1,
		city: 'example',
		service_date: '2026-12-05',
		audited_at_utc: '2026-12-05T09:14:00Z',
		country_code: 'CA',
		schedule: {
			status: 'ok',
			validator: {
				name: 'MobilityData GTFS Schedule Validator',
				version: '7.1.0',
				source_url: 'https://github.com/MobilityData/gtfs-validator',
			},
			edition: {
				effective_date: '2026-12-01',
				captured_at_utc: '2026-11-28T04:00:00Z',
				sha256: 'a'.repeat(64),
				merged_parts: 1,
			},
			counts: {
				error_types: 2,
				errors: 21,
				warning_types: 2,
				warnings: 1449,
				info_types: 1,
				infos: 2,
			},
			system_error_count: 0,
			notices: [
				{
					code: 'decreasing_or_equal_stop_time_distance',
					severity: 'ERROR',
					total_notices: 18,
					rules_url:
						'https://gtfs-validator.mobilitydata.org/rules.html#decreasing_or_equal_stop_time_distance-rule',
					samples: [
						{ tripId: 't1', stopId: 'b', csvRowNumber: 44, shapeDistTraveled: 1200, extra: null },
					],
				},
				{
					code: 'foreign_key_violation',
					severity: 'ERROR',
					total_notices: 3,
					rules_url:
						'https://gtfs-validator.mobilitydata.org/rules.html#foreign_key_violation-rule',
					samples: [
						{
							childFilename: 'stop_times.txt',
							childFieldName: 'stop_id',
							parentFilename: 'stops.txt',
							parentFieldName: 'stop_id',
							fieldValue: 'station-with-a-very-long-identifier-0123456789-0123456789-0123456789',
							csvRowNumber: 90211,
							seventh: 'left out',
						},
					],
				},
				{
					code: 'missing_recommended_field',
					severity: 'WARNING',
					total_notices: 1412,
					rules_url:
						'https://gtfs-validator.mobilitydata.org/rules.html#missing_recommended_field-rule',
					samples: [
						{ filename: 'stops.txt', csvRowNumber: 2, fieldName: 'stop_desc' },
						{ filename: 'stops.txt', csvRowNumber: 3, fieldName: 'stop_desc' },
						{ filename: 'stops.txt', csvRowNumber: 4, fieldName: 'stop_desc' },
						{ filename: 'stops.txt', csvRowNumber: 5, fieldName: 'stop_desc' },
					],
				},
				{
					code: 'expired_calendar',
					severity: 'WARNING',
					total_notices: 37,
					rules_url: 'https://gtfs-validator.mobilitydata.org/rules.html#expired_calendar-rule',
					samples: [],
				},
				{
					code: 'unknown_column',
					severity: 'INFO',
					total_notices: 2,
					rules_url: 'https://gtfs-validator.mobilitydata.org/rules.html#unknown_column-rule',
					samples: [{ filename: 'routes.txt', fieldName: 'route_brand', index: 9 }],
				},
			],
			error: null,
		},
		realtime: {
			status: 'ok',
			validator: {
				name: 'MobilityData GTFS Realtime Validator',
				version: '1.0.0',
				source_url: 'https://github.com/MobilityData/gtfs-realtime-validator',
			},
			endpoints: [
				{
					endpoint: 'trip_updates',
					family: 'trip_updates',
					poll_count: 3,
					polling_interval_seconds: 60,
					latest_captured_at_utc: '2026-12-05T09:10:00Z',
					latest_header_timestamp: '2026-12-05T09:09:41Z',
					status: 'ok',
					error: null,
				},
				{
					endpoint: 'vehicle_positions',
					family: 'vehicle_positions',
					poll_count: 1,
					polling_interval_seconds: 20,
					latest_captured_at_utc: '2026-12-05T09:10:20Z',
					latest_header_timestamp: null,
					status: 'ok',
					error: null,
				},
				{
					endpoint: 'service_alerts',
					family: 'service_alerts',
					poll_count: 0,
					polling_interval_seconds: 60,
					latest_captured_at_utc: null,
					latest_header_timestamp: null,
					status: 'unavailable',
					error: 'no_recent_polls',
				},
			],
			counts: { error_types: 1, errors: 12, warning_types: 1, warnings: 2 },
			notices: [
				{
					code: 'E041',
					severity: 'ERROR',
					title: 'trip doesn’t have any stop time updates',
					description: 'Unless a trip is cancelled, it must have at least one stop time update.',
					total_occurrences: 12,
					families: ['trip_updates'],
					endpoints: ['trip_updates'],
					rules_url:
						'https://github.com/MobilityData/gtfs-realtime-validator/blob/master/RULES.md#E041',
					samples: ['trip_id 4411 does not have any stop_time_updates'],
					capture_interval_note: false,
				},
				{
					code: 'W007',
					severity: 'WARNING',
					title: 'Refresh interval more than 35 seconds',
					description: 'GTFS-realtime feeds should be refreshed at least every 30 seconds.',
					total_occurrences: 2,
					families: ['trip_updates', 'service_alerts'],
					endpoints: ['service_alerts', 'trip_updates'],
					rules_url:
						'https://github.com/MobilityData/gtfs-realtime-validator/blob/master/RULES.md#W007',
					samples: ['header.timestamp is 60 second(s) after the previous feed'],
					capture_interval_note: true,
				},
			],
			error: null,
		},
	};
}
