import { render, screen } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { routeNameFallback } from '#lib/site/nameFallback.ts';
import { createLineDirectory } from '#lib/site/lineDirectory.ts';
import LinesScheduleFinder from './LinesScheduleFinder.svelte';

const routes = [
	{ id: '1', short: '1', long: 'Yonge-University', type: 1 },
	{ id: '29', short: '29', long: 'Dufferin', type: 3 },
	{ id: '501', short: '501', long: 'Queen', type: 0 },
];
// A city on its first capture day, whose subway publishes no real-time feed.
const city = (inputs: Partial<PublicCity['inputs']>) =>
	({
		id: 'fixture-city',
		record_through: null,
		labels: {
			en: { city: 'Fixtureville', operator: 'Fixture Transit' },
			fr: { city: 'Fixtureville', operator: 'Fixture Transit' },
		},
		inputs,
		lines_without_live_data: [{ route_ids: [], route_types: [1] }],
	}) as unknown as PublicCity;
const live = city({ vehicle_positions: true, trip_updates: true });
const plain = (text: string | null | undefined) => text?.replace(/[\u00a0\u202f]/gu, ' ');

function renderLines(locale: 'en' | 'fr', query = '', provider = live) {
	return render(LinesScheduleFinder, {
		props: {
			locale,
			url: new URL(
				`https://transit.test/${locale === 'fr' ? 'fr/' : ''}lines?provider=fixture-city&frameMode=record${query}`,
			),
			routes,
			provider,
			setQuery: vi.fn(),
		},
		// The page's line directory, as the layout provides it from the timetable.
		context: new Map([
			[
				Symbol.for('transit.line-directory'),
				() => createLineDirectory(routes, { line: (id) => routeNameFallback(id, locale), locale }),
			],
		]),
	});
}
const lineLinks = (container: HTMLElement) => [
	...new Set(
		[...container.querySelectorAll<HTMLAnchorElement>('a[href*="/lines/"]')].map((link) =>
			link.getAttribute('href'),
		),
	),
];

it.each([
	['en', 'Lines', 'Fixture Transit: 3 lines', 'Lines in the current timetable'],
	['fr', 'Lignes', 'Fixture Transit : 3 lignes', 'Lignes de l’horaire actuel'],
] as const)(
	'lists every timetable line with its title and search field (%s)',
	(locale, title, subtitle, list) => {
		const { container } = renderLines(locale);
		expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(title);
		expect(plain(container.querySelector('.screen-subtitle')?.textContent)).toBe(subtitle);
		expect(screen.getByRole('article', { name: list })).toBeVisible();
		expect(screen.getByTestId('lines-filter-input')).toHaveAttribute('type', 'search');
		for (const name of ['Yonge-University', 'Dufferin', 'Queen'])
			expect(screen.getAllByText(name).length).toBeGreaterThan(0);

		// Each line opens its own page in Live now, in this city and language.
		const prefix = locale === 'fr' ? '/fr' : '';
		expect(lineLinks(container)).toEqual(
			['1', '29', '501'].map((id) => `${prefix}/lines/${id}?provider=fixture-city&frameMode=live`),
		);
		// A line without a real-time feed says so.
		expect(container).toHaveTextContent(
			locale === 'fr' ? 'Aucune donnée en direct' : 'No live data',
		);

		// Nothing was measured: no reading, state mark, sort, download or citation.
		expect(container.querySelector('[data-record-state], [data-record-pending]')).toBeNull();
		expect(screen.queryByRole('button')).toBeNull();
		expect(container).not.toHaveTextContent(/%|on-time|à l’heure/iu);
	},
);

it('narrows the list by number or name, and says when nothing matches', () => {
	const matched = renderLines('en', '&q=queen');
	expect(lineLinks(matched.container)).toEqual(['/lines/501?provider=fixture-city&frameMode=live']);
	matched.unmount();

	const missed = renderLines('fr', '&q=zzz');
	expect(lineLinks(missed.container)).toEqual([]);
	expect(
		screen.getByText('Aucune ligne de cette liste ne correspond à ce numéro ou à ce nom.'),
	).toBeVisible();
});

it('keeps the view of the address when the city publishes no live feed', () => {
	const { container } = renderLines('en', '', city({}));
	expect(lineLinks(container)[0]).toBe('/lines/1?provider=fixture-city&frameMode=record');
});
