import type { StopId } from '../../../../../contracts/v2.ts';
import {
	getDelayDistribution,
	getRecordAnswer,
	type EnginePeriod,
	type RecordOrder,
	type RecordQuery,
} from './engine.ts';
import { alertDetailsAllowed } from '#lib/features/alerts/alertDetailsAllowed.ts';
import { readingFilter, type Complete } from './readingFilter.ts';
import type { EntityIdentity } from './entityIdentity.ts';

export const stopRecordQueries = {
	punctuality: { measure: 'punctuality' },
	byLine: { measure: 'on_time', group: 'line' },
	waiting: { measure: 'waiting_and_gaps', group: 'line' },
	hourly: { measure: 'on_time', group: 'hour' },
	daily: { measure: 'on_time', group: 'day' },
	alerts: { measure: 'alert_counts' },
	accessibility: { measure: 'accessible_stops' },
} as const;

export type StopSection = keyof typeof stopRecordQueries | 'delay';

export function stopRecordQuery(section: StopSection, stop: StopId): RecordQuery {
	return {
		path: '/measure',
		parameters: {
			...stopRecordQueries[section === 'delay' ? 'punctuality' : section],
			stop,
		},
	};
}

function readStopRecord(
	scope: EnginePeriod,
	stop: StopId,
	only?: ReadonlySet<string>,
	identity?: Promise<EntityIdentity>,
) {
	const { from, to, city } = scope;
	const include = readingFilter(only);
	// The answer at the top of the screen reaches the engine first (`lead`).
	const read = (query: RecordQuery, order?: RecordOrder) =>
		order ? getRecordAnswer(query, scope, order) : getRecordAnswer(query, scope);
	const ask = (query: RecordQuery, order?: RecordOrder) =>
		identity
			? identity.then((state) =>
					state === 'available' ? read(query, order) : ({ kind: 'unreachable' } as const),
				)
			: read(query, order);
	// The engine already computes both delay percentiles alongside the three bands.
	const punctuality =
		include('punctuality') || include('delay')
			? ask(stopRecordQuery('punctuality', stop), { lead: true })
			: null;
	// The network comparison sits beside it at the top of the screen.
	const network = include('network')
		? ask({ path: '/measure', parameters: { measure: 'on_time' } }, { lead: true })
		: undefined;
	const alerts = stopRecordQuery('alerts', stop);
	if (alertDetailsAllowed(scope)) alerts.parameters.alert_details = '1';
	const sections: StopSection[] = [
		'punctuality',
		'byLine',
		'waiting',
		'hourly',
		'daily',
		'delay',
		'accessibility',
		'alerts',
	];
	const measure = (parameters: RecordQuery['parameters']) => ask({ path: '/measure', parameters });
	return {
		period: { from, to },
		city,
		delivery: include('delivery') ? measure({ measure: 'service_delivered', stop }) : undefined,
		sections: sections.filter(include).map((section) => ({
			section,
			answer:
				(section === 'punctuality' || section === 'delay') && punctuality
					? punctuality
					: ask(section === 'alerts' ? alerts : stopRecordQuery(section, stop)),
		})),
		// Keep the existing export queries and stream the display cuts independently.
		grid: include('grid') ? measure({ measure: 'late', group: 'weekday_hour', stop }) : undefined,
		network,
		networkDaily: include('networkDaily')
			? measure({ measure: 'on_time', group: 'day' })
			: undefined,
		// Never with the page: asked only when a visitor opens the threshold explorer.
		...(only?.has('delayDistribution')
			? { delayDistribution: getDelayDistribution(scope, { stop }) }
			: {}),
	};
}

type StopRecord = Complete<Omit<ReturnType<typeof readStopRecord>, 'delayDistribution'>>;

/** The stop's readings; with `only`, just the named readings, asked again. */
export function loadStopRecord(
	scope: EnginePeriod,
	stop: StopId,
	only: ReadonlySet<string>,
): Partial<StopRecord>;
// Last, so `ReturnType` names the whole record.
export function loadStopRecord(
	scope: EnginePeriod,
	stop: StopId,
	only?: undefined,
	identity?: Promise<EntityIdentity>,
): StopRecord;
export function loadStopRecord(
	scope: EnginePeriod,
	stop: StopId,
	only?: ReadonlySet<string>,
	identity?: Promise<EntityIdentity>,
) {
	return readStopRecord(scope, stop, only, identity);
}
