const requestedRecoveryFixtures = new Set();

export function vehicleEngine(url) {
	const get = (key) => url.searchParams.get(key);
	const measure = get('measure');
	const group = get('group');
	const vehicle = get('vehicle');
	const from = get('from');
	const to = get('to');
	if (vehicle === '40066' && group == null && measure === 'vehicles')
		return { status: 503, body: {}, headers: { 'retry-after': '15' } };
	if (
		measure === 'vehicle_reporting_gaps_per_100_hours' &&
		vehicle?.startsWith('recovery-') &&
		!requestedRecoveryFixtures.has(vehicle)
	) {
		requestedRecoveryFixtures.add(vehicle);
		return {
			status: 503,
			body: {},
			headers: { 'retry-after': vehicle.startsWith('recovery-minute-') ? '60' : '1' },
		};
	}
	if (from === '2026-11-21') return { status: 503, body: {} };
	const fr = get('lang') === 'fr';
	if (get('format') === 'csv') {
		if (measure === 'vehicle_unfinished_trips')
			return {
				csv: `${fr ? 'Mesure,État' : 'Measure,State'}\n${measure},${fr ? 'Non suivi' : 'Not tracked'}\n`,
			};
		// The Engine's fleet file: the feed's vehicle ID, then the fleet number where there is one.
		if (group === 'vehicle' && vehicle == null)
			return {
				csv:
					`${fr ? 'Identifiant du véhicule,Numéro de véhicule,Mesure,Valeur' : 'Vehicle ID,Vehicle number,Measure,Value'}\n` +
					`02155a60-ef99-420b-a797-6217f8c979cf,2204,${measure},5\n40062,,${measure},3\n`,
			};
		return { csv: `${fr ? 'Mesure,Valeur' : 'Measure,Value'}\n${measure},12\n` };
	}

	const states = {
		measured: { en: 'Measured', fr: 'Mesuré' },
		not_tracked: { en: 'Not tracked', fr: 'Non suivi' },
		not_measured: { en: 'Not measured', fr: 'Non mesuré' },
		too_few_to_judge: { en: 'Too few to judge', fr: 'Trop peu pour juger' },
		unknown: { en: 'Unknown', fr: 'Inconnu' },
	};
	const days = Array.from(
		{ length: (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1 },
		(_, index) => new Date(Date.parse(from) + index * 86_400_000).toISOString().slice(0, 10),
	);
	const partial = ['40064', '40065', '40067'].includes(vehicle);
	const measuredDays = partial ? days.slice(0, -1) : days;
	const vehicleDays = measure === 'vehicles' && vehicle != null;
	const included = vehicleDays
		? measuredDays
		: group === 'vehicle' && from === '2026-11-04'
			? days
			: [from];
	const evidence = {
		start_date: from,
		end_date: to,
		days_measured: included,
		days_included: included,
		days_not_measured: vehicleDays && partial ? days.slice(-1) : [],
		method_version: 'vehicles-fixture-v1',
		cleaning_versions: [8],
		query_ms: 4,
	};
	const cell = (value, counts = {}, state = 'measured') => ({
		value,
		state,
		state_text: states[state],
		evidence: { counts, days_included: vehicleDays && state !== 'measured' ? [] : included },
	});
	const envelope = { evidence, coverage_note: null, info: [{ id: measure, minimum_sample: 30 }] };
	const noReport = vehicle === '1' || vehicle === '40067';
	const runsManyLines = vehicle === '40061' && from === '2026-11-07';
	const activeDays = noReport ? 0 : Math.min(vehicle === '40064' ? 6 : 5, measuredDays.length);
	const service = cell(
		{
			vehicle_days_in_service: activeDays,
			vehicle_hours_in_service: activeDays * 2.5,
			vehicle_lines_run: noReport ? 0 : runsManyLines ? 5 : 2,
			vehicle_trips_run: noReport ? 0 : 22,
		},
		{},
		from === '2026-11-10' ? 'not_tracked' : 'measured',
	);
	if (group === 'vehicle') {
		if (vehicle !== null)
			return {
				body: {
					...envelope,
					cells: vehicle === 'unknown-entity' ? [] : [{ key: { vehicle }, ...service }],
				},
			};
		const supported = from !== '2026-11-10';
		const state = supported ? 'measured' : 'not_tracked';
		return {
			body: {
				...envelope,
				state,
				state_text: states[state],
				cells: !supported
					? []
					: from === '2026-11-04'
						? Array.from({ length: 47 }, (_, index) => {
								const days = index === 0 ? 0 : (index % 7) + 1;
								return {
									key: { vehicle: `49-${String(300 + index)}` },
									...cell(
										{ vehicle_days_in_service: days },
										{ hours_in_service: days * 3.4, lines_run: days ? 3 : 0, trips_run: days * 4 },
									),
								};
							})
						: [
								{
									key: { vehicle: '40061' },
									...cell(
										{ vehicle_days_in_service: 5 },
										{ hours_in_service: 12.5, lines_run: 2, trips_run: 22 },
									),
								},
								{
									key: { vehicle: '40062' },
									...cell(
										{ vehicle_days_in_service: 3 },
										{ hours_in_service: 7.5, lines_run: 1, trips_run: 6 },
									),
								},
							],
			},
		};
	}
	if (!vehicle) return { status: 400, body: { message: 'Vehicle cut required' } };
	if (group === 'day') {
		const cells = [];
		for (const [index, day] of days.entries()) {
			if (vehicle === '40064' && !measuredDays.includes(day)) continue;
			// Like Ottawa vehicle 2101: two measured days come back with no row at all.
			if (vehicle === '2101' && (index === 3 || index === 4)) continue;
			const measured = measuredDays.includes(day);
			const active = measured && (vehicle === '2101' || index < activeDays);
			cells.push({
				key: { day },
				...cell(
					{
						vehicle_days_in_service: active ? 1 : 0,
						vehicle_hours_in_service: active ? 2.5 : 0,
					},
					{},
					measured ? 'measured' : 'not_measured',
				),
			});
		}
		return { body: { ...envelope, cells } };
	}
	if (group === 'line') {
		const lineTrips = runsManyLines
			? [
					['80', 7],
					['24', 6],
					['51', 4],
					['105', 3],
					['165', 2],
				]
			: [
					['80', 12],
					['24', 10],
				];
		return {
			hold: from === '2026-11-09',
			body: {
				...envelope,
				cells: lineTrips.map(([line, trips]) => ({
					key: { line },
					...cell({ vehicle_trips_run: trips }),
				})),
			},
		};
	}
	const row = {
		vehicles: service,
		vehicle_reporting_gaps_per_100_hours: cell(
			{ vehicle_reporting_gaps_per_100_hours: partial ? 130.76 : 16 },
			partial
				? { reporting_gaps: 16, hours_in_service: 1600 / 130.76 }
				: {
						reporting_gaps: 2,
						hours_in_service: 12.5,
						longest_silent_seconds: 450,
						longest_silent_date: from,
					},
		),
		vehicle_unfinished_trips: {
			...cell({ vehicle_unfinished_trips: null }, { completion_sample: 20 }, 'not_tracked'),
			evidence: {
				counts: { completion_sample: 20, completion_confirmed_upstream_reassignments: 0 },
				days_included: [],
				days_not_tracked_reasons: { [from]: 'trip_end_not_observable' },
			},
		},
		vehicle_on_time: cell(
			{ vehicle_on_time: null },
			{ punctuality_classified: 12 },
			'too_few_to_judge',
		),
	}[measure];
	if (!row) return { status: 400, body: { message: 'Wrong measure' } };
	return { body: { ...envelope, ...row, evidence: { ...evidence, ...row.evidence } } };
}
