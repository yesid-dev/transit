import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import { groupCityChoices } from '#lib/site/cityChoices.ts';
import Overview from './Overview.svelte';
import OverviewIntro from './OverviewIntro.svelte';
import { delivered, measure, period, ranking } from './overviewRecord.fixture.ts';
import { previousPeriod } from './overviewRecord.ts';
import { overviewCopy } from './overviewRecord.copy.ts';
import { defined } from '../../../tests/defined.ts';

// The shape of a public catalog: a city's name, or [English, French] when the two differ.
const catalog: Record<string, readonly (string | readonly [string, string])[]> = {
	Alberta: ['Calgary', 'Edmonton'],
	'British Columbia': [
		['Central Fraser Valley', 'Vallée du Fraser centrale'],
		['Comox Valley', 'Vallée de Comox'],
		'Kamloops',
		'Kelowna',
		'Nanaimo',
		'Prince George',
		'Squamish',
		'Victoria',
		'Whistler',
	],
	'Nova Scotia': ['Halifax'],
	Ontario: [
		'Barrie',
		'Brampton',
		['Durham Region', 'Région de Durham'],
		'Guelph',
		'Hamilton',
		'Kingston',
		'London',
		'Mississauga',
		'Ottawa',
		'Thunder Bay',
		'Toronto',
		['Waterloo Region', 'Région de Waterloo'],
	],
	Québec: [
		'Chambly-Richelieu-Carignan',
		'Gatineau',
		['Greater Montréal', 'Grand Montréal'],
		'La Presqu’île',
		'L’Assomption',
		'Laurentides',
		['Le Richelain & Roussillon', 'Le Richelain et Roussillon'],
		'Longueuil',
		'Montréal',
		'Sainte-Julie',
		'Sherbrooke',
		'Sorel-Varennes',
		'Sud-Ouest',
		'Terrebonne-Mascouche',
		'Vallée-du-Richelieu',
	],
};
const places = (locale: 'en' | 'fr') =>
	Object.entries(catalog).flatMap(([province, cities]) =>
		cities.map((entry) => {
			const city = typeof entry === 'string' ? entry : entry[locale === 'fr' ? 1 : 0];
			return { city, operator: `${city} Transit`, geocode_context: `${city}, ${province}` };
		}),
	);

const words = {
	en: {
		lead: 'transitstats.ca is an independent public record of the service transit agencies actually deliver, built from their own open data.',
		close: 'It is not a trip planner.',
		counted: 'It covers 39 cities in 5 provinces today, and more cities are coming.',
		more: 'See more',
		less: 'See less',
		provinces: ['Alberta:', 'British Columbia:', 'Nova Scotia:', 'Ontario:', 'Quebec:'],
		rows: {
			ab: 'Alberta: Calgary and Edmonton',
			ns: 'Nova Scotia: Halifax',
			bc: 'British Columbia: Central Fraser Valley, Comox Valley, Kamloops, Kelowna, Nanaimo, Prince George, Squamish, Victoria, and Whistler',
		},
	},
	fr: {
		lead: 'transitstats.ca dresse un bilan public et indépendant du service réellement offert, à partir des données ouvertes des sociétés de transport.',
		close: 'Ce n’est pas un planificateur de trajets.',
		counted: 'Il couvre 39 villes dans 5 provinces aujourd’hui, et d’autres villes suivront.',
		more: 'Voir plus',
		less: 'Voir moins',
		provinces: [
			'Alberta\u00a0:',
			'Colombie-Britannique\u00a0:',
			'Nouvelle-Écosse\u00a0:',
			'Ontario\u00a0:',
			'Québec\u00a0:',
		],
		rows: {
			ab: 'Alberta\u00a0: Calgary et Edmonton',
			ns: 'Nouvelle-Écosse\u00a0: Halifax',
			bc: 'Colombie-Britannique\u00a0: Kamloops, Kelowna, Nanaimo, Prince George, Squamish, Vallée de Comox, Vallée du Fraser centrale, Victoria et Whistler',
		},
	},
} as const;

const intro = (container: HTMLElement) => container.querySelector('[data-screen-intro]')!;
const disclosure = (container: HTMLElement) => container.querySelector('details');
// The stylesheet shows one label per state; a test reads the label that state shows.
const label = (details: HTMLDetailsElement) =>
	details.querySelector(`summary [data-when="${details.open ? 'open' : 'closed'}"]`)?.textContent;
const text = (element: Element) => element.textContent?.replace(/[^\S\u00a0]+/gu, ' ').trim();

describe('a short catalog', () => {
	it.each([
		[[], `${words.en.lead} ${words.en.close}`],
		[
			['Ottawa'],
			`${words.en.lead} It covers Ottawa today, and more cities are coming. It is not a trip planner.`,
		],
		[
			['Ottawa', 'Montréal'],
			`${words.en.lead} It covers Montréal and Ottawa today, and more cities are coming. It is not a trip planner.`,
		],
		[
			['Toronto', 'Ottawa', 'Montréal', 'Halifax', 'Gatineau', 'Calgary'],
			`${words.en.lead} It covers Calgary, Gatineau, Halifax, Montréal, Ottawa, and Toronto today, and more cities are coming. It is not a trip planner.`,
		],
	])('names %j in the sentence, with nothing to open', (cities, sentence) => {
		const { container } = render(OverviewIntro, { props: { locale: 'en', cities } });
		expect(intro(container)).toHaveTextContent(sentence, { normalizeWhitespace: false });
		// The paragraph stands alone, exactly as before the catalog grew.
		expect(container.querySelectorAll('p, details, summary, button')).toHaveLength(1);
	});

	it('keeps the French sentence for six cities', () => {
		const { container } = render(OverviewIntro, {
			props: {
				locale: 'fr',
				cities: ['Toronto', 'Ottawa', 'Montréal', 'Halifax', 'Gatineau', 'Calgary'],
			},
		});
		expect(intro(container)).toHaveTextContent(
			`${words.fr.lead} Il couvre Calgary, Gatineau, Halifax, Montréal, Ottawa et Toronto aujourd’hui, et d’autres villes suivront. ${words.fr.close}`,
			{ normalizeWhitespace: false },
		);
		expect(disclosure(container)).toBeNull();
	});

	it('counts a city once, however many agencies serve it', () => {
		const cities = ['Ottawa', ' Ottawa ', 'Montréal', 'Montréal', 'Gatineau', 'Halifax', 'Calgary'];
		const { container } = render(OverviewIntro, { props: { locale: 'en', cities } });
		expect(intro(container)).toHaveTextContent(
			'It covers Calgary, Gatineau, Halifax, Montréal, and Ottawa today',
		);
		expect(disclosure(container)).toBeNull();
	});

	it('names six grouped cities in the sentence too', () => {
		const cityGroups = groupCityChoices(places('en').slice(0, 6), 'en');
		const { container } = render(OverviewIntro, { props: { locale: 'en', cityGroups } });
		expect(intro(container)).toHaveTextContent(
			'It covers Calgary, Central Fraser Valley, Comox Valley, Edmonton, Kamloops, and Kelowna today',
		);
		expect(disclosure(container)).toBeNull();
	});
});

for (const locale of ['en', 'fr'] as const) {
	const copy = words[locale];

	describe(`39 cities in 5 provinces, in ${locale}`, () => {
		const mount = () => {
			const all = places(locale);
			const view = render(OverviewIntro, {
				props: {
					locale,
					cities: all.map(({ city }) => city),
					cityGroups: groupCityChoices(all, locale),
				},
			});
			return { ...view, details: disclosure(view.container)! };
		};

		it('counts the cities in a calm sentence, closed by default', () => {
			const { container, details } = mount();
			const sentence = `${copy.lead} ${copy.counted} ${copy.close}`;
			expect(intro(container)).toHaveTextContent(sentence, { normalizeWhitespace: false });
			expect(sentence).toBe(overviewCopy[locale].intro(overviewCopy[locale].covered(39, 5)));
			expect(sentence).not.toMatch(/\u2014|\bbus\b|voyage/iu);
			expect(details.open).toBe(false);
			expect(label(details)).toBe(copy.more);
		});

		it('opens every city under its province, then closes again', async () => {
			const { details } = mount();
			const toggle = details.querySelector('summary')!;
			await fireEvent.click(toggle);
			await waitFor(() => expect(details.open).toBe(true));
			expect(label(details)).toBe(copy.less);

			const list = details.querySelector('dl')!;
			expect([...list.querySelectorAll('dt')].map((term) => term.textContent)).toEqual(
				copy.provinces,
			);
			expect(text(list.querySelector('[data-region="ab"]')!)).toBe(copy.rows.ab);
			expect(text(list.querySelector('[data-region="ns"]')!)).toBe(copy.rows.ns);
			expect(text(list.querySelector('[data-region="bc"]')!)).toBe(copy.rows.bc);
			// Complete coverage: each province lists exactly its own cities, 39 in all.
			const listed = Object.values(catalog).map((cities, index) => {
				const row = defined(list.querySelectorAll('dd')[index], `the row for province ${index}`);
				for (const entry of cities) {
					const city = typeof entry === 'string' ? entry : entry[locale === 'fr' ? 1 : 0];
					expect(row.textContent).toContain(city);
				}
				return cities.length;
			});
			expect(listed).toEqual([2, 9, 1, 12, 15]);
			expect(list.querySelectorAll('dd')).toHaveLength(5);
			expect(list.textContent).not.toMatch(/\u2014/u);

			await fireEvent.click(toggle);
			await waitFor(() => expect(details.open).toBe(false));
			expect(label(details)).toBe(copy.more);
		});

		it('is a native disclosure beside the sentence, never inside it', () => {
			const { container, details } = mount();
			const sentence = intro(container);
			expect(sentence.tagName).toBe('P');
			expect(sentence.querySelector('a, button, summary, details, [tabindex]')).toBeNull();
			expect(sentence.nextElementSibling).toBe(details);
			// The summary is the first child, so the browser gives it the button role and the state.
			expect(details.firstElementChild?.tagName).toBe('SUMMARY');
			expect(container.querySelector('[aria-expanded], [role="button"], button')).toBeNull();
			// The visible words open the accessible name; the rest says what there is more of.
			const toggle = details.querySelector('summary')!;
			expect([...toggle.querySelectorAll('[data-when]')].map((word) => word.textContent)).toEqual([
				copy.more,
				copy.less,
			]);
			expect(toggle.lastElementChild).toHaveClass('sr-only');
			expect(toggle.lastElementChild?.textContent).toBe(overviewCopy[locale].seeAbout);
		});
	});
}

describe('a long catalog without provinces', () => {
	const cities = ['Ottawa', 'Montréal', 'Toronto', 'Gatineau', 'Halifax', 'Calgary', 'Victoria'];

	it('counts the cities and lists them all, ungrouped', () => {
		const { container } = render(OverviewIntro, {
			props: { locale: 'en', cities: [...cities, 'Ottawa'] },
		});
		expect(intro(container)).toHaveTextContent(
			`${words.en.lead} It covers 7 cities today, and more cities are coming. ${words.en.close}`,
			{ normalizeWhitespace: false },
		);
		const details = disclosure(container)!;
		expect(details.open).toBe(false);
		expect(details.querySelector('dl')).toBeNull();
		expect(details.querySelector('p')).toHaveTextContent(
			'Calgary, Gatineau, Halifax, Montréal, Ottawa, Toronto, and Victoria',
			{ normalizeWhitespace: false },
		);
	});

	it('does the same in French', () => {
		const { container } = render(OverviewIntro, { props: { locale: 'fr', cities } });
		expect(intro(container)).toHaveTextContent(
			'Il couvre 7 villes aujourd’hui, et d’autres villes suivront.',
		);
		expect(disclosure(container)!.querySelector('p')).toHaveTextContent(
			'Calgary, Gatineau, Halifax, Montréal, Ottawa, Toronto et Victoria',
		);
	});

	it('leaves the province count out when a city sits outside every province', () => {
		const cityGroups = groupCityChoices(
			[
				...places('en').slice(0, 6),
				{
					city: 'Whitehorse',
					operator: 'Whitehorse Transit',
					geocode_context: 'Whitehorse, Yukon',
				},
				{ city: 'Elsewhere', operator: 'Far Transit', geocode_context: null },
			],
			'en',
		);
		const { container } = render(OverviewIntro, { props: { locale: 'en', cityGroups } });
		expect(intro(container)).toHaveTextContent('It covers 8 cities today, and more cities');
		expect(
			[...disclosure(container)!.querySelectorAll('dt')].map((term) => term.textContent),
		).toEqual(['Alberta:', 'British Columbia:', 'Yukon:', 'Other:']);
	});
});

it('words one province and one city in the singular', () => {
	expect(overviewCopy.en.covered(7, 1)).toBe('7 cities in 1 province');
	expect(overviewCopy.fr.covered(7, 1)).toBe('7 villes dans 1 province');
	expect(overviewCopy.fr.covered(39, 5)).toBe('39 villes dans 5 provinces');
	expect(overviewCopy.en.covered(39, null)).toBe('39 cities');
});

it('threads the grouped catalog through the Overview', async () => {
	const answer = <T>(value: T) => Promise.resolve({ kind: 'answer' as const, answer: value });
	const all = places('fr');
	const { container } = render(Overview, {
		props: {
			city: 'Montréal',
			locale: 'fr',
			provider: 'fixture-network',
			href: 'https://transit.test/?provider=fixture-network&recordFrom=2026-11-08&recordTo=2026-11-14',
			cities: all.map(({ city }) => city),
			cityGroups: groupCityChoices(all, 'fr'),
			record: {
				period,
				previous: previousPeriod(period),
				punctuality: answer(measure()),
				baseline: answer(measure()),
				delivery: answer(delivered),
				lines: answer(ranking),
				stops: answer({ ...ranking, kind: 'stop' as const }),
			},
		},
	});
	const content = container.querySelector('[data-slot="screen-content"]')!;
	expect(intro(container)).toHaveTextContent(words.fr.counted);
	expect([...content.children].slice(0, 4).map((child) => child.getAttribute('data-slot'))).toEqual(
		[null, 'covered-cities', 'map-entry', 'screen-answer'],
	);
	expect(screen.getByText(words.fr.more)).toBeInTheDocument();
});
