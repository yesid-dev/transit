import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, expect, it, vi } from 'vitest';
import { mapEntry, type MapEntryPage } from './mapEntry.ts';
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

it('opens each map from one link named by its visible title', () => {
	const { container } = render(MapEntryCard, { props: { entry: entry('record') } });
	const root = container.querySelector('[data-slot="map-entry"]')!;
	// A strip, not one of the page's answers: those are the articles.
	expect(root.querySelector('article')).toBeNull();
	expect(root.querySelector('[data-slot="card"]')).toHaveAttribute('data-interactive', 'true');

	const record = screen.getByRole('link', { name: 'Open the Record map' });
	const live = screen.getByRole('link', { name: 'Open the live map' });
	expect(screen.getByRole('heading', { level: 2 })).toContainElement(record);
	expect(record).toHaveAttribute('href', expect.stringContaining('frameMode=record'));
	expect(live).toHaveAttribute('href', expect.stringContaining('frameMode=live'));
	expect(record).toHaveAccessibleDescription('Where service ran late');
	expect(live).not.toHaveAttribute('aria-describedby');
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
	// The credit is read beside the picture; the only links are the two doors.
	expect(screen.getByText('© OpenStreetMap contributors')).toBeVisible();
	expect(screen.getByText('© Protomaps')).toBeVisible();
	expect(screen.getAllByRole('link')).toHaveLength(2);
});

/** A card in words only: no picture, no credit, and none of the picture's layout. */
function expectWordsOnly(container: HTMLElement) {
	expect(container.querySelector('img, .picture, .credit')).toBeNull();
	expect(container.querySelector('.pictured')).toBeNull();
	expect(container).not.toHaveTextContent('©');
}

it('is words only without a picture, and with a single door', () => {
	const { container } = render(MapEntryCard, {
		props: { entry: entry('record', { picture: null, hasRecord: false }) },
	});
	expect(screen.getAllByRole('link').map((link) => link.textContent)).toEqual([
		'Open the live map',
	]);
	expectWordsOnly(container);
});

it.each([
	['light', 0],
	['dark', 1],
] as const)('is words only once the %s picture fails', async (_, index) => {
	const { container, rerender } = render(MapEntryCard, { props: { entry: entry('live') } });
	await fireEvent.error(container.querySelectorAll('img')[index]!);
	await waitFor(() => expectWordsOnly(container));
	expect(screen.getAllByRole('link')).toHaveLength(2);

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
	render(MapEntryCard, { props: { entry: entry('record') } });
	const record = screen.getByRole('link', { name: 'Open the Record map' });
	const live = screen.getByRole('link', { name: 'Open the live map' });
	const auxiliary = (button: number) => new MouseEvent('auxclick', { bubbles: true, button });
	await fireEvent(record, auxiliary(2));
	expect(trackMapOpen).not.toHaveBeenCalled();
	await fireEvent.click(record);
	await fireEvent(live, auxiliary(1));
	expect(trackMapOpen.mock.calls).toEqual([
		['record', 'overview'],
		['live', 'overview'],
	]);
});
