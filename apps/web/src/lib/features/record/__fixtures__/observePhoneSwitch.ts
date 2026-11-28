import { vi } from 'vitest';

/** Happy DOM has no layout to deliver the width that chooses the accessible view. */
export function observePhoneSwitch(width: number) {
	vi.stubGlobal(
		'ResizeObserver',
		class extends ResizeObserver {
			private readonly frames = new Set<Element>();

			constructor(private readonly report: ResizeObserverCallback) {
				super(report);
			}

			override observe(target: Element, options?: ResizeObserverOptions) {
				if (!target.matches('.phone-switch')) {
					super.observe(target, options);
					return;
				}
				this.frames.add(target);
				queueMicrotask(() => {
					if (!this.frames.has(target) || !target.isConnected) return;
					const sizes = [{ inlineSize: width, blockSize: 0 }];
					this.report(
						[
							{
								target,
								contentRect: new DOMRectReadOnly(0, 0, width, 0),
								contentBoxSize: sizes,
								borderBoxSize: sizes,
								devicePixelContentBoxSize: [],
							},
						],
						this,
					);
				});
			}

			override disconnect() {
				this.frames.clear();
				super.disconnect();
			}
		},
	);
}
