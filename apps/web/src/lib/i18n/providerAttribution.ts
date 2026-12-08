import { defineCopy, type Locale } from './copy';
import type { PublicCity } from '#lib/schemas/providers.ts';
import { frenchSpacing } from '#lib/site/format/french.ts';

export const providerAttributionCopy = defineCopy({
	fr: {
		stm: 'Contient des données de la Société de transport de Montréal mises à disposition selon la licence CC BY 4.0.',
		octranspo:
			'Contient de l’information visée par la Licence du gouvernement ouvert – Ville d’Ottawa.',
	},
	en: {
		stm: 'Contains STM data made available under CC BY 4.0.',
		octranspo: 'Contains information licensed under the Open Government Licence – City of Ottawa.',
	},
});

export function providerAttribution(provider: string, published: string, locale: Locale): string {
	if (locale === 'fr' && Object.hasOwn(providerAttributionCopy.fr, provider)) {
		return providerAttributionCopy.fr[provider as keyof typeof providerAttributionCopy.fr];
	}
	return published;
}

export function datedProviderAttribution(
	provider: PublicCity | null | undefined,
	locale: Locale,
	sourceDate?: string | null,
): string | null {
	const licence = provider?.download_licence;
	if (!licence?.source_date_required) return null;
	return licence.attribution[locale].replace(
		'{source_date}',
		sourceDate ?? (locale === 'fr' ? 'inconnue' : 'unknown'),
	);
}

export function providerSourceAttribution(
	provider: PublicCity | null | undefined,
	locale: Locale,
	sourceDate?: string | null,
	fallback?: { provider: string; attribution: string },
): string | null {
	const published = provider?.attribution ?? fallback?.attribution;
	const id = provider?.id ?? fallback?.provider;
	const credit =
		datedProviderAttribution(provider, locale, sourceDate) ??
		provider?.download_licence?.attribution[locale] ??
		(id && published ? providerAttribution(id, published, locale) : null);
	return credit && locale === 'fr' ? frenchSpacing(credit) : credit;
}
