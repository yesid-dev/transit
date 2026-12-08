import { describe, expect, it } from 'vitest';
import type { DelayDistribution, RecordCell, RecordSeries } from '#lib/server/engine.ts';
import {
	aggregateTrend,
	bandChart,
	histogramChart,
	hourChart,
	hourGridNote,
	hourGridEmpty,
	rangeChart,
	stopLadderChart,
	trendBuckets,
	trendChart,
} from './recordCharts.ts';

const cell = (key: Record<string, string | number>, patch: Partial<RecordCell> = {}) =>
	({
		key,
		state: 'measured',
		state_text: { en: 'Measured', fr: 'Mesuré' },
		value: { on_time: 0.751, early: 0.083, late: 0.166 },
		evidence: { counts: { classified: 58, on_time: 44, early: 4, late: 10 } },
		...patch,
	}) as RecordSeries['cells'][number];

const series = (...cells: RecordSeries['cells']) =>
	({ cells, evidence: { days_not_measured: [] } }) as unknown as RecordSeries;

describe('trend grouping', () => {
	it.each([
		['2026-03-20', ['day']],
		['2026-03-21', ['day', 'week']],
		['2026-04-28', ['day', 'week']],
		['2026-04-29', ['day', 'week', 'month']],
	] as const)('uses the inclusive calendar span through %s', (end_date, expected) => {
		expect(trendBuckets({ ...series().evidence, start_date: '2026-03-01', end_date })).toEqual(
			expected,
		);
	});

	it('pools unequal samples in Monday weeks across month and year boundaries', () => {
		const day = (date: string, onTime: number, classified: number) =>
			cell(
				{ day: date },
				{
					value: { on_time: onTime / classified },
					evidence: { counts: { on_time: onTime, classified }, days_included: [date] },
				},
			);
		const data = series(
			day('2027-01-01', 6, 10),
			day('2026-12-31', 90, 100),
			day('2027-01-04', 0, 20),
		);
		data.evidence.days_not_measured = ['2027-01-12'];
		const network = series(day('2027-01-01', 1, 10), day('2026-12-31', 54, 60));
		const week = trendChart(data, 'Trend', 'en', network, false, 'week');
		expect(week.props.points.map(({ y }) => y)).toEqual([96 / 110, 0, null]);
		expect(week.props.reference.map(({ y }) => y)).toEqual([55 / 70, null, null]);
		expect(week.props.samples[0]?.map(({ value }) => value)).toEqual([
			'110 stop arrivals',
			'70 stop arrivals',
		]);
		expect(week.table.rows[0]).toMatchObject({
			id: '2026-12-28',
			label: 'Week of 28 Dec 2026',
			value: '87.3%',
		});

		const month = trendChart(data, 'Tendance', 'fr', undefined, false, 'month');
		expect(month.props.points.map(({ y }) => y)).toEqual([0.9, 0.2]);
		expect(month.table.columns.label).toBe('Mois de service');
		expect(month.table.rows.map(({ label }) => label)).toEqual(['décembre 2026', 'janvier 2027']);
	});

	it('sums counts and uses each ratio’s denominator and unit scale', () => {
		const gap = (day: string, reporting_gaps: number, hours_in_service: number) =>
			cell(
				{ day },
				{
					value: {
						vehicle_reporting_gaps: reporting_gaps,
						rate: (100 * reporting_gaps) / hours_in_service,
					},
					evidence: { counts: { reporting_gaps, hours_in_service }, days_included: [day] },
				},
			);
		const data = series(gap('2026-11-02', 1, 2), gap('2026-11-03', 9, 30));
		expect(
			aggregateTrend(data, 'vehicle_reporting_gaps', 'week', { count: 'reporting_gaps' }).get(
				'2026-11-02',
			)?.value,
		).toBe(10);
		expect(
			aggregateTrend(data, 'rate', 'week', {
				numerator: 'reporting_gaps',
				denominator: 'hours_in_service',
				scale: 100,
			}).get('2026-11-02'),
		).toMatchObject({ value: 31.25, sample: 32 });
	});

	it('keeps a bucket with only thin or missing days unmeasured', () => {
		const data = series(
			cell({ day: '2026-11-02' }, { state: 'too_few_to_judge' }),
			cell({ day: '2026-11-03' }, { state: 'not_measured' }),
		);
		expect(trendChart(data, 'Trend', 'en', undefined, false, 'week').table.rows).toEqual([
			expect.objectContaining({ value: 'Too few to judge' }),
		]);
	});
});

it('carries timing points from evidence.timepoint and schedule metadata with an explicit false override', () => {
	const data = series(
		cell({ stop: '1' }, { evidence: { counts: {}, days_included: [], timepoint: true } }),
		cell({ stop: '2' }, { evidence: { counts: {}, days_included: [], timepoint: false } }),
		cell({ stop: '3' }, { evidence: { counts: {}, days_included: [], timepoint: null } }),
		cell({ stop: '4' }, { evidence: { counts: {}, days_included: [] } }),
		cell({ stop: '5' }, { evidence: { counts: {}, days_included: [], timepoint: null } }),
	);
	const ladder = stopLadderChart(data, 'Stops', 'en', (name) => ({
		name,
		timingPoint: name === '2' || name === '3' || name === '4',
	}));
	expect(ladder.props.stops.map(({ timingPoint }) => timingPoint)).toEqual([
		true,
		false,
		true,
		true,
		false,
	]);
	expect(ladder.table.columns.detail).toBeUndefined();
	expect(ladder.table.rows.map(({ detail }) => detail)).toEqual([
		'Scheduled timing point',
		undefined,
		'Scheduled timing point',
		'Scheduled timing point',
		undefined,
	]);

	const frLadder = stopLadderChart(data, 'Arrêts', 'fr', (name) => ({
		name,
		timingPoint: name === '2' || name === '3' || name === '4',
	}));
	expect(frLadder.table.columns.detail).toBeUndefined();
	expect(frLadder.table.rows[0]?.detail).toBe('Point de régulation prévu à l’horaire');
	expect(frLadder.table.rows[1]?.detail).toBeUndefined();
});

describe('record charts', () => {
	it.each([
		[
			'en',
			'More than 5 min early',
			'+5:01 to +5:59',
			'15 min late or more',
			'24.0%',
			'Stop arrivals',
		],
		[
			'fr',
			'Plus de 5 min d’avance',
			'+5:01 à +5:59',
			'15 min de retard ou plus',
			'24,0\u00a0%',
			'Passages aux arrêts',
		],
	] as const)(
		'presents exact delay ranges and counts in %s',
		(locale, early, late, end, share, events) => {
			const cells = [
				{
					key: { min_seconds: null, max_seconds: -301, band: 'early' },
					value: { delay_distribution: 0, stop_events: 0 },
				},
				{
					key: { min_seconds: 301, max_seconds: 359, band: 'late' },
					value: { delay_distribution: 0.24, stop_events: 24 },
				},
				{
					key: { min_seconds: 900, max_seconds: null, band: 'late' },
					value: { delay_distribution: 0, stop_events: 0 },
				},
			] satisfies Pick<DelayDistribution['cells'][number], 'key' | 'value'>[];
			const chart = histogramChart({ cells, state: 'measured' }, 'Distribution', locale);
			expect(chart.props.points).toEqual([
				{ x: -5.5, y: 0 },
				{ x: 5.5, y: 0.24 },
				{ x: 15.5, y: 0 },
			]);
			expect(chart.props.ticks.map(({ label }) => label)).toEqual(['-1', '0', '+5', '+10']);
			expect(chart.props.yDomain).toEqual([0, 0.25]);
			expect(chart.table.columns.value).toBe(events);
			expect(chart.table.rows.map(({ label }) => label)).toEqual([early, late, end]);
			expect(chart.table.rows[1]).toMatchObject({ value: '24', detail: share });
			expect(
				histogramChart({ cells: [], state: 'not_measured' }, 'Distribution', locale).table.rows,
			).toEqual([]);
		},
	);

	it('updates histogram boundaries and ticks for custom thresholds', () => {
		const cells = [
			{
				key: { min_seconds: -180, max_seconds: -121, band: 'early' },
				value: { delay_distribution: 0.2, stop_events: 20 },
			},
			{
				key: { min_seconds: 180, max_seconds: 239, band: 'on_time' },
				value: { delay_distribution: 0.8, stop_events: 80 },
			},
		] satisfies Pick<DelayDistribution['cells'][number], 'key' | 'value'>[];
		const chart = histogramChart({ cells, state: 'measured' }, 'Distribution', 'en', [-2, 3]);
		expect(chart.props.boundaries).toEqual([-2, 3]);
		expect(chart.props.ticks.map(({ value }) => value)).toContain(-2);
		expect(chart.props.ticks.map(({ value }) => value)).toContain(3);
	});

	it('keeps the three engine shares and counts with localized readings', () => {
		expect(bandChart(cell({}), 'Bands', 'en').props.bands[2]).toMatchObject({
			share: 0.166,
			valueLabel: '16.6%',
			detail: '10 stop arrivals',
		});
		expect(bandChart(cell({}), 'Bands', 'fr').props.bands[2]?.detail).toBe(
			'10 passages aux arrêts',
		);
		// The table's column names the unit, so its cells do not repeat it.
		const table = bandChart(cell({}), 'Bands', 'en').table;
		expect(table.columns.detail).toBe('Stop arrivals');
		expect(table.rows[2]?.detail).toBe('10');
	});

	it('names measured, few and no-service cells and withholds numeric levels for states', () => {
		const data = series(
			cell({ weekday: 1, hour: 6 }),
			cell({ weekday: 2, hour: 5 }),
			cell({ weekday: 2, hour: 0 }),
			...Array.from({ length: 15 }, (_, index) => cell({ weekday: 2, hour: index + 9 })),
			cell({ weekday: 1, hour: 7 }, { state: 'too_few_to_judge' }),
			cell(
				{ weekday: 1, hour: 8 },
				{
					state: 'unknown',
					evidence: { counts: { scheduled: 0 }, days_included: [] },
				},
			),
		);
		const grid = hourChart(
			{ ...data, info: [{ id: 'late', minimum_sample: 30 }] },
			'Hours',
			'en',
		).props;
		expect(grid.columns.map(({ label }) => label)).toEqual([
			'05',
			'06',
			'07',
			'08',
			'09',
			'10',
			'11',
			'12',
			'13',
			'14',
			'15',
			'16',
			'17',
			'18',
			'19',
			'20',
			'21',
			'22',
			'23',
			'00',
		]);
		expect(grid.stateLabels.few).toBe('few: too few to judge, under 30 stop arrivals');
		expect(grid.rows[0]?.cells[1]).toMatchObject({
			text: '17',
			name: 'Monday, 06:00: 16.6% late, 58 stop arrivals',
		});
		expect(
			hourChart(data, 'Hours', 'en').table.rows.find(({ id }) => id === 'Monday, 06:00'),
		).toMatchObject({ value: '16.6%', detail: '58' });
		expect(grid.rows[0]?.cells[2]).toMatchObject({ text: 'few', level: null, state: 'few' });
		expect(grid.rows[0]?.cells[3]).toMatchObject({
			text: 'none',
			level: null,
			state: 'none',
			name: 'Monday, 08:00: no service at that hour',
		});
		expect(grid.rows[1]?.cells[3]?.state).toBe('unmeasured');
		expect(hourChart(data, 'Heures', 'fr').props.rows[0]?.cells[1]?.name).toMatch(
			/lundi, 6\u00a0h\u00a0: 16,6\s% en retard, 58 passages aux arrêts/u,
		);
	});

	it.each([
		['en', '04', '03', 'few', 'none'],
		['fr', '4 h', '3 h', 'peu', 'aucun'],
	] as const)(
		'keeps all 24 active hours and every named state in %s',
		(locale, firstHour, lastHour, fewWord, noneWord) => {
			const data = series(
				...Array.from({ length: 24 }, (_, hour) => {
					if (hour === 0) return cell({ weekday: 1, hour }, { state: 'not_measured' });
					if (hour === 1) return cell({ weekday: 1, hour }, { state: 'too_few_to_judge' });
					if (hour === 2)
						return cell(
							{ weekday: 1, hour },
							{
								state: 'unknown',
								evidence: { counts: { scheduled: 0 }, days_included: [] },
							},
						);
					return cell({ weekday: 1, hour });
				}),
				...Array.from({ length: 24 }, (_, hour) => cell({ weekday: 2, hour })),
			);
			const grid = hourChart(
				{ ...data, info: [{ id: 'late', minimum_sample: 60 }] },
				'Hours',
				locale,
			).props;
			expect(grid.columns).toHaveLength(24);
			expect(grid.columns[0]?.label).toBe(firstHour);
			expect(grid.columns[23]?.label).toBe(lastHour);
			expect(grid.rows[0]?.cells[20]).toMatchObject({ state: 'unmeasured', level: null });
			expect(grid.rows[0]?.cells[21]).toMatchObject({ state: 'few', text: fewWord, level: null });
			expect(grid.rows[0]?.cells[22]).toMatchObject({ state: 'none', text: noneWord, level: null });
			expect(grid.rows[0]?.cells[23]).toMatchObject({ text: '17' });
		},
	);

	it.each([
		[
			'en',
			'Hours after midnight belong to the service day that began the evening before.',
			'One day per cell. Choose 28 days for a steadier picture.',
		],
		[
			'fr',
			'Les heures après minuit appartiennent à la journée de service commencée la veille au soir.',
			'Un jour par case. Choisissez 28 jours pour un portrait plus stable.',
		],
	] as const)(
		'explains the service day and the seven-day sample in %s',
		(locale, afterMidnight, oneDay) => {
			const data = series(cell({ weekday: 5, hour: 2 }));
			data.evidence.start_date = '2026-11-19';
			data.evidence.end_date = '2026-11-25';
			expect(hourGridNote(data, locale)).toBe(`${afterMidnight} ${oneDay}`);
			data.evidence.start_date = '2026-10-29';
			expect(hourGridNote(data, locale)).toBe(afterMidnight);
		},
	);

	it('keeps gaps in daily readings and aligns the reference to the same dates', () => {
		const data = series(
			cell({ day: '2026-11-08' }),
			cell({ day: '2026-11-09' }, { state: 'not_measured' }),
			cell({ day: '2026-11-10' }),
		);
		const reference = series(cell({ day: '2026-11-10' }, { value: { on_time: 0.807 } }));
		const chart = trendChart(data, 'Daily', 'en', reference);
		expect(chart.props.points.map(({ y }) => y)).toEqual([0.751, null, 0.751]);
		expect(chart.props.reference.map(({ y }) => y)).toEqual([null, null, 0.807]);
		expect(chart.table.rows[0]).toMatchObject({ label: '8 Nov 2026', value: '75.1%' });
		expect(chart.props.yDomain).toEqual([0.75, 0.85]);
		expect(chart.props.ticks.map(({ label }) => label)).toEqual(['8 Nov', '10 Nov']);
		expect(chart.props.last?.label).toBe('75.1%');
	});

	it.each([
		[
			'en',
			'Too few stop arrivals per day to draw this stop’s line on some days (minimum 30 per day).',
		],
		[
			'fr',
			'Trop peu de passages aux arrêts certains jours pour tracer la courbe de cet arrêt (minimum de 30 par jour).',
		],
	] as const)(
		'draws low stop values on the network axis and explains a sparse day in %s',
		(locale, notice) => {
			const dates = ['2026-11-08', '2026-11-09', '2026-11-10'] as const;
			const stop = series(
				cell({ day: dates[0] }, { value: { on_time: 0.204 } }),
				cell({ day: dates[1] }, { state: 'too_few_to_judge', value: { on_time: 0.26 } }),
				cell({ day: dates[2] }, { value: { on_time: 0.25 } }),
			);
			const network = series(...dates.map((day) => cell({ day }, { value: { on_time: 0.807 } })));
			const { props } = trendChart(
				{ ...stop, info: [{ id: 'on_time', minimum_sample: 30 }] },
				'Daily',
				locale,
				network,
				true,
			);
			expect(props.points.map(({ y }) => y)).toEqual([0.204, null, 0.25]);
			expect(props.yDomain).toEqual([0, 1]);
			expect(props.yTicks.map(({ value }) => value)).toEqual([0, 0.25, 0.5, 0.75, 1]);
			expect(props.gapNote).toBe(notice);
		},
	);

	it.each([
		['en', ['75%', '80%', '85%'], '85.0%'],
		['fr', ['75 %', '80 %', '85 %'], '85,0 %'],
	] as const)(
		'keeps whole trend ticks and a one-decimal end label in %s',
		(locale, ticks, last) => {
			const chart = trendChart(
				series(
					cell({ day: '2026-11-08' }),
					cell({ day: '2026-11-09' }, { value: { on_time: 0.85 } }),
				),
				'Daily',
				locale,
			);
			expect(chart.props.yTicks.map(({ label }) => label.replace(/\s/gu, ' '))).toEqual(ticks);
			expect(chart.props.last?.label.replace(/\s/gu, ' ')).toBe(last);
		},
	);

	it('uses the engine interval without recalculating its endpoints', () => {
		const chart = rangeChart(
			{ value: 0.751, range: { lower: 0.706, upper: 0.758 } },
			'On-time share',
			'en',
			0.807,
		);
		expect(chart.props).toMatchObject({
			low: 0.706,
			high: 0.758,
			value: 0.751,
			reference: { value: 0.807 },
		});
		expect(chart.props.label).toBe('On-time share: 75.1%, 70.6% to 75.8%; network at 80.7%.');
	});

	it('keeps the engine stop order and separates a real zero from a state', () => {
		const chart = stopLadderChart(
			series(
				cell({ stop: 'B' }, { value: { median_delay: 0 } }),
				cell({ stop: 'A' }, { state: 'no_live_data' }),
			),
			'Delay',
			'fr',
			(id) => ({ name: id }),
		);
		expect(chart.props.stops).toMatchObject([
			{ id: 'B/0', value: 0 },
			{ id: 'A/1', value: null, state: 'Aucune donnée en direct' },
		]);
	});
	it.each([
		['en', '1 min early', 'Not measured'],
		['fr', '1 min d’avance', 'Non mesuré'],
	] as const)(
		'uses the chosen day’s reported delay and labels missing stops in %s',
		(locale, delay, missing) => {
			const chart = stopLadderChart(
				series(
					cell(
						{ stop: 'B' },
						{
							state: 'too_few_to_judge',
							evidence: {
								counts: { classified: 1 },
								days_included: [],
								observed_delay_seconds: -61,
							},
						},
					),
					cell({ stop: 'A' }, { state: 'not_measured' }),
				),
				'Delay',
				locale,
				(id) => ({ name: id }),
				true,
			);
			expect(chart.table.columns.label).toBe(locale === 'fr' ? 'Arrêt' : 'Stop');
			expect(chart.props.stops[0]).toMatchObject({ value: -61, valueLabel: delay });
			expect(chart.props.stops[1]).toMatchObject({ value: null, state: '□ ' + missing });
		},
	);
});

describe('departure stop ladder', () => {
	it.each([
		['en', '5 min late'],
		['fr', '5 min de retard'],
	] as const)('names the 5-minute rule and draws no bar on schedule in %s', (locale, rule) => {
		const chart = stopLadderChart(
			series(
				cell(
					{ stop: 'A' },
					{
						evidence: { counts: { classified: 30 }, days_included: [], observed_delay_seconds: 10 },
					},
				),
				cell(
					{ stop: 'B' },
					{
						evidence: {
							counts: { classified: 30 },
							days_included: [],
							observed_delay_seconds: 400,
						},
					},
				),
			),
			'Delay',
			locale,
			(id) => ({ name: id }),
			true,
		);
		expect(chart.props.threshold).toEqual({ value: 300, label: rule });
		expect(chart.props.stops[0]?.value).toBe(0);
		expect(chart.props.stops[1]?.value).toBe(400);
	});
});

describe('hour grid with no hour to judge', () => {
	const few = (hour: number) =>
		cell(
			{ weekday: 1, hour },
			{
				state: 'too_few_to_judge',
				value: { late: null },
				evidence: { counts: { classified: 12 }, days_included: [] },
			},
		);
	const unmeasured = cell(
		{ weekday: 2, hour: 9 },
		{ state: 'not_measured', value: { late: null } },
	);

	it('collapses when some hours are too few and none has a reading', () => {
		const series = { cells: [few(8), few(9), unmeasured] } as unknown as RecordSeries;
		expect(hourGridEmpty(series)).toBe('too_few_to_judge');
	});

	it('collapses to not measured when no hour was observed at all', () => {
		// A stop with 0 observed of 1 scheduled arrival: one unmeasured hour, never a 1-column grid.
		expect(hourGridEmpty({ cells: [unmeasured] } as unknown as RecordSeries)).toBe('not_measured');
	});

	it('keeps the grid when one hour has a reading', () => {
		const measured = cell({ weekday: 1, hour: 10 });
		expect(hourGridEmpty({ cells: [few(8), measured] } as unknown as RecordSeries)).toBeNull();
		expect(hourGridEmpty({ cells: [unmeasured, measured] } as unknown as RecordSeries)).toBeNull();
		expect(hourGridEmpty({ cells: [] } as unknown as RecordSeries)).toBeNull();
	});
});

describe('record grid and trend for a thin period', () => {
	it('draws only the weekdays a period shorter than a week covers', () => {
		const yesterday = {
			cells: [cell({ weekday: 4, hour: 8 })],
			evidence: { start_date: '2026-11-26', end_date: '2026-11-26', days_not_measured: [] },
		} as unknown as RecordSeries;
		// 26 November 2026 is a Thursday: one row, never six empty ones.
		expect(hourChart(yesterday, 'By hour', 'en').props.rows.map(({ id }) => id)).toEqual(['4']);
		const week = {
			...yesterday,
			evidence: { start_date: '2026-11-20', end_date: '2026-11-26', days_not_measured: [] },
		} as unknown as RecordSeries;
		expect(hourChart(week, 'By hour', 'en').props.rows).toHaveLength(7);
	});

	it('keeps every weekday that holds a reading, inside the period or not', () => {
		// A short period whose answer still carries readings on other weekdays keeps their rows,
		// and their states, legend included.
		const weekend = {
			cells: [
				cell({ weekday: 1, hour: 5 }, { state: 'not_measured', value: { late: null } }),
				cell({ weekday: 1, hour: 6 }),
				cell({ weekday: 5, hour: 6 }),
			],
			evidence: { start_date: '2026-11-20', end_date: '2026-11-22', days_not_measured: [] },
		} as unknown as RecordSeries;
		const { props } = hourChart(weekend, 'By hour', 'en');
		expect(props.rows.map(({ id }) => id)).toEqual(['1', '5', '6', '7']);
		expect(props.stateLabels.unmeasured).toBe('Not measured');
	});

	it.each([
		['en', 'No stop arrival was observed here on these dates, so only the network line is shown.'],
		[
			'fr',
			'Aucun passage n’a été observé ici à ces dates\u00a0; seule la courbe du réseau est affichée.',
		],
	] as const)(
		'says why a stop with no reading shows only the network line in %s',
		(locale, note) => {
			const dates = ['2026-11-20', '2026-11-21'];
			const stop = series(
				...dates.map((day) =>
					cell(
						{ day },
						{
							state: 'not_measured',
							value: { on_time: null },
							evidence: { counts: {}, days_included: [] },
						},
					),
				),
			);
			const network = series(...dates.map((day) => cell({ day }, { value: { on_time: 0.8 } })));
			expect(trendChart(stop, 'Daily', locale, network, true).props.gapNote).toBe(note);
		},
	);
});
