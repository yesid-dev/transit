import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	mapCardSeen,
	MAP_CARD_SEEN_MS,
	MAP_CARD_SEEN_RATIO,
	resetMapCardSeen,
} from './mapCardSeen.ts';

interface FakeObserver {
	readonly options: IntersectionObserverInit | undefined;
	readonly targets: Set<Element>;
	disconnected: boolean;
	emit(ratio: number, isIntersecting?: boolean): void;
}

let observers: FakeObserver[] = [];

function installIntersectionObserver() {
	observers = [];
	class StubIntersectionObserver {
		readonly options: IntersectionObserverInit | undefined;
		readonly targets = new Set<Element>();
		disconnected = false;
		readonly #callback: IntersectionObserverCallback;

		constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
			this.#callback = callback;
			this.options = options;
			observers.push(this);
		}

		observe(target: Element) {
			this.targets.add(target);
		}

		unobserve(target: Element) {
			this.targets.delete(target);
		}

		disconnect() {
			this.disconnected = true;
			this.targets.clear();
		}

		emit(ratio: number, isIntersecting = ratio > 0) {
			const [target] = this.targets;
			if (!target) return;
			this.#callback(
				[{ target, isIntersecting, intersectionRatio: ratio } as IntersectionObserverEntry],
				this as unknown as IntersectionObserver,
			);
		}
	}
	vi.stubGlobal('IntersectionObserver', StubIntersectionObserver);
}

function setDocumentVisibility(state: {
	visibilityState?: DocumentVisibilityState;
	hidden?: boolean;
	prerendering?: boolean;
}) {
	if (state.visibilityState !== undefined) {
		Object.defineProperty(document, 'visibilityState', {
			value: state.visibilityState,
			configurable: true,
		});
	}
	if (state.hidden !== undefined) {
		Object.defineProperty(document, 'hidden', {
			value: state.hidden,
			configurable: true,
		});
	}
	if (state.prerendering !== undefined) {
		Object.defineProperty(document, 'prerendering', {
			value: state.prerendering,
			configurable: true,
		});
	}
}

beforeEach(() => {
	resetMapCardSeen();
	vi.useFakeTimers();
	installIntersectionObserver();
	setDocumentVisibility({ visibilityState: 'visible', hidden: false, prerendering: false });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	setDocumentVisibility({ visibilityState: 'visible', hidden: false, prerendering: false });
});

describe('mapCardSeen', () => {
	it('counts once after at least half of the card stays in view for one full second', () => {
		const onSeen = vi.fn();
		const node = document.createElement('div');
		const detach = mapCardSeen(
			{ address: '/', view: 'record', placement: 'overview' },
			onSeen,
		)(node);

		expect(observers).toHaveLength(1);
		expect(observers[0]!.options).toEqual({ threshold: MAP_CARD_SEEN_RATIO });

		// Below half does not start the second.
		observers[0]!.emit(0.49, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
		expect(onSeen).not.toHaveBeenCalled();

		// Half in view: not before 1000 ms, once at 1000 ms.
		observers[0]!.emit(0.5, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS - 1);
		expect(onSeen).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onSeen).toHaveBeenCalledExactlyOnceWith('record', 'overview');
		expect(observers[0]!.disconnected).toBe(true);

		// Re-attaching on the same page address and view never counts again.
		const again = mapCardSeen(
			{ address: '/', view: 'record', placement: 'overview' },
			onSeen,
		)(node);
		expect(again).toBeUndefined();
		expect(observers).toHaveLength(1);
		detach?.();
	});

	it('resets the one-second wait when the card leaves view before a second passes', () => {
		const onSeen = vi.fn();
		const detach = mapCardSeen(
			{ address: '/lines/24', view: 'live', placement: 'line' },
			onSeen,
		)(document.createElement('div'));

		observers[0]!.emit(0.8, true);
		vi.advanceTimersByTime(700);
		observers[0]!.emit(0.2, true);
		vi.advanceTimersByTime(1_000);
		expect(onSeen).not.toHaveBeenCalled();

		// Needs a fresh full second once back in view.
		observers[0]!.emit(0.8, true);
		vi.advanceTimersByTime(999);
		expect(onSeen).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onSeen).toHaveBeenCalledExactlyOnceWith('live', 'line');

		detach?.();
	});

	it('counts again when switching views or moving to another page, and not on same-page remount', () => {
		const onSeen = vi.fn();
		const node = document.createElement('div');

		const d1 = mapCardSeen({ address: '/', view: 'record', placement: 'overview' }, onSeen)(node);
		observers[0]!.emit(1, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
		d1?.();
		expect(onSeen.mock.calls).toEqual([['record', 'overview']]);

		// Remounting on the same page address and view does not count again.
		expect(
			mapCardSeen({ address: '/', view: 'record', placement: 'overview' }, onSeen)(node),
		).toBeUndefined();
		expect(onSeen).toHaveBeenCalledTimes(1);

		// Switching Live and Record on the same page counts again.
		const d2 = mapCardSeen({ address: '/', view: 'live', placement: 'overview' }, onSeen)(node);
		observers[1]!.emit(1, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
		d2?.();
		expect(onSeen.mock.calls).toEqual([
			['record', 'overview'],
			['live', 'overview'],
		]);

		// Moving to another page address counts again.
		const d3 = mapCardSeen({ address: '/lines/80', view: 'live', placement: 'line' }, onSeen)(node);
		observers[2]!.emit(1, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
		d3?.();
		expect(onSeen.mock.calls).toEqual([
			['record', 'overview'],
			['live', 'overview'],
			['live', 'line'],
		]);

		// Returning to the first page address after visiting another page counts again.
		const d4 = mapCardSeen({ address: '/', view: 'record', placement: 'overview' }, onSeen)(node);
		observers[3]!.emit(1, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
		d4?.();
		expect(onSeen.mock.calls).toEqual([
			['record', 'overview'],
			['live', 'overview'],
			['live', 'line'],
			['record', 'overview'],
		]);
	});

	it('never counts while hidden or prerendering, and starts the full second once visible', () => {
		const onSeen = vi.fn();
		setDocumentVisibility({ visibilityState: 'hidden', hidden: true, prerendering: true });
		const detach = mapCardSeen(
			{ address: '/', view: 'record', placement: 'overview' },
			onSeen,
		)(document.createElement('div'));

		observers[0]!.emit(1, true);
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 3);
		expect(onSeen).not.toHaveBeenCalled();

		// Still prerendering even if visibilityState flips: must stay silent.
		setDocumentVisibility({ visibilityState: 'visible', hidden: false, prerendering: true });
		document.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
		expect(onSeen).not.toHaveBeenCalled();

		// Activation completes: starts the one-second wait.
		setDocumentVisibility({ visibilityState: 'visible', hidden: false, prerendering: false });
		document.dispatchEvent(new Event('prerenderingchange'));
		vi.advanceTimersByTime(500);

		// Hiding the tab before the second finishes cancels the wait.
		setDocumentVisibility({ visibilityState: 'hidden', hidden: true });
		document.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
		expect(onSeen).not.toHaveBeenCalled();

		// Returning to the tab requires a fresh full second.
		setDocumentVisibility({ visibilityState: 'visible', hidden: false });
		document.dispatchEvent(new Event('visibilitychange'));
		vi.advanceTimersByTime(999);
		expect(onSeen).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onSeen).toHaveBeenCalledExactlyOnceWith('record', 'overview');

		detach?.();
	});

	it('does nothing quietly when IntersectionObserver is unavailable', () => {
		vi.stubGlobal('IntersectionObserver', undefined);
		const onSeen = vi.fn();
		const detach = mapCardSeen(
			{ address: '/', view: 'live', placement: 'overview' },
			onSeen,
		)(document.createElement('div'));
		vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
		expect(onSeen).not.toHaveBeenCalled();
		expect(detach).toBeUndefined();
	});
});
