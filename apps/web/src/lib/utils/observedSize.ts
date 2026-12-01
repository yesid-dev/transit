import type { Attachment } from 'svelte/attachments';

type Size = 'clientWidth' | 'clientHeight';
type Listener = () => void;

// One observer for every measured element, as Svelte's own size bindings share one.
const listeners = new WeakMap<Element, { observer: ResizeObserver; callbacks: Set<Listener> }>();
let sharedState: { observer: ResizeObserver; type: typeof ResizeObserver } | undefined;

function sharedObserver(): ResizeObserver {
	// A ResizeObserver replaced later, such as a test stub or polyfill, gets its own shared observer.
	if (sharedState?.type !== ResizeObserver) {
		sharedState = {
			type: ResizeObserver,
			observer: new ResizeObserver((entries) => {
				for (const entry of entries)
					for (const listener of listeners.get(entry.target)?.callbacks ?? []) listener();
			}),
		};
	}
	return sharedState.observer;
}

/**
 * Call `callback` whenever `element` changes size, starting with its first layout. One observer
 * serves every element, so a frame that mounts many of them reads all their sizes in one callback,
 * after layout, without the state updates of one forcing another layout before the next reads.
 */
export function observeSize(
	element: Element,
	callback: Listener,
	options?: ResizeObserverOptions,
): () => void {
	if (typeof ResizeObserver === 'undefined') {
		callback();
		return () => {};
	}
	let entry = listeners.get(element);
	if (!entry) {
		const observer = sharedObserver();
		entry = { observer, callbacks: new Set() };
		listeners.set(element, entry);
		observer.observe(element, options);
	}
	const { observer, callbacks } = entry;
	callbacks.add(callback);
	return () => {
		callbacks.delete(callback);
		if (callbacks.size) return;
		listeners.delete(element);
		observer.unobserve(element);
	};
}

/**
 * Reports an element's `clientWidth` or `clientHeight`, like `bind:clientWidth`, but only from
 * the resize observer. The observer runs after layout and before paint, so reading the size there
 * costs no extra layout, and the first painted frame already has it. `bind:` also reads the size
 * while the page hydrates, which makes the browser lay out the page early, once per binding.
 */
export function observedSize(size: Size, set: (value: number) => void): Attachment<HTMLElement> {
	return (element) => observeSize(element, () => set(element[size]), { box: 'border-box' });
}
