import { afterEach, describe, expect, it, vi } from 'vitest';
import { retryAfterMs } from './livePoll.ts';

afterEach(() => {
	vi.restoreAllMocks();
});

describe('retryAfterMs', () => {
	it('reads whole seconds without a cap', () => {
		expect(retryAfterMs('0')).toBe(0);
		expect(retryAfterMs('1')).toBe(1_000);
		expect(retryAfterMs(' 12 ')).toBe(12_000);
		expect(retryAfterMs('900')).toBe(900_000);
	});

	it('reads an HTTP date as the time left, never less than zero', () => {
		vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 30, 12, 0, 0));
		expect(retryAfterMs('Mon, 30 Nov 2026 12:00:15 GMT')).toBe(15_000);
		expect(retryAfterMs('Mon, 30 Nov 2026 12:05:00 GMT')).toBe(300_000);
		expect(retryAfterMs('Mon, 30 Nov 2026 11:59:00 GMT')).toBe(0);
	});

	it.each([null, '', '1.5', '-1', 'soon', 'not-a-date', '2026-11-30', '9'.repeat(20)])(
		'reads nothing from %j',
		(header) => {
			expect(retryAfterMs(header)).toBeNull();
		},
	);
});
