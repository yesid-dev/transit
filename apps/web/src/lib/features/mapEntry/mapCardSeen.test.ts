import { expect, it, vi } from 'vitest';
import { mapCardSeen, MAP_CARD_SEEN_MS, resetMapCardSeen } from './mapCardSeen.ts';

it('never observes, starts a timer or sends an event on the server', () => {
	expect(typeof window).toBe('undefined');
	expect(typeof document).toBe('undefined');
	expect(typeof IntersectionObserver).toBe('undefined');

	resetMapCardSeen();
	vi.useFakeTimers();
	try {
		const onSeen = vi.fn();
		const detach = mapCardSeen(
			{ address: '/', view: 'record', placement: 'overview' },
			onSeen,
		)({} as Element);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 5);
		expect(onSeen).not.toHaveBeenCalled();
		expect(detach).toBeUndefined();
	} finally {
		vi.useRealTimers();
	}
});
