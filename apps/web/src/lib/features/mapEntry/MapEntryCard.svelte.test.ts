import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, expect, it, vi } from 'vitest';
import { mapEntry, type MapEntryDrawing, type MapEntryPage } from './mapEntry.ts';
import MapEntryCard from './MapEntryCard.svelte';
import { WHOLE_POSTER } from './posterProjection.ts';

const { trackMapOpen } = vi.hoisted(() => ({ trackMapOpen: vi.fn() }));
vi.mock('#lib/site/analytics.ts', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/site/analytics.ts')>()),
	trackMapOpen,
}));
beforeEach(() => trackMapOpen.mockClear());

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

/** A card in words only: no picture, no credit, and none of the picture's layout. */
function expectWordsOnly(container: HTMLElement) {
	expect(container.querySelector('img, .picture, .credit')).toBeNull();
	expect(container.querySelector('.pictured')).toBeNull();
	expect(container).not.toHaveTextContent('©');
}

it('is words only without a picture', () => {
	const { container } = render(MapEntryCard, {
		props: { entry: entry('live', { picture: null }) },
	});
	expect(screen.getByRole('link')).toHaveAccessibleName('Open the live map');
	expectWordsOnly(container);
});

it.each([
	['light', 0],
	['dark', 1],
] as const)('is words only once the %s picture fails', async (_, index) => {
	const { container, rerender } = render(MapEntryCard, { props: { entry: entry('live') } });
	await fireEvent.error(container.querySelectorAll('img')[index]!);
	await waitFor(() => expectWordsOnly(container));
	expect(screen.getByRole('link')).toHaveAccessibleName('Open the live map');

	// A client navigation brings the same addresses in new data: they are not asked for again.
	await rerender({ entry: entry('record', { picture: structuredClone(picture) }) });
	expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Open the Record map');
	expectWordsOnly(container);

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
	await rerender({ fact: { words: 'No vehicle late now' } });
	expect(link).toHaveAccessibleDescription('No vehicle late now');
	expect(container.querySelector('strong')).toBeNull();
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
	const network = entry('live');
	const drawn = (drawing: MapEntryDrawing) => ({
		entry: { ...network, picture: { ...picture, drawing } },
	});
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
	const vehicles = [...container.querySelectorAll<HTMLElement>('.vehicle')];
	// The kit's own status marks, as in the page's list of vehicles.
	const marks = [...container.querySelectorAll<HTMLElement>('.vehicle [data-slot="status-mark"]')];
	expect(marks.map(({ dataset }) => dataset.status)).toEqual(['late', 'on_time']);
	expect(vehicles.map(({ style }) => [style.left, style.top])).toEqual([
		['50%', '25%'],
		['10%', '50%'],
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
	await rerender(drawn({ routes: [] }));
	expect(container.querySelector('.ink')).toBeNull();
});

it('sets a fact’s number apart from the words around it, and rings the stop it is about', async () => {
	const stop = mapEntry({ kind: 'stop', id: 'S1', code: '55289', types: [], live: true }, 'live', {
		locale: 'en',
		city: 'fixture_city',
		source: new URL('https://transit.test/stop/S1'),
		placement: 'stop',
		hasRecord: true,
		picture,
	})!;
	const { container, rerender } = render(MapEntryCard, { props: { entry: stop } });
	const link = screen.getByRole('link', { name: 'Stop 55289 on the live map' });
	expect(container.querySelector('.ring')).toHaveStyle({ left: '50%' });
	expect(link).toHaveAccessibleDescription('Vehicles on their way to this stop');
	await rerender({ fact: { lead: 'Next: line 69 in', number: '10 min' } });
	expect(link).toHaveAccessibleDescription('Next: line 69 in 10 min');
	expect(container.querySelector('strong')).toHaveTextContent(/^10 min$/u);
	await rerender({ fact: { lead: 'Furthest behind:', number: '8.5 min', words: ', next stop X' } });
	expect(container.querySelector('.fact')).toHaveTextContent(
		'Furthest behind: 8.5 min, next stop X',
	);
});
