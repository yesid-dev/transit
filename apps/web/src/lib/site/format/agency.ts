import { publishedNetwork } from '../providerDisplay.ts';
import { frenchOf as elidedOf } from './french.ts';

/**
 * An agency's name with the French form it takes after "de". The name comes from the provider
 * labels; the French form is the one the declaration writes on its download licence source
 * ("de la Société …"), since the labels declare the city's form only. Without a declared form, the subject is the bare name and only the
 * conservative elision rule of `french.ts` applies: no article is ever guessed.
 */
export type AgencyName = { name: string; frenchOf?: string | null };

/** What agency grammar reads from a provider: its labels and its declared licence source. */
type ProviderVoice = {
	labels: { en: { operator: string }; fr?: { city_of?: string | null } };
	download_licence?: { source?: { fr: string } } | null;
};

/** An English possessive of a proper name: "Example Transit’s". */
export function possessive(name: string) {
	return `${name}’s`;
}

/** The agency of the city a page shows, or null before the city is known. */
export function cityAgency(provider: ProviderVoice | null | undefined): AgencyName | null {
	return provider ? agencyName(provider.labels.en.operator, provider) : null;
}

export function agencyName(
	name: string,
	provider?: Pick<ProviderVoice, 'download_licence'> | null,
): AgencyName {
	return { name, frenchOf: provider?.download_licence?.source?.fr ?? null };
}

/**
 * The city or network after a noun in French, as the declaration writes it ("de la Région de
 * Durham", "du Grand Montréal"). An Engine released before the field existed omits it, so the
 * copy of the public declarations bundled with this build answers next. Null only when neither
 * declares a form, and the caller then uses a construction that needs no article.
 */
export function frenchCityOf(
	provider: (Pick<ProviderVoice, 'labels'> & { id?: string }) | null | undefined,
) {
	const declared = provider?.labels.fr?.city_of?.trim();
	if (declared) return declared;
	const bundled = provider?.id ? publishedNetwork(provider.id)?.labels.fr : undefined;
	return bundled?.city_of.trim() || null;
}

const frenchContractions: [RegExp, string][] = [
	[/^de la /u, 'la '],
	[/^de l['’]/u, 'l’'],
	[/^du /u, 'le '],
	[/^des /u, 'les '],
	[/^d['’]/u, ''],
	[/^de /u, ''],
];

/**
 * The agency in a French sentence, from its declared form after "de": as its subject ("la …"
 * for a declared "de la …"), after "de", after "par" and "avec", and capitalized to start a
 * sentence.
 */
export function frenchAgency({ name, frenchOf }: AgencyName) {
	const declared = frenchOf?.trim();
	const rule = declared && frenchContractions.find(([pattern]) => pattern.test(declared));
	const subject = rule ? declared.replace(rule[0], rule[1]) : name;
	// Undeclared: elide only before a clear vowel; when the rule cannot tell, the full "de" is
	// kept, since an agency name inside a sentence has no preposition-free construction.
	const of = rule ? declared : (elidedOf(name) ?? `de ${name}`);
	return {
		subject,
		of,
		by: `par ${subject}`,
		with: `avec ${subject}`,
		start: subject.charAt(0).toLocaleUpperCase('fr') + subject.slice(1),
	};
}
