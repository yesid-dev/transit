export type TapPointerSource = 'mouse' | 'touch' | 'pen';

interface PendingTouchGesture {
	readonly source: 'touch' | 'pen';
	readonly pointerId: number;
	phase: 'down' | 'released' | 'mouseDownBeforeUp' | 'mouseDown' | 'mouseUp';
}

export interface TapClickResolution {
	readonly source: TapPointerSource | '';
	readonly isTouchTap: boolean;
	readonly dismissedKey: string | null;
}

function recognizedSource(pointerType: unknown): TapPointerSource | null {
	if (pointerType === 'mouse' || pointerType === 'touch' || pointerType === 'pen') {
		return pointerType;
	}
	return null;
}

function isCoarseNoHover(): boolean {
	return (
		typeof window !== 'undefined' &&
		typeof window.matchMedia === 'function' &&
		window.matchMedia('(hover: none)').matches
	);
}

/**
 * Tracks touch/pen tap gestures across pointerdown -> pointerup -> (compat mouse) -> click
 * so modern PointerEvent clicks with empty pointerType and iOS compat mouse clicks are
 * recognized reliably, and tapping an already-open datum toggles it closed.
 */
export function createTouchTapTracker() {
	let pendingTouch: PendingTouchGesture | null = null;
	let lastPointerType: TapPointerSource | '' = '';
	let dismissed: { key: string; event: PointerEvent } | null = null;

	return {
		notePointerDown(event: PointerEvent): void {
			if (dismissed && dismissed.event !== event) dismissed = null;
			const source = recognizedSource(event.pointerType);
			lastPointerType = source ?? '';
			if (source === 'touch' || source === 'pen') {
				pendingTouch = { source, pointerId: event.pointerId, phase: 'down' };
			} else {
				pendingTouch = null;
			}
		},
		notePointerUp(event: PointerEvent): void {
			if (
				pendingTouch &&
				pendingTouch.pointerId === event.pointerId &&
				(pendingTouch.phase === 'down' || pendingTouch.phase === 'mouseDownBeforeUp')
			) {
				pendingTouch.phase = pendingTouch.phase === 'mouseDownBeforeUp' ? 'mouseDown' : 'released';
			}
		},
		notePointerCancel(event: PointerEvent): void {
			if (!pendingTouch || pendingTouch.pointerId === event.pointerId) {
				pendingTouch = null;
				lastPointerType = '';
			}
		},
		noteMouseDown(): void {
			if (pendingTouch && (pendingTouch.phase === 'down' || pendingTouch.phase === 'released')) {
				pendingTouch.phase = pendingTouch.phase === 'down' ? 'mouseDownBeforeUp' : 'mouseDown';
			} else if (!pendingTouch) {
				lastPointerType = 'mouse';
			}
		},
		noteMouseUp(): void {
			if (pendingTouch && pendingTouch.phase === 'mouseDown') {
				pendingTouch.phase = 'mouseUp';
			} else if (!pendingTouch) {
				lastPointerType = 'mouse';
			}
		},
		noteOutsideDismiss(key: string, event: PointerEvent): void {
			dismissed = { key, event };
		},
		consumeClick(event: MouseEvent): TapClickResolution {
			const dismissedKey = dismissed?.key ?? null;
			dismissed = null;
			const raw = recognizedSource((event as Partial<PointerEvent>).pointerType);
			let source: TapPointerSource | '' = '';
			if (raw === 'touch' || raw === 'pen') {
				source = raw;
			} else if (raw === 'mouse') {
				if (pendingTouch) {
					source = pendingTouch.source;
				} else {
					source = 'mouse';
				}
			} else if (pendingTouch) {
				source = pendingTouch.source;
			} else if (lastPointerType) {
				source = lastPointerType;
			} else if (event.detail > 0 && isCoarseNoHover()) {
				source = 'touch';
			}
			pendingTouch = null;
			lastPointerType = '';
			return {
				source,
				isTouchTap: source === 'touch' || source === 'pen',
				dismissedKey,
			};
		},
		reset(): void {
			pendingTouch = null;
			lastPointerType = '';
			dismissed = null;
		},
	};
}
