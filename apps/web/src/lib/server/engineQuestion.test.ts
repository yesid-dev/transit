import { describe, expect, it } from 'vitest';
import {
	blocksQuestion,
	dataHealthQuestion,
	fleetSupplyQuestion,
	isHeavyQuestion,
	mapRecordQuestion,
	measureQuestion,
	overviewRankingQuestion,
	periodQuestion,
	questionUrl,
	type EnginePeriod,
} from './engineQuestion.ts';

const cutPeriod: EnginePeriod = {
	city: 'stm',
	from: '2026-11-08',
	to: '2026-11-14',
	day_type: 'weekday',
	time_band: 'morning',
};

describe('periodQuestion day_type and time_band cuts', () => {
	it('forwards day_type and time_band to standard /measure and /ranking queries', () => {
		expect(measureQuestion('punctuality', cutPeriod).parameters).toEqual({
			from: '2026-11-08',
			to: '2026-11-14',
			day_type: 'weekday',
			time_band: 'morning',
			measure: 'punctuality',
		});
		expect(overviewRankingQuestion('line', cutPeriod).parameters).toEqual({
			from: '2026-11-08',
			to: '2026-11-14',
			day_type: 'weekday',
			time_band: 'morning',
			kind: 'line',
			measure: 'on_time',
			class: 'all',
			limit: '3',
		});
	});

	it('omits both day_type and time_band on alert measures, data-health, and map readings', () => {
		for (const measure of ['alert_counts', 'alerts', 'notices', 'alert_hours', 'alert_versions']) {
			expect(periodQuestion(cutPeriod, '/measure', { measure }).parameters).toEqual({
				from: '2026-11-08',
				to: '2026-11-14',
				measure,
			});
		}
		expect(dataHealthQuestion(cutPeriod).parameters).toEqual({
			from: '2026-11-08',
			to: '2026-11-14',
		});
		expect(mapRecordQuestion(cutPeriod).parameters).not.toHaveProperty('day_type');
		expect(mapRecordQuestion(cutPeriod).parameters).not.toHaveProperty('time_band');
	});

	it('builds city-scoped /v2/{city}/blocks URLs', () => {
		expect(
			questionUrl(
				blocksQuestion('octranspo', '2026-11-26', { block: 'BLK-1' }),
				'https://data.yesid.dev',
			).href,
		).toBe('https://data.yesid.dev/v2/octranspo/blocks?date=2026-11-26&block=BLK-1');
		expect(
			questionUrl(
				blocksQuestion('stm', '2026-11-26', { vehicle: '4401' }),
				'https://data.yesid.dev',
			).href,
		).toBe('https://data.yesid.dev/v2/stm/blocks?date=2026-11-26&vehicle=4401');
	});

	it('builds city-scoped /v2/{city}/fleet-supply URLs', () => {
		expect(
			questionUrl(fleetSupplyQuestion('stm', '2026-11-26'), 'https://data.yesid.dev').href,
		).toBe('https://data.yesid.dev/v2/stm/fleet-supply?date=2026-11-26');
		expect(
			questionUrl(fleetSupplyQuestion('octranspo', '2026-11-26', 15), 'https://data.yesid.dev')
				.href,
		).toBe('https://data.yesid.dev/v2/octranspo/fleet-supply?date=2026-11-26&step=15');
	});

	it('omits time_band while keeping day_type on boundaries, feed scorecard measures, and vehicle measures', () => {
		for (const measure of [
			'first_trip',
			'last_trip',
			'poll_success',
			'feed_update_interval',
			'feed_age_at_capture',
			'open_data_scorecard',
			'vehicles',
			'vehicle_days_in_service',
			'vehicle_trips_run',
			'vehicle_on_time',
		]) {
			const params = periodQuestion(cutPeriod, '/measure', { measure }).parameters;
			expect(params.day_type).toBe('weekday');
			expect(params).not.toHaveProperty('time_band');
		}
		const vehicleRanking = periodQuestion(cutPeriod, '/ranking', {
			kind: 'vehicle',
			measure: 'vehicle_on_time',
		}).parameters;
		expect(vehicleRanking.day_type).toBe('weekday');
		expect(vehicleRanking).not.toHaveProperty('time_band');
	});

	it('keeps time_band on open_data_scorecard vehicle-field measures that support hourly cuts', () => {
		for (const measure of ['vehicle_field_completeness', 'vehicles_without_trip']) {
			const params = periodQuestion(cutPeriod, '/measure', { measure }).parameters;
			expect(params.day_type).toBe('weekday');
			expect(params.time_band).toBe('morning');
		}
	});

	it('omits time_band when an explicit single hour parameter is already present', () => {
		const params = periodQuestion(cutPeriod, '/measure', {
			measure: 'on_time',
			hour: '8',
		}).parameters;
		expect(params.day_type).toBe('weekday');
		expect(params.hour).toBe('8');
		expect(params).not.toHaveProperty('time_band');
	});
});

describe('isHeavyQuestion', () => {
	it.each([
		[{ measure: 'crowding' }],
		[{ measure: 'waiting_and_gaps' }],
		[{ measure: 'stretch_timing' }],
		[{ measure: 'stretch_time_lost' }],
		[{ measure: 'stretch_clear_run_speed' }],
		[{ measure: 'vehicle_days_in_service' }],
		[{ measure: 'vehicle_field_completeness' }],
		[{ measure: 'vehicle_reporting_gaps_per_100_hours' }],
		[{ measure: 'vehicle_unfinished_trips' }],
		[{ measure: 'vehicles', vehicle: '40061' }],
		[{ kind: 'vehicle', measure: 'vehicle_on_time' }],
	])('classifies heavy engine period scans as heavy: %j', (parameters) => {
		expect(isHeavyQuestion(parameters)).toBe(true);
	});

	it.each([
		[{ measure: 'on_time' }],
		[{ measure: 'punctuality' }],
		[{ measure: 'late' }],
		[{ measure: 'alert_counts' }],
		[{ measure: 'vehicles' }],
		[{ kind: 'line', measure: 'on_time' }],
	])('keeps quick measures out of the heavy bucket: %j', (parameters) => {
		expect(isHeavyQuestion(parameters)).toBe(false);
	});
});
