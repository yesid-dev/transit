import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPageState } from '../../../tests/pageState.svelte.ts';
import { MAP_CARD_SEEN_MS, resetMapCardSeen } from './mapCardSeen.ts';
import { mapEntry, type MapEntryDrawing, type MapEntryPage } from './mapEntry.ts';
import MapEntryCard from './MapEntryCard.svelte';
import { WHOLE_POSTER } from './posterProjection.ts';

const { trackMapCard, trackMapOpen } = vi.hoisted(() => ({
	trackMapCard: vi.fn(),
	trackMapOpen: vi.fn(),
}));
const pageState = vi.hoisted(() => ({
	current: null as ReturnType<
		typeof createPageState<{ url: URL; data: { providerId: string } }>
	> | null,
}));
vi.mock('#lib/site/analytics.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/analytics.ts')>()),
	trackMapCard,
	trackMapOpen,
}));
vi.mock('$app/state', async () => {
	const { createPageState } = await import('../../../tests/pageState.svelte.ts');
	pageState.current = createPageState({
		url: new URL('https://transit.test/?provider=fixture_city'),
		data: { providerId: 'fixture_city' },
	});
	return { page: pageState.current.page };
});
beforeEach(() => {
	trackMapCard.mockClear();
	trackMapOpen.mockClear();
	resetMapCardSeen();
	pageState.current?.set({
		url: new URL('https://transit.test/?provider=fixture_city'),
		data: { providerId: 'fixture_city' },
	});
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const picture = {
	posters: { light: '/map/light.avif', dark: '/map/dark.avif' },
	frame: WHOLE_POSTER,
};
const entry = (view: 'live' | 'record', page: Partial<MapEntryPage> = {}) =>
	mapEntry({ kind: 'network' }, view, {
		locale: 'en',
		city: 'fixture_city',
		source: new URL('https://transit.test/?provider=fixture_city'),
		placement: 'overview',
		realTime: true,
		hasRecord: true,
		picture,
		...page,
	})!;

it('opens the map from one link named by its visible title', () => {
	const { container } = render(MapEntryCard, { props: { entry: entry('record') } });
	const root = container.querySelector('[data-slot="map-entry"]')!;
	// A strip, not one of the page's answers: those are the articles.
	expect(root.querySelector('article')).toBeNull();
	expect(root.querySelector('[data-slot="card"]')).toHaveAttribute('data-interactive', 'true');

	// The only link: a second one would point to the map twice.
	const door = screen.getByRole('link');
	expect(door).toHaveAccessibleName('Open the Record map');
	expect(screen.getByRole('heading', { level: 2 })).toContainElement(door);
	expect(door).toHaveAttribute('href', expect.stringContaining('frameMode=record'));
	expect(door).toHaveAccessibleDescription('Where service ran late');
	expect(root.querySelector('[aria-label]')).toBeNull();
});

it('draws both themes of the picture as decoration, with its credit in words', () => {
	const { container } = render(MapEntryCard, { props: { entry: entry('live') } });
	const images = [...container.querySelectorAll('img')];
	expect(images.map((image) => image.getAttribute('src'))).toEqual([
		'/map/light.avif',
		'/map/dark.avif',
	]);
	for (const image of images) {
		expect(image).toHaveAttribute('alt', '');
		expect(image).toHaveAttribute('loading', 'lazy');
		expect(image.closest('[aria-hidden="true"]')).not.toBeNull();
	}
	// The credit is read beside the picture; the only link is the door.
	expect(screen.getByText('© OpenStreetMap contributors')).toBeVisible();
	expect(screen.getByText('© Protomaps')).toBeVisible();
	expect(screen.getAllByRole('link')).toHaveLength(1);
});

it('is words only without a picture', () => {
	const { container } = render(MapEntryCard, {
		props: { entry: entry('live', { picture: null }) },
	});
	expect(screen.getByRole('link')).toHaveAccessibleName('Open the live map');
	expect(container.querySelector('.pictured, .picture, .credit')).toBeNull();
	expect(container).not.toHaveTextContent('©');
});

it.each([
	['light', 0],
	['dark', 1],
] as const)('shows words alone in the same room once the %s picture fails', async (_, index) => {
	const { container, rerender } = render(MapEntryCard, { props: { entry: entry('live') } });
	const expectWordsAlone = () => {
		expect(container.querySelector('img, .picture')).toBeNull();
		expect(container.querySelector('.pictured')).not.toBeNull();
		expect(screen.getByText('© Protomaps')).not.toBeVisible();
	};
	await fireEvent.error(container.querySelectorAll('img')[index]!);
	await waitFor(expectWordsAlone);
	expect(screen.getByRole('link')).toHaveAccessibleName('Open the live map');

	// A client navigation brings the same addresses in new data: they are not asked for again.
	await rerender({ entry: entry('record', { picture: structuredClone(picture) }) });
	expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Open the Record map');
	expectWordsAlone();

	const other = { ...picture, posters: { light: '/map/b-light.avif', dark: '/map/b-dark.avif' } };
	await rerender({ entry: entry('live', { picture: other }) });
	expect(container.querySelector('img')).toHaveAttribute('src', '/map/b-light.avif');
	expect(screen.getByText('© Protomaps')).toBeVisible();
});

it('puts the live fact in the static line’s place', async () => {
	const { container, rerender } = render(MapEntryCard, { props: { entry: entry('live') } });
	const link = screen.getByRole('link', { name: 'Open the live map' });
	expect(link).toHaveAccessibleDescription('Where vehicles are');
	await rerender({ fact: { number: '14', words: 'vehicles late now' } });
	expect(link).toHaveAccessibleDescription('14 vehicles late now');
	expect(container.querySelector('strong')).toHaveTextContent(/^14$/u);
	expect(screen.queryByText('Where vehicles are')).toBeNull();
	const behind = { lead: 'Furthest behind:', number: '8.5 min', words: ', next stop X' };
	await rerender({ fact: behind });
	expect(container.querySelector('.fact')).toHaveTextContent(
		'Furthest behind: 8.5 min, next stop X',
	);
	await rerender({ fact: { words: 'No vehicle late now' } });
	expect(link).toHaveAccessibleDescription('No vehicle late now');
	expect(container.querySelector('strong')).toBeNull();
});

it('keeps a figure with its unit, and adds no space after the last word', async () => {
	const { container, rerender } = render(MapEntryCard, {
		props: { entry: entry('live'), fact: { lead: 'Next: line 69 in', number: '4 min' } },
	});
	const words = () => container.querySelector('.fact')!.textContent;
	expect(words()).toBe('Next: line 69 in 4\u00a0min');
	await rerender({ fact: { lead: 'Furthest behind:', number: '1,5 min', words: ', next stop X' } });
	expect(words()).toBe('Furthest behind: 1,5\u00a0min, next stop X');
	await rerender({ fact: { lead: 'Most late arrivals:', number: '12.2%', words: 'at X' } });
	expect(words()).toBe('Most late arrivals: 12.2% at X');
});

it('counts a click and a middle click with the view opened, never a right click', async () => {
	const { rerender } = render(MapEntryCard, { props: { entry: entry('record') } });
	const door = screen.getByRole('link');
	const auxiliary = (button: number) => new MouseEvent('auxclick', { bubbles: true, button });
	await fireEvent(door, auxiliary(2));
	expect(trackMapOpen).not.toHaveBeenCalled();
	await fireEvent.click(door);
	await rerender({ entry: entry('live') });
	await fireEvent(door, auxiliary(1));
	expect(trackMapOpen.mock.calls).toEqual([
		['record', 'overview'],
		['live', 'overview'],
	]);
});

it('draws a line’s route or stops, and its vehicles by their status', async () => {
	const line = { ...entry('live'), subject: 'line' } as const;
	const drawn = (drawing: MapEntryDrawing) => ({ entry: line, drawing });
	const { container, rerender } = render(MapEntryCard, {
		props: drawn({
			routes: ['M1 1L2 2'],
			vehicles: [
				{ at: [195, 211], status: 'late' },
				{ at: [39, 422], status: 'on_time' },
			],
		}),
	});
	expect(container.querySelector('.ink')).toHaveAttribute('d', 'M1 1L2 2');
	// The kit's own status marks, as in the page's list of vehicles.
	const marks = [...container.querySelectorAll<HTMLElement>('.vehicle [data-slot="status-mark"]')];
	expect(
		marks.map(({ dataset, parentElement }) => [
			dataset.status,
			parentElement!.style.left,
			parentElement!.style.top,
		]),
	).toEqual([
		['late', '50%', '25%'],
		['on_time', '10%', '50%'],
	]);
	await rerender(
		drawn({
			stops: [
				[10, 20],
				[30.04, 40],
			],
		}),
	);
	expect(container.querySelector('.ink')).toHaveAttribute('d', 'M10.0 20.0h0M30.0 40.0h0');
	expect(container.querySelector('.vehicle, .ring')).toBeNull();
	await rerender({ entry: { ...line, subject: 'stop' } });
	expect(container.querySelector('.ink')).toBeNull();
	expect(container.querySelector<HTMLElement>('.ring')!.style.left).toBe('50%');
});

function stubObservers() {
	const observers: {
		targets: Set<Element>;
		disconnected: boolean;
		emit(ratio: number, isIntersecting?: boolean): void;
	}[] = [];
	class StubObserver {
		readonly targets = new Set<Element>();
		disconnected = false;
		readonly #cb: IntersectionObserverCallback;
		constructor(cb: IntersectionObserverCallback) {
			this.#cb = cb;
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
			this.#cb(
				[{ target, isIntersecting, intersectionRatio: ratio } as IntersectionObserverEntry],
				this as unknown as IntersectionObserver,
			);
		}
	}
	vi.stubGlobal('IntersectionObserver', StubObserver);
	return observers;
}

it('counts the card as seen once per page address and view without blocking taps', async () => {
	vi.useFakeTimers();
	const observers = stubObservers();

	const { rerender } = render(MapEntryCard, { props: { entry: entry('record') } });
	expect(observers).toHaveLength(1);

	// Tapping immediately before the card is counted as seen is never delayed or blocked.
	await fireEvent.click(screen.getByRole('link'));
	expect(trackMapOpen).toHaveBeenCalledExactlyOnceWith('record', 'overview');
	expect(trackMapCard).not.toHaveBeenCalled();

	// Seen for one full second counts once; a mid-wait reading refresh does not restart or recount.
	observers[0]!.emit(0.5, true);
	vi.advanceTimersByTime(600);
	await rerender({
		entry: entry('record'),
		fact: { number: '12%', words: 'arrivals late' },
	});
	expect(observers).toHaveLength(1);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS - 601);
	expect(trackMapCard).not.toHaveBeenCalled();
	vi.advanceTimersByTime(1);
	expect(trackMapCard.mock.calls).toEqual([['record', 'overview']]);

	await rerender({
		entry: entry('record'),
		fact: { number: '14%', words: 'arrivals late' },
	});
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
	expect(trackMapCard).toHaveBeenCalledTimes(1);

	// Switching to Live on the surviving card node re-runs the attachment and counts again.
	await rerender({ entry: entry('live') });
	expect(observers).toHaveLength(2);
	observers[1]!.emit(0.75, true);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
	expect(trackMapCard.mock.calls).toEqual([
		['record', 'overview'],
		['live', 'overview'],
	]);

	// Moving to another page address on the surviving node leaves one active observer and counts again.
	pageState.current!.set({
		url: new URL('https://transit.test/lines/24?provider=fixture_city'),
		data: { providerId: 'fixture_city' },
	});
	await rerender({ entry: entry('live', { placement: 'line' }) });
	const active = observers.filter((observer) => !observer.disconnected);
	expect(active).toHaveLength(1);
	active[0]!.emit(0.75, true);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
	expect(trackMapCard.mock.calls).toEqual([
		['record', 'overview'],
		['live', 'overview'],
		['live', 'line'],
	]);
});

it('counts again on the same path for another city, and not for another date or filter', async () => {
	vi.useFakeTimers();
	const observers = stubObservers();

	const { rerender } = render(MapEntryCard, { props: { entry: entry('record') } });
	expect(observers).toHaveLength(1);
	observers[0]!.emit(0.75, true);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
	expect(trackMapCard.mock.calls).toEqual([['record', 'overview']]);

	// Same path, another date in the query: does not restart or count again.
	const otherDate = new URL(
		'https://transit.test/?provider=fixture_city&recordFrom=2026-11-01&recordTo=2026-11-07',
	);
	pageState.current!.set({ url: otherDate, data: { providerId: 'fixture_city' } });
	await rerender({ entry: entry('record', { source: otherDate }) });
	expect(observers).toHaveLength(1);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
	expect(trackMapCard).toHaveBeenCalledTimes(1);

	// Same path, other query filters or view param without changing the card's city or view: no recount.
	const otherFilter = new URL(
		'https://transit.test/?provider=fixture_city&day_type=weekday&time_band=morning&frameMode=live',
	);
	pageState.current!.set({ url: otherFilter, data: { providerId: 'fixture_city' } });
	await rerender({ entry: entry('record', { source: otherFilter }) });
	expect(observers).toHaveLength(1);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS * 2);
	expect(trackMapCard).toHaveBeenCalledTimes(1);

	// Same path, another city shown: counts a second event.
	const otherCity = new URL('https://transit.test/?provider=other_city');
	pageState.current!.set({ url: otherCity, data: { providerId: 'other_city' } });
	await rerender({ entry: entry('record', { city: 'other_city', source: otherCity }) });
	const active = observers.filter((observer) => !observer.disconnected);
	expect(active).toHaveLength(1);
	active[0]!.emit(0.75, true);
	vi.advanceTimersByTime(MAP_CARD_SEEN_MS);
	expect(trackMapCard.mock.calls).toEqual([
		['record', 'overview'],
		['record', 'overview'],
	]);
});
