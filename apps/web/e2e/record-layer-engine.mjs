const dates = { days_not_measured: [], source_date: '2026-11-21' };

const coords = {
	stm: {
		'K1-A': [45.512, -73.569],
		'K1-B': [45.522, -73.581],
		'K1-C': [45.533, -73.594],
		'K1-D': [45.544, -73.607],
	},
	octranspo: {
		'K1-A': [45.428, -75.692],
		'K1-B': [45.424, -75.689],
		'K1-C': [45.42, -75.682],
		'K1-D': [45.416, -75.681],
	},
};

export function recordLayerEngine(url) {
	const params = url.searchParams;
	const measure = params.get('measure');
	const stretch =
		(measure === 'stretch_time_lost' || measure === 'stretch_clear_run_speed') &&
		params.get('group') === 'stretch';
	const waits = measure === 'excess_wait_time' && params.get('group') === 'line_stop';
	if (params.get('view') !== 'map' || (!stretch && !waits)) return null;
	const city = params.get('city') || 'stm';
	const byStop = coords[city] ?? coords.stm;
	const lines = params.has('lines') ? JSON.parse(params.get('lines')) : null;
	const dayOk =
		!params.has('day_type') ||
		['weekday', 'weekend', 'saturday', 'sunday'].includes(params.get('day_type'));
	if (stretch) {
		const rows = [
			['24', 0, 'K1-A', 'K1-B', 1, 1, 220, 53, 54, 96, 42, 2226, 22],
			['51', 0, 'K1-B', 'K1-C', 1, 1, 240, 53, 80, 176, 96, 5088, 11],
			['24', 0, 'K1-C', 'K1-D', 1, 1, 190, 4, null, null, null, null, null],
			['24', 1, 'K1-B', 'K1-A', 1, 1, 220, 53, 59, 76, 17, 901, 28],
		];
		const eligible = rows.filter(
			([line, direction]) =>
				dayOk &&
				(!lines || lines.includes(line)) &&
				(!params.has('line') || params.get('line') === line) &&
				(!params.has('direction') || params.get('direction') === String(direction)) &&
				(!params.has('route_type') || params.get('route_type') === '3') &&
				(!params.has('hour_from') ||
					(params.get('hour_from') === '22' && params.get('hour_to') === '6')),
		);
		const isSpeed = measure === 'stretch_clear_run_speed';
		return {
			body: {
				measure,
				minimum_sample: 20,
				from_stop: eligible.map((row) => row[2]),
				to_stop: eligible.map((row) => row[3]),
				pieces: eligible.map((row) => row[4]),
				piece: eligible.map((row) => row[5]),
				length_m: eligible.map((row) => row[6]),
				from_lat: eligible.map((row) => (byStop[row[2]] ?? [45.5, -73.6])[0]),
				from_lon: eligible.map((row) => (byStop[row[2]] ?? [45.5, -73.6])[1]),
				to_lat: eligible.map((row) => (byStop[row[3]] ?? [45.5, -73.6])[0]),
				to_lon: eligible.map((row) => (byStop[row[3]] ?? [45.5, -73.6])[1]),
				passes: eligible.map((row) => row[7]),
				clear_run_seconds: eligible.map((row) => row[8]),
				median_seconds: eligible.map((row) => row[9]),
				time_lost_seconds: eligible.map((row) => row[10]),
				total_time_lost_seconds: eligible.map((row) => row[11]),
				clear_run_speed_kmh: eligible.map((row) => row[12]),
				value: eligible.map((row) => (isSpeed ? row[12] : row[10])),
				state: eligible.map((row) => (row[8] !== null ? 'measured' : 'too_few_to_judge')),
				evidence: dates,
			},
		};
	}
	const rows = [
		['24', 0, 'K1-A', null, -8],
		['51', 0, 'K1-A', null, 42],
		['24', 0, 'K1-B', null, 89],
		['51', 0, 'K1-C', null, null],
		['24', 1, 'K1-D', null, 16],
	];
	const eligible = rows.filter(
		([line, direction]) =>
			dayOk &&
			(!lines || lines.includes(line)) &&
			(!params.has('line') || params.get('line') === line) &&
			(!params.has('direction') || params.get('direction') === String(direction)) &&
			(!params.has('route_type') || params.get('route_type') === '3') &&
			(!params.has('hour_from') ||
				(params.get('hour_from') === '22' && params.get('hour_to') === '6')),
	);
	return {
		body: {
			measure,
			minimum_sample: 20,
			line: eligible.map(([line]) => line),
			direction: eligible.map(([, direction]) => direction),
			value: eligible.map((row) => row[4]),
			state: eligible.map((row) => (row[4] !== null ? 'measured' : 'no_frequent_periods')),
			sample: eligible.map((row) => (row[4] === null ? 4 : 53)),
			low_coverage: eligible.map(() => false),
			stop: eligible.map((row) => row[2]),
			evidence: dates,
		},
	};
}
