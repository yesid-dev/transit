import { render } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import GoodToBadHourGrid from './GoodToBadHourGrid.svelte';

afterEach(() => vi.unstubAllGlobals());

it('shows the scroll cue only after the observer sees an overflowing grid', async () => {
	const observers: Observer[] = [];
	class Observer {
		readonly targets = new Set<Element>();
		constructor(readonly callback: ResizeObserverCallback) {
			observers.push(this);
		}
		observe(target: Element) {
			this.targets.add(target);
		}
		unobserve(target: Element) {
			this.targets.delete(target);
		}
		disconnect() {
			this.targets.clear();
		}
		report() {
			const entries = [...this.targets].map((target) => ({ target }) as ResizeObserverEntry);
			this.callback(entries, this as unknown as ResizeObserver);
		}
	}
	vi.stubGlobal('ResizeObserver', Observer);
	const scrollCue = 'Scroll sideways to see all hours.';
	const { getByRole, queryByText, unmount } = render(GoodToBadHourGrid, {
		props: {
			label: 'By hour',
			columns: [{ id: 'morning', label: 'Morning' }],
			rows: [
				{
					id: 'monday',
					label: 'Monday',
					cells: [{ name: 'Monday morning', text: '50%', level: 2 }],
				},
			],
			scale: { label: '', steps: [] },
			stateLabels: { few: '', none: '', unmeasured: '' },
			readings: [],
			scrollCue,
		},
	});
	const table = getByRole('table');
	const frame = table.parentElement!;
	const scrollWidth = vi.fn(() => 640);
	Object.defineProperties(frame, {
		clientWidth: { value: 390 },
		scrollWidth: { get: scrollWidth },
	});
	const gridObservers = observers.filter(({ targets }) => targets.has(table) && targets.has(frame));
	expect(gridObservers.length).toBeGreaterThan(0);
	expect(queryByText(scrollCue)).toBeNull();

	for (const observer of gridObservers) observer.report();
	await tick();
	expect(queryByText(scrollCue)).toBeVisible();

	scrollWidth.mockReturnValue(390);
	for (const observer of gridObservers) observer.report();
	await tick();
	expect(queryByText(scrollCue)).toBeNull();
	unmount();
	expect(gridObservers.every(({ targets }) => targets.size === 0)).toBe(true);
});
