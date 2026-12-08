import type { Locale } from '#lib/i18n/config.ts';
import type { PublicProvider } from '#lib/providers/providers.ts';
import { frenchCityOf } from './format/agency.ts';
import { providers as publishedNetworks } from '../../../static/og/manifest.json';

export const publishedNetwork = (id: string) =>
	publishedNetworks.find((provider) => provider.id === id);

/**
 * The city or network after a noun in French ("de la Région de Durham"): the catalog's form
 * when the Engine sends one, otherwise the form in the declarations bundled with this build,
 * so a title keeps its article while an older Engine is still running. Null when neither has
 * one, and the caller then uses a construction that needs no article.
 */
export function frenchCityForm(
	provider: (Pick<PublicProvider, 'id'> & Parameters<typeof frenchCityOf>[0]) | null | undefined,
) {
	const declared = frenchCityOf(provider);
	if (declared || !provider) return declared;
	return publishedNetwork(provider.id)?.labels.fr.city_of.trim() || null;
}

/** The city with the languages its agency publishes in, from the declarations of this build. */
export function withFeedLanguages<T extends { id: string }>(
	provider: T | null | undefined,
): (T & { feed_languages?: string[] }) | null {
	if (!provider) return null;
	const published = publishedNetwork(provider.id)?.feed_languages;
	return published ? { ...provider, feed_languages: published } : provider;
}

export function providerDisplayNames(
	provider: { id: string; labels: PublicProvider['labels'] } | null | undefined,
	locale: Locale,
	fallback: string,
) {
	if (!provider)
		return {
			full: fallback,
			short: fallback,
			operatorCity: fallback,
			city: fallback,
			operator: fallback,
		};
	const { id, labels } = provider;
	const label = labels[locale];
	const published = publishedNetwork(id)?.labels[locale];
	const city = label.city === id ? published?.city : label.city;
	const operator = label.operator === id ? published?.operator : label.operator;
	const short = operator ?? city ?? fallback;
	const both = city && operator && city !== operator;
	return {
		full: both ? `${city} · ${operator}` : short,
		short,
		operatorCity: both ? `${operator}, ${city}` : short,
		city: city ?? short,
		operator: operator ?? short,
	};
}
