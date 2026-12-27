import { frenchOf as elidedOf } from './french.ts';

/**
 * An agency's name with the French form it takes after "de". The name comes from the provider
 * labels; the French form is the one the declaration writes on its download licence source
 * ("de la Société …"), since the labels declare the city's form only. Without a declared form, the subject is the bare name and only the
 * conservative elision rule of `french.ts` applies: no article is ever guessed.
 */
export type AgencyName = { name: string; frenchOf?: string | null; englishOnly?: boolean };

/** What agency grammar reads from a provider: its labels and its declared licence source. */
type ProviderVoice = {
	labels: { en: { operator: string }; fr?: { city_of?: string | null } };
	download_licence?: { source?: { fr: string } } | null;
	feed_languages?: readonly string[];
};

/** An English possessive of a proper name: "Example Transit’s". */
export function possessive(name: string) {
	return `${name}’s`;
}

/** The agency of the city a page shows, or null before the city is known. */
export function cityAgency(provider: ProviderVoice | null | undefined): AgencyName | null {
	return provider ? agencyName(provider.labels.en.operator, provider) : null;
}

/** A language tag whose primary subtag is English ("en", "en-CA"). */
function isEnglish(tag: string) {
	return tag.split('-')[0]?.toLowerCase() === 'en';
}

export function agencyName(
	name: string,
	provider?: Pick<ProviderVoice, 'download_licence' | 'feed_languages'> | null,
): AgencyName {
	const languages = provider?.feed_languages;
	return {
		name,
		frenchOf: provider?.download_licence?.source?.fr ?? null,
		// What the agency writes reaches a French page in English.
		...(languages?.length && languages.every(isEnglish) ? { englishOnly: true } : {}),
	};
}

/**
 * The city or network after a noun in French, as the catalog declares it ("de la Région de
 * Durham", "du Grand Montréal"), or null when it declares none: an Engine released before the
 * field existed omits it. Screens read it through `frenchCityForm` in `providerDisplay.ts`,
 * which then answers from the declarations bundled with the build.
 */
export function frenchCityOf(provider: Pick<ProviderVoice, 'labels'> | null | undefined) {
	return provider?.labels.fr?.city_of?.trim() || null;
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
 * sentence. `plural` is true for a declared "des …": verbs and possessives then agree with it.
 */
export function frenchAgency({ name, frenchOf }: AgencyName) {
	const declared = frenchOf?.trim();
	const rule = declared && frenchContractions.find(([pattern]) => pattern.test(declared));
	const subject = rule ? declared.replace(rule[0], rule[1]) : name;
	// Undeclared: elide only before a clear vowel; when the rule cannot tell, the full "de" is
	// kept, since an agency name inside a sentence has no preposition-free construction.
	const of = rule ? declared : (elidedOf(name) ?? `de ${name}`);
	return {
		plural: /^des /u.test(declared ?? ''),
		subject,
		of,
		by: `par ${subject}`,
		with: `avec ${subject}`,
		start: subject.charAt(0).toLocaleUpperCase('fr') + subject.slice(1),
	};
}

function operatorKey(name: string | null | undefined) {
	return (name ?? '')
		.normalize('NFKD')
		.replace(/\p{Diacritic}/gu, '')
		.trim()
		.replace(/\s+/gu, ' ')
		.toLowerCase();
}

/**
 * The line's own operating company when the timetable names one that differs from every name of
 * the network's operator (short label and declared full name), otherwise null.
 */
export function lineOperatorName(
	agency: string | null | undefined,
	networkOperators: readonly (string | null | undefined)[],
): string | null {
	const name = agency?.trim().replace(/\s+/gu, ' ');
	if (!name) return null;
	const key = operatorKey(name);
	if (networkOperators.some((operator) => operatorKey(operator) === key)) return null;
	return name;
}
