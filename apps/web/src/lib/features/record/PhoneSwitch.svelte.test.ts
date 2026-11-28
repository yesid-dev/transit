import { render } from '@testing-library/svelte';
import { createRawSnippet, tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import PhoneSwitch from './PhoneSwitch.svelte';

const wide = createRawSnippet(() => ({ render: () => '<p>Wide view</p>' }));
const narrow = createRawSnippet(() => ({ render: () => '<p>Phone view</p>' }));

afterEach(() => vi.unstubAllGlobals());

it('keeps both server views until ResizeObserver delivers the frame width', async () => {
	let report!: (entries: Pick<ResizeObserverEntry, 'contentRect'>[]) => void;
	const observe = vi.fn();
	const disconnect = vi.fn();
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(callback: typeof report) {
				report = callback;
			}
			observe = observe;
			disconnect = disconnect;
		},
	);
	const { container, queryByText, unmount } = render(PhoneSwitch, { props: { wide, narrow } });
	const frame = container.firstElementChild;
	expect(observe).toHaveBeenCalledWith(frame);
	expect(frame).toHaveAttribute('data-layout', 'both');

	report([{ contentRect: new DOMRect(0, 0, 390, 100) }]);
	await tick();
	expect(frame).toHaveAttribute('data-layout', 'phone');
	expect(queryByText('Wide view')).toBeNull();

	report([{ contentRect: new DOMRect(0, 0, 640, 100) }]);
	await tick();
	expect(frame).toHaveAttribute('data-layout', 'wide');
	expect(queryByText('Phone view')).toBeNull();
	unmount();
	expect(disconnect).toHaveBeenCalledOnce();
});
