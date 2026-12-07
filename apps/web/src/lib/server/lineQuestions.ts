import type { LineId } from '../../../../../contracts/v2.ts';
import { alertDetailsAllowed } from '#lib/features/alerts/alertDetailsAllowed.ts';
import type { DateWindow } from '#lib/record/window.ts';
import type { RecordQuery } from './engineQuestion.ts';

const record = {
	punctuality: { measure: 'punctuality' },
	daily: { measure: 'on_time', group: 'day' },
	hourly: { measure: 'late', group: 'weekday_hour' },
	directions: { measure: 'punctuality', group: 'direction' },
	stops: { measure: 'punctuality', group: 'stop' },
	waiting: { measure: 'waiting_and_gaps' },
	offered: { measure: 'scheduled_frequency', group: 'hour' },
	delivery: { measure: 'trips_run', group: 'departure' },
	late: { measure: 'late', kind: 'departure', limit: '8' },
	crowding: { measure: 'crowding' },
	alerts: { measure: 'alert_counts' },
} as const;

export const lineScheduleQueries = {
	frequency: { measure: 'scheduled_frequency' },
	boundaries: { measure: 'service_delivered', group: 'day_type' },
} as const;

export const lineRecordQueries = { ...record, ...lineScheduleQueries };
export type LineSection = keyof typeof lineRecordQueries;
export type LineDirection = '0' | '1' | null;

/**
 * A line screen's question for one section, with the line's cuts. Its direction and alert
 * details are cuts too, which never change the form of its answer.
 */
type LineParameters = { [S in LineSection]: (typeof lineRecordQueries)[S] & { line: LineId } };
export type LineQuery<S extends LineSection = LineSection> = RecordQuery<LineParameters[S]>;

export function lineRecordQuery<S extends LineSection>(
	section: S,
	line: LineId,
	direction: LineDirection,
): LineQuery<S> {
	const parameters = lineRecordQueries[section];
	// A generic section cannot pair its parameters with its query in the type; each table entry
	// is the section's own parameters, so the pairing holds.
	return {
		path: 'kind' in parameters ? '/ranking' : '/measure',
		parameters: {
			...parameters,
			line,
			// The comparison always shows both directions. Alerts have only a line cut.
			...(direction && section !== 'alerts' && section !== 'directions' ? { direction } : {}),
		},
	} as LineQuery<S>;
}

export function lineScreenQuery<S extends LineSection>(
	section: S,
	line: LineId,
	direction: LineDirection,
	period: DateWindow,
): LineQuery<S> {
	const query = lineRecordQuery(section, line, direction);
	return section === 'alerts' && alertDetailsAllowed(period)
		? { ...query, parameters: { ...query.parameters, alert_details: '1' } }
		: query;
}

export function lineDirectionalFrequency(line: LineId) {
	return {
		path: '/measure',
		parameters: { ...lineScheduleQueries.frequency, line, group: 'direction' },
	} as const satisfies RecordQuery;
}
