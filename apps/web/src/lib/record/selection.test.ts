import { describe, expect, it } from 'vitest';
import { addIsoDays, strictIsoDate } from './selection';

describe('strictIsoDate', () => {
	it('accepts real ISO calendar dates and rejects invalid or rolled-over dates', () => {
		expect(strictIsoDate('2026-02-28')).toBe(true);
		expect(strictIsoDate('2024-02-29')).toBe(true);
		expect(strictIsoDate('2026-02-29')).toBe(false);
		expect(strictIsoDate('2026-13-01')).toBe(false);
		expect(strictIsoDate('0000-01-01')).toBe(false);
		expect(strictIsoDate('2026-1-1')).toBe(false);
		expect(strictIsoDate(null)).toBe(false);
	});
});

describe('addIsoDays', () => {
	it('shifts real calendar dates across month and year boundaries', () => {
		expect(addIsoDays('2026-02-28', 1)).toBe('2026-03-01');
		expect(addIsoDays('2024-02-28', 1)).toBe('2024-02-29');
		expect(addIsoDays('2026-01-01', -1)).toBe('2025-12-31');
		expect(addIsoDays('2026-11-15', 0)).toBe('2026-11-15');
	});

	it('rejects malformed dates and non-integer shifts', () => {
		expect(() => addIsoDays('2026-02-29', 1)).toThrow(RangeError);
		expect(() => addIsoDays('2026-02-28', 1.5)).toThrow(RangeError);
	});
});
