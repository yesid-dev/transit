import type { Locale } from '#lib/i18n/copy.ts';
import { agencyName, frenchAgency, type AgencyName } from './agency.ts';
import { dateRange } from './time.ts';
import { sentenceStart } from './units.ts';
import { PRODUCT_NAME } from '../deployment.ts';

/** Whose data a citation rests on: the agency and the licence it publishes under. */
export type CitationSource = {
	agency: AgencyName;
	licence?: string | null;
	publicFeedOnly?: boolean;
};

/** The source of a city's figures, from its catalog entry. */
export function citationSource(
	operator: string,
	provider:
		| {
				download_licence?: {
					name?: Record<Locale, string>;
					source?: { fr: string };
				} | null;
		  }
		| null
		| undefined,
	locale: Locale,
): CitationSource {
	return {
		agency: agencyName(operator, provider),
		licence: provider?.download_licence?.name?.[locale] ?? null,
		publicFeedOnly: Boolean(provider && provider.download_licence === null),
	};
}

/** "<Agency> open data, <licence>, computed by transitstats.ca": the source as one CSV cell. */
export function citationSourceText(
	{ agency, licence, publicFeedOnly }: CitationSource,
	locale: Locale,
) {
	if (publicFeedOnly && !licence) {
		return locale === 'fr'
			? `Flux public ${frenchAgency(agency).of}, calculs de ${PRODUCT_NAME}`
			: `${agency.name} public feed, computed by ${PRODUCT_NAME}`;
	}
	const licensed = licence ? `, ${licence}` : '';
	return locale === 'fr'
		? `Données ouvertes ${frenchAgency(agency).of}${licensed}, calculs de ${PRODUCT_NAME}`
		: `${agency.name} open data${licensed}, computed by ${PRODUCT_NAME}`;
}

/** "Source: <Agency> open data, <licence>, computed by transitstats.ca." */
export function citationSourceSentence(source: CitationSource, locale: Locale) {
	const text = citationSourceText(source, locale);
	return locale === 'fr'
		? `Source\u00a0: ${text.charAt(0).toLocaleLowerCase('fr')}${text.slice(1)}.`
		: `Source: ${text}.`;
}

/** How every citation begins: who published it and what it covers, "transitstats.ca · <subject>." */
export function citePrefix(subject: string) {
	return `${PRODUCT_NAME} · ${subject}.`;
}

/** The day a reader accessed the figures, for the citation: "Accessed 27 Nov 2026." */
export function citationAccessed(day: string, locale: Locale) {
	const date = dateRange({ from: day, to: day }, locale);
	return locale === 'fr' ? `Consulté le ${date}.` : `Accessed ${date}.`;
}

/** Dates that begin a sentence of cite text: "Du 19 au 25 nov. 2026." in French. */
export function citeDates(period: { from: string; to: string }, locale: Locale): string {
	return sentenceStart(dateRange(period, locale));
}

/**
 * The citation for a whole page, in one format on every screen: who published it, what, which
 * dates, the source and licence of the data, the day it was accessed, and where to find it at
 * those dates. `accessed` is a date key; it defaults to today (UTC).
 */
export function pageCitation(
	subject: string,
	period: { from: string; to: string } | null | undefined,
	href: string,
	locale: Locale,
	source?: CitationSource | null,
	accessed: string = new Date().toISOString().slice(0, 10),
): string {
	return [
		citePrefix(subject),
		period ? `${citeDates(period, locale)}.` : '',
		source ? citationSourceSentence(source, locale) : '',
		source ? citationAccessed(accessed, locale) : '',
		href,
	]
		.filter(Boolean)
		.join(' ');
}

/**
 * Consistent section or figure citation using the shared `transitstats.ca · <subject>.` prefix.
 */
export function recordCitation({
	subject,
	section,
	period,
	details,
	href,
	locale,
}: {
	subject: string;
	section?: string | null;
	period?: { from: string; to: string } | null;
	details?: readonly (string | null | undefined | false)[];
	href?: string | null;
	locale: Locale;
}): string {
	return [
		citePrefix(subject),
		section ? `${section}.` : '',
		period ? `${citeDates(period, locale)}.` : '',
		...(details ?? []),
		href ?? '',
	]
		.filter(Boolean)
		.join(' ');
}
