import { describe, it, expect } from 'vitest';
import {
	isIsoDate,
	normalizeWindow,
	normalizeEntities,
	cloneFilterState,
	isEmptyFilterState,
	emptyFilterState,
	isSeverityCode,
	normalizeSeverity,
} from './state';

describe('isIsoDate: the YYYY-MM-DD shape gate', () => {
	it('accepts a well-formed YYYY-MM-DD string only', () => {
		expect(isIsoDate('2026-06-18')).toBe(true);
		expect(isIsoDate('2026-6-1')).toBe(false);
		expect(isIsoDate('2026/06/18')).toBe(false);
		expect(isIsoDate('not-a-date')).toBe(false);
		expect(isIsoDate('')).toBe(false);
		expect(isIsoDate(null)).toBe(false);
		expect(isIsoDate(undefined)).toBe(false);
	});
});

describe('normalizeWindow: a complete, valid, from<=to span or nothing', () => {
	it('builds a window from two valid, ordered bounds', () => {
		expect(normalizeWindow('2026-06-01', '2026-06-14')).toEqual({
			from: '2026-06-01',
			to: '2026-06-14',
		});
	});

	it('treats a single day (from==to) as a valid one-day window', () => {
		expect(normalizeWindow('2026-06-14', '2026-06-14')).toEqual({
			from: '2026-06-14',
			to: '2026-06-14',
		});
	});

	it('swaps an inverted from>to so the stored window reads from<=to', () => {
		expect(normalizeWindow('2026-06-14', '2026-06-01')).toEqual({
			from: '2026-06-01',
			to: '2026-06-14',
		});
	});

	it('drops a half window when either bound is missing', () => {
		expect(normalizeWindow('2026-06-01', undefined)).toBeUndefined();
		expect(normalizeWindow(null, '2026-06-14')).toBeUndefined();
		expect(normalizeWindow('2026-06-01', '')).toBeUndefined();
	});

	it('drops a malformed bound without fabricating a span', () => {
		expect(normalizeWindow('yesterday', '2026-06-14')).toBeUndefined();
		expect(normalizeWindow('2026-6-1', '2026-06-14')).toBeUndefined();
	});
});

describe('normalizeEntities', () => {
	it('maps legacy bus alias to vehicle and deduplicates valid kinds', () => {
		expect(normalizeEntities(['bus', 'bogus', 'stop', 'vehicle'])).toEqual(['vehicle', 'stop']);
		expect(normalizeEntities(['bogus'])).toBeUndefined();
	});
});

describe('FilterState.date', () => {
	it('clone copies date', () => {
		const st = emptyFilterState();
		st.date = '2026-07-01';
		const copy = cloneFilterState(st);
		expect(copy.date).toBe('2026-07-01');
	});

	it('isEmpty is false when only date is set', () => {
		const st = emptyFilterState();
		st.date = '2026-07-01';
		expect(isEmptyFilterState(st)).toBe(false);
	});
});

describe('alert severity scalar', () => {
	it('isSeverityCode accepts the closed enum and rejects junk', () => {
		expect(isSeverityCode('critical')).toBe(true);
		expect(isSeverityCode('high')).toBe(true);
		expect(isSeverityCode('watch')).toBe(true);
		expect(isSeverityCode('apocalyptic')).toBe(false);
	});

	it('normalizeSeverity trims a valid value and drops junk to undefined', () => {
		expect(normalizeSeverity(' watch ')).toBe('watch');
		expect(normalizeSeverity('kinda')).toBeUndefined();
		expect(normalizeSeverity(undefined)).toBeUndefined();
	});

	it('clone copies alertSeverity and marks state non-empty', () => {
		const st = emptyFilterState();
		st.alertSeverity = 'high';
		const copy = cloneFilterState(st);
		expect(copy.alertSeverity).toBe('high');
		expect(isEmptyFilterState(st)).toBe(false);
	});
});
