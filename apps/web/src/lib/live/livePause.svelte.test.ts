import { afterEach, describe, expect, it, vi } from 'vitest';
import { livePause } from './livePause.ts';

afterEach(() => {
	livePause.reset();
	sessionStorage.clear();
});

describe('livePause', () => {
	it('persists paused state to sessionStorage and restores it once after reset', () => {
		expect(livePause.paused).toBe(false);
		livePause.set(true);
		expect(livePause.paused).toBe(true);
		expect(sessionStorage.getItem('transit:live-updates-paused')).toBe('1');

		livePause.reset();
		expect(livePause.paused).toBe(false);
		livePause.restore();
		expect(livePause.paused).toBe(true);

		livePause.set(false);
		expect(livePause.paused).toBe(false);
		expect(sessionStorage.getItem('transit:live-updates-paused')).toBeNull();
	});

	it('keeps working in memory when sessionStorage throws', () => {
		const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new Error('blocked');
		});
		try {
			livePause.set(true);
			expect(livePause.paused).toBe(true);
		} finally {
			blocked.mockRestore();
		}
	});
});
