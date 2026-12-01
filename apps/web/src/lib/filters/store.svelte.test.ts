import { describe, expect, it, vi } from 'vitest';

import { emptyFilterState } from './state';
import { fromSearchParams, toSearchString } from './url';
import { createFilterStore, type PushUrl } from './store.svelte';

function fromSearch(search: string) {
	return fromSearchParams(new URLSearchParams(search));
}

describe('filter store', () => {
	it('commits granular mutations and suppresses no-op URL pushes', () => {
		const pushUrl = vi.fn<PushUrl>();
		const store = createFilterStore(fromSearch('route=24'), pushUrl);
		const initial = store.state;

		store.addRoute('24');
		expect(store.state).toBe(initial);
		store.replaceFromUrl(fromSearch('route=24'), 'adopt');
		expect(store.state).toBe(initial);
		expect(pushUrl).not.toHaveBeenCalled();

		store.toggleStatus('late');
		expect(toSearchString(store.state)).toBe('route=24&status=late');
		expect(pushUrl).toHaveBeenCalledExactlyOnceWith('route=24&status=late');

		store.clear();
		expect(store.isEmpty).toBe(true);
		expect(pushUrl).toHaveBeenLastCalledWith('');
	});

	it('toggles markers between default both, single kind, none, and back to default', () => {
		const pushUrl = vi.fn<PushUrl>();
		const store = createFilterStore(emptyFilterState(), pushUrl);

		store.toggleMarker('vehicle');
		expect(store.entities).toEqual(['stop']);
		expect(pushUrl).toHaveBeenLastCalledWith('entity=stop');

		store.toggleMarker('stop');
		expect(store.entities).toEqual([]);
		expect(pushUrl).toHaveBeenLastCalledWith('entity=none');

		store.toggleMarker('vehicle');
		store.toggleMarker('stop');
		expect(store.state.entities).toBeUndefined();
		expect(pushUrl).toHaveBeenLastCalledWith('');
	});

	it('replaces state from URL without pushing back to navigation', () => {
		const pushUrl = vi.fn<PushUrl>();
		const store = createFilterStore(emptyFilterState(), pushUrl);

		store.replaceFromUrl(fromSearch('route=55&entity=bus'), 'adopt');
		expect([...store.routes]).toEqual(['55']);
		expect(store.entities).toEqual(['vehicle']);
		expect(pushUrl).not.toHaveBeenCalled();
	});
});
