import type { CaptureTripReport } from './captureSnapshot.ts';

type Trip = CaptureTripReport['trip_updates'][number];

export function uniqueDirectionHeadsigns(
	directions: readonly { dir: number | null; headsign?: string | null }[] | undefined,
): Record<number, string> {
	const byDirection = new Map<number, Set<string>>();
	for (const { dir, headsign } of directions ?? []) {
		const name = headsign?.trim();
		if (dir === null || !name) continue;
		const names = byDirection.get(dir) ?? new Set<string>();
		names.add(name);
		byDirection.set(dir, names);
	}
	return Object.fromEntries(
		[...byDirection].flatMap(([dir, names]) => {
			const [name] = names;
			return names.size === 1 && name !== undefined ? [[dir, name] as const] : [];
		}),
	);
}

export function stopPrediction(
	trip: Trip,
	stop: Trip['stops'][number],
	now: number,
	headsigns?: Readonly<Record<number, string>>,
) {
	const time = stop.departure ?? stop.arrival;
	if (
		trip.relationship === 3 ||
		trip.relationship === 7 ||
		stop.relationship === 1 ||
		stop.relationship === 2 ||
		time === null ||
		time > 8.64e12 ||
		time * 1000 < now
	)
		return null;
	const predictedAt = time * 1000;
	const departure = stop.departure !== null;
	const delay = departure ? stop.departure_delay : stop.arrival_delay;
	const scheduled = departure ? stop.scheduled_departure : stop.scheduled_arrival;
	const scheduledAt = scheduled == null || scheduled > 8.64e12 ? null : scheduled * 1000;
	const toward =
		trip.trip_headsign?.trim() ||
		(trip.direction_id === null ? null : (headsigns?.[trip.direction_id] ?? null));
	return { predictedAt, delay, scheduledAt, toward };
}

export type StopPrediction = NonNullable<ReturnType<typeof stopPrediction>> & {
	key: string;
	instance: string;
	trip: string;
	line: string | null;
	direction: number | null;
	start: string | null;
};

/** The departures each stop still expects, soonest first: the stop page and the map both list these. */
export function stopPredictions(
	report: CaptureTripReport,
	now: number,
	headsigns?: ReadonlyMap<string, Readonly<Record<number, string>>>,
): Map<string, StopPrediction[]> {
	const stops = new Map<string, Map<string, StopPrediction>>();
	for (const trip of report.trip_updates) {
		const line = trip.route_id || null;
		const instance = JSON.stringify([line, trip.trip_id, trip.start_date, trip.start_time]);
		for (const stop of trip.stops) {
			if (!stop.stop_id) continue;
			const reading = stopPrediction(trip, stop, now, line ? headsigns?.get(line) : undefined);
			if (!reading) continue;
			const readings = stops.get(stop.stop_id) ?? new Map<string, StopPrediction>();
			stops.set(stop.stop_id, readings);
			const key = JSON.stringify([instance, stop.sequence]);
			if ((readings.get(key)?.predictedAt ?? Infinity) <= reading.predictedAt) continue;
			readings.set(key, {
				key,
				instance,
				trip: trip.trip_id,
				line,
				direction: trip.direction_id,
				start: trip.start_time,
				...reading,
			});
		}
	}
	return new Map(
		[...stops].map(([id, readings]) => [
			id,
			[...readings.values()].sort((a, b) => a.predictedAt - b.predictedAt),
		]),
	);
}
