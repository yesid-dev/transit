import { cleanup, render } from '@testing-library/svelte';
import { flushSync, tick } from 'svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MapControlsSheetHarness from './__fixtures__/MapControlsSheetHarness.svelte';

const desktopRail = '.app-frame-controls-rail[data-slot="surface-rail"]:not(.surface-rail--mobile)';

beforeEach(() => {
	// A 1600 px frame at 16 px to the rem pairs the rails, so the desktop rail renders. Each
	// observed element reports its size once, as a browser does when observation starts.
	vi.stubGlobal(
		'ResizeObserver',
		class {
			constructor(private readonly callback: ResizeObserverCallback) {}
			observe(target: Element) {
				queueMicrotask(() =>
					this.callback([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver),
				);
			}
			unobserve() {}
			disconnect() {}
		},
	);
	vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
		const width = this.matches('.app-frame-rail-breakpoint') ? 16 : 1600;
		return DOMRect.fromRect({ width, height: 0 });
	});
	// The desktop rail's card is taller than the room it has, so it would scroll.
	vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
		this: HTMLElement,
	) {
		return this.matches(desktopRail) ? 1200 : 0;
	});
	vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
		this: HTMLElement,
	) {
		return this.matches(desktopRail) ? 600 : 0;
	});
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it('shows no scroll cue over the loading map, and measures again once the controls appear', async () => {
	const view = render(MapControlsSheetHarness, { props: { visible: false } });
	await tick();
	await tick();
	const rail = view.container.querySelector<HTMLElement>(desktopRail);
	expect(rail).not.toBeNull();
	const hidden = rail!.querySelector<HTMLElement>('.map-rail')!;
	expect(hidden).toHaveAttribute('data-map-rail-visible', 'false');
	expect(hidden).toHaveAttribute('inert');
	expect(hidden).not.toHaveAttribute('data-rail-scroll-more');
	expect(rail!.querySelector('[data-slot="map-rail-scroll-cue"]')).toBeNull();

	await view.rerender({ visible: true });
	flushSync();
	await tick();
	const shown = rail!.querySelector<HTMLElement>('.map-rail')!;
	expect(shown).toHaveAttribute('data-map-rail-visible', 'true');
	expect(shown).toHaveAttribute('data-rail-scroll-more', 'true');
	expect(rail!.querySelector('[data-slot="map-rail-scroll-cue"]')).not.toBeNull();
});
