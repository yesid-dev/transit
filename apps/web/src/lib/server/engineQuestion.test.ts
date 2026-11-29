import { describe, expect, it } from 'vitest';
import {
	dataHealthQuestion,
	mapRecordQuestion,
	measureQuestion,
	overviewRankingQuestion,
	periodQuestion,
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

	it('omits both day_type and time_band on alert_counts, data-health, and map readings', () => {
		expect(periodQuestion(cutPeriod, '/measure', { measure: 'alert_counts' }).parameters).toEqual({
			from: '2026-11-08',
			to: '2026-11-14',
			measure: 'alert_counts',
		});
		expect(dataHealthQuestion(cutPeriod).parameters).toEqual({
			from: '2026-11-08',
			to: '2026-11-14',
		});
		expect(mapRecordQuestion(cutPeriod).parameters).not.toHaveProperty('day_type');
		expect(mapRecordQuestion(cutPeriod).parameters).not.toHaveProperty('time_band');
	});

	it('omits time_band while keeping day_type on first_trip, last_trip, and vehicle measures', () => {
		for (const measure of [
			'first_trip',
			'last_trip',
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
