import { describe, expect, it } from 'vitest';
import { overviewCopy } from '#lib/features/home/overviewRecord.copy.ts';
import { PublicCitySchema } from '#lib/schemas/providers.ts';
import { providers as publishedNetworks } from '../../../../static/og/manifest.json';
import { frenchCityForm, withFeedLanguages } from '../providerDisplay.ts';
import { agencyName, frenchAgency, frenchCityOf } from './agency.ts';
import { frenchOf, frenchStart } from './french.ts';
import { blocksNotPublished, liveFeedNotPublishedForLines } from './gaps.ts';
import { lineSubtitle } from './routes.ts';
import { defined } from '../../../tests/defined.ts';

describe('French forms of names Transit did not write', () => {
	it.each([
		['Angrignon', 'vowel', 'd’Angrignon'],
		['Édouard-Montpetit', 'vowel', 'd’Édouard-Montpetit'],
		['Station Laurier', 'consonant', 'de Station Laurier'],
		['La Prairie', 'consonant', 'de La Prairie'],
		['l’arrêt de Louvain', 'consonant', 'de l’arrêt de Louvain'],
		// An English "Y" is a consonant and a French "h" is often silent: no guess either way.
		['Yonge-University Line', 'unsure', null],
		['Honoré-Beaugrand', 'unsure', null],
		['Hull', 'unsure', null],
		// "de" before a particle or an article that belongs to the name would stumble or contract.
		['De Lorimier / Crémazie', 'unsure', null],
		['Du Parc', 'unsure', null],
		['Des Érables', 'unsure', null],
		['D’Iberville', 'unsure', null],
		['Les Galeries', 'unsure', null],
		['Le Carrefour', 'unsure', null],
		['1re Avenue', 'unsure', null],
	] as const)('reads %s', (name, start, of) => {
		expect(frenchStart(name)).toBe(start);
		expect(frenchOf(name)).toBe(of);
	});

	it('capitalizes the preposition to start a sentence', () => {
		expect(frenchOf('Angrignon', true)).toBe('D’Angrignon');
		expect(frenchOf('Station Laurier', true)).toBe('De Station Laurier');
	});

	it('reads a line between termini with an arrow when elision cannot be told', () => {
		expect(lineSubtitle(3, ['Angrignon', 'Honoré-Beaugrand'], 'fr')).toBe(
			'D’Angrignon à Honoré-Beaugrand',
		);
		expect(lineSubtitle(3, ['Yonge-University Line', 'Finch'], 'fr')).toBe(
			'Yonge-University Line → Finch',
		);
		expect(lineSubtitle(3, ['Hull', 'Station Laurier'], 'fr')).toBe('Hull → Station Laurier');
		expect(lineSubtitle(3, ['Honoré-Beaugrand', 'Angrignon'], 'fr')).toBe(
			'Honoré-Beaugrand → Angrignon',
		);
		expect(lineSubtitle(1, ['Yonge-University Line', 'Finch'], 'fr')).toBe(
			'Métro · Yonge-University Line → Finch',
		);
		expect(lineSubtitle(1, ['Angrignon', 'Honoré-Beaugrand'], 'fr')).toBe(
			'Métro · d’Angrignon à Honoré-Beaugrand',
		);
		expect(lineSubtitle(3, ['De Lorimier / Crémazie', 'Station Papineau'], 'fr')).toBe(
			'De Lorimier / Crémazie → Station Papineau',
		);
	});

	it('elides an undeclared agency name only before a clear vowel', () => {
		expect(frenchAgency(agencyName('Example Transit')).of).toBe('d’Example Transit');
		expect(frenchAgency(agencyName('Harbour Transit')).of).toBe('de Harbour Transit');
		expect(frenchAgency(agencyName('Yellow Transit')).of).toBe('de Yellow Transit');
	});
});

describe('the declared French form of a city', () => {
	const city = (fr: Record<string, string>) =>
		PublicCitySchema.parse({
			id: 'fixture',
			labels: { en: { city: 'Durham Region', operator: 'DRT' }, fr },
			alert_links: {},
			inputs: {},
			timezone: 'America/Toronto',
			bounds: null,
			lines_without_live_data: [],
		});

	it('titles the network with the declared article', () => {
		const declared = city({
			city: 'Région de Durham',
			operator: 'DRT',
			city_of: 'de la Région de Durham',
		});
		expect(frenchCityOf(declared)).toBe('de la Région de Durham');
		expect(overviewCopy.fr.title('Région de Durham', frenchCityOf(declared))).toBe(
			'Réseau de la Région de Durham',
		);
		expect(overviewCopy.fr.title('Grand Montréal', 'du Grand Montréal')).toBe(
			'Réseau du Grand Montréal',
		);
		expect(overviewCopy.en.title('Durham Region', 'de la Région de Durham')).toBe(
			'Durham Region network',
		);
	});

	it('guesses no article before the Engine sends the declared form', () => {
		const undeclared = city({ city: 'Région de Durham', operator: 'DRT' });
		expect(frenchCityOf(undeclared)).toBeNull();
		expect(frenchCityOf(null)).toBeNull();
		expect(overviewCopy.fr.title('Région de Durham', frenchCityOf(undeclared))).toBe(
			'Réseau\u00a0: Région de Durham',
		);
		expect(overviewCopy.fr.title('Laurentides')).toBe('Réseau\u00a0: Laurentides');
	});
});

describe('the city form before the Engine sends it', () => {
	const catalogCity = (id: string, fr: { city: string; operator: string; city_of?: string }) =>
		PublicCitySchema.parse({
			id,
			labels: { en: { city: 'Somewhere', operator: 'X' }, fr },
			alert_links: {},
			inputs: {},
			timezone: 'America/Toronto',
			bounds: null,
			lines_without_live_data: [],
		});

	it('reads the form bundled with the build, and the Engine wins once it sends one', () => {
		const known = defined(publishedNetworks[0], 'a published network');
		expect(known.labels.fr.city_of).toMatch(/^(?:de |du |des |d’)/u);
		const undeclared = catalogCity(known.id, { city: known.labels.fr.city, operator: 'X' });
		expect(frenchCityOf(undeclared)).toBeNull();
		expect(frenchCityForm(undeclared)).toBe(known.labels.fr.city_of);
		expect(frenchCityForm(null)).toBeNull();
		const declared = catalogCity(known.id, {
			city: 'Ailleurs',
			operator: 'X',
			city_of: 'd’Ailleurs',
		});
		expect(frenchCityForm(declared)).toBe('d’Ailleurs');
	});
});

describe('whose gap it is', () => {
	const drt = agencyName('DRT', { download_licence: { source: { fr: 'de DRT' } } });
	const sts = agencyName('STS', { download_licence: { source: { fr: 'de la STS' } } });

	it('names the agency that does not publish blocks', () => {
		expect(blocksNotPublished(drt, 'en', 'lookup')).toBe(
			'DRT did not group its trips into blocks in its timetable for this service date. Look up a vehicle shift by vehicle number or line instead.',
		);
		expect(blocksNotPublished(sts, 'fr', 'shifts')).toBe(
			'La STS n’a pas regroupé ses trajets en blocs de service dans son horaire à cette date de service. Les quarts des véhicules sont affichés à la place.',
		);
		expect(blocksNotPublished(null, 'en', 'shifts')).toMatch(/^The agency did not group/u);
	});

	it('keeps the wording a screen used before', () => {
		expect(liveFeedNotPublishedForLines(sts, 'fr')).toBe(
			'La STS ne publie aucun flux en temps réel pour ces lignes\u00a0: elles sont présentées à part et jamais classées.',
		);
		expect(liveFeedNotPublishedForLines(null, 'en')).toBe(
			'The agency publishes no real-time feed for these lines, so they are listed apart and never ranked.',
		);
	});
});

describe('an agency that publishes its feed in English only', () => {
	const only = agencyName('Example Transit', { feed_languages: ['en'] });

	it('is said once on the French source line, and nowhere in English', () => {
		expect(overviewCopy.fr.feeds(only)).toBe(
			'Flux GTFS et GTFS-Realtime publiés par Example Transit. Example Transit publie ses noms et ses avis en anglais seulement.',
		);
		expect(overviewCopy.fr.liveFeeds(only)).toContain('en anglais seulement.');
		expect(overviewCopy.en.feeds(only)).not.toMatch(/English/u);
	});

	it.each([[['en']], [['en-CA']], [['en', 'en-US']]])('is said for %j', (feed_languages) => {
		const agency = agencyName('Example Transit', { feed_languages });
		expect(overviewCopy.fr.feeds(agency)).toMatch(/en anglais seulement/u);
	});

	it.each([
		[['fr']],
		[['fr-CA']],
		[['fr', 'en']],
		[['en', 'fr']],
		[['en', 'fr-CA']],
		[['es']],
		[['en', 'es']],
		[[]],
		[undefined],
	])('is not said for a feed published as %j', (feed_languages) => {
		const agency = agencyName('Example Transit', { feed_languages });
		expect(overviewCopy.fr.feeds(agency)).not.toMatch(/anglais/u);
	});

	it('comes from the declarations bundled with the build', () => {
		const city = (id: string) => withFeedLanguages({ id });
		expect(city('ttc')?.feed_languages).toEqual(['en']);
		expect(city('stm')?.feed_languages).toContain('fr');
		expect(city('not-a-city')?.feed_languages).toBeUndefined();
		expect(withFeedLanguages(null)).toBeNull();
	});
});
