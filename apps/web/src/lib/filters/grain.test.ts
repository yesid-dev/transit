import { describe, it, expect } from 'vitest';
import { resolveWindow } from './grain';
import type { DateWindow } from './state';

describe('resolveWindow (shared availability clamp: URL is a hint, never data)', () => {
	const avail = new Set(['2026-06-16', '2026-06-17', '2026-06-18']);
	const w = (from: string, to: string): DateWindow => ({ from, to });

	it('keeps a window whose BOTH bounds are real available dates', () => {
		expect(resolveWindow(w('2026-06-16', '2026-06-18'), avail)).toEqual({
			from: '2026-06-16',
			to: '2026-06-18',
		});
	});

	it('keeps a single-day window when that day exists', () => {
		expect(resolveWindow(w('2026-06-17', '2026-06-17'), avail)).toEqual({
			from: '2026-06-17',
			to: '2026-06-17',
		});
	});

	it('DROPS the whole window when a bound is out of the available set (no half span)', () => {
		expect(resolveWindow(w('2026-01-01', '2026-06-18'), avail)).toBeUndefined();
		expect(resolveWindow(w('2026-06-16', '2030-12-31'), avail)).toBeUndefined();
	});

	it('passes an undefined window through as undefined', () => {
		expect(resolveWindow(undefined, avail)).toBeUndefined();
	});

	it('drops any window when the surface carries no dated days', () => {
		expect(resolveWindow(w('2026-06-16', '2026-06-18'), new Set())).toBeUndefined();
	});
});
