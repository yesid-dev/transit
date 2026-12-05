import type { Locale } from '#lib/i18n/index.ts';
import { foldSearchText } from '#lib/search/normalize.ts';

/** Canadian provinces and territories, named in both languages. */
const REGIONS = [
	{ key: 'ab', en: 'Alberta', fr: 'Alberta' },
	{ key: 'bc', en: 'British Columbia', fr: 'Colombie-Britannique' },
	{ key: 'mb', en: 'Manitoba', fr: 'Manitoba' },
	{ key: 'nb', en: 'New Brunswick', fr: 'Nouveau-Brunswick' },
	{ key: 'nl', en: 'Newfoundland and Labrador', fr: 'Terre-Neuve-et-Labrador' },
	{ key: 'ns', en: 'Nova Scotia', fr: 'Nouvelle-Écosse' },
	{ key: 'nt', en: 'Northwest Territories', fr: 'Territoires du Nord-Ouest' },
	{ key: 'nu', en: 'Nunavut', fr: 'Nunavut' },
	{ key: 'on', en: 'Ontario', fr: 'Ontario' },
	{ key: 'pe', en: 'Prince Edward Island', fr: 'Île-du-Prince-Édouard' },
	{ key: 'qc', en: 'Quebec', fr: 'Québec' },
	{ key: 'sk', en: 'Saskatchewan', fr: 'Saskatchewan' },
	{ key: 'yt', en: 'Yukon', fr: 'Yukon' },
] as const;
type Region = (typeof REGIONS)[number];

/** From this many cities, the header offers a searchable list instead of a native select. */
export const CITY_SEARCH_FROM = 7;

const OTHER = { key: 'other', en: 'Other', fr: 'Autres' } as const;

const REGION_BY_NAME = new Map<string, Region>(
	REGIONS.flatMap((region) => [
		[foldSearchText(region.en), region],
		[foldSearchText(region.fr), region],
	]),
);

/** The province or territory named last in a declared geocode context ("City, Province"). */
export function regionOf(geocodeContext: string | null | undefined): Region | undefined {
	const last = geocodeContext?.split(',').at(-1);
	return last ? REGION_BY_NAME.get(foldSearchText(last)) : undefined;
}

export interface CityChoiceInput {
	readonly id: string;
	readonly city: string;
	readonly operator: string;
	readonly href: string;
	readonly geocode_context?: string | null;
}

export interface CityChoice extends CityChoiceInput {
	/** Folded words the search matches: city, operator and province in both languages. */
	readonly words: string;
}

export interface CityGroup {
	readonly key: string;
	readonly name: string;
	readonly choices: readonly CityChoice[];
}

/** Cities grouped under their province, provinces in alphabetical order and "Other" last. */
export function groupCityChoices(inputs: readonly CityChoiceInput[], locale: Locale): CityGroup[] {
	const collator = new Intl.Collator(locale, { sensitivity: 'base' });
	const groups = new Map<string, { name: string; choices: CityChoice[] }>();
	for (const input of inputs) {
		const region = regionOf(input.geocode_context) ?? OTHER;
		const words = foldSearchText(
			[input.city, input.operator, region.en, region.fr, input.geocode_context].join(' '),
		);
		const group = groups.get(region.key) ?? { name: region[locale], choices: [] };
		group.choices.push({ ...input, words });
		groups.set(region.key, group);
	}
	return [...groups.entries()]
		.map(([key, { name, choices }]) => ({
			key,
			name,
			choices: choices.sort(
				(left, right) =>
					collator.compare(left.city, right.city) ||
					collator.compare(left.operator, right.operator),
			),
		}))
		.sort((left, right) =>
			left.key === OTHER.key
				? 1
				: right.key === OTHER.key
					? -1
					: collator.compare(left.name, right.name),
		);
}

/** Keep the choices whose words contain every word of the query, ignoring case and accents. */
export function filterCityGroups(groups: readonly CityGroup[], query: string): CityGroup[] {
	const terms = foldSearchText(query).split(' ').filter(Boolean);
	if (!terms.length) return [...groups];
	return groups.flatMap((group) => {
		const choices = group.choices.filter((choice) =>
			terms.every((term) => choice.words.includes(term)),
		);
		return choices.length ? [{ ...group, choices }] : [];
	});
}

export const cityCount = (groups: readonly CityGroup[]) =>
	groups.reduce((total, group) => total + group.choices.length, 0);
