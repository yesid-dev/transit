/**
 * An agency's name with the French form its city declares after "de" (the source line of its
 * download licence). The subject form comes from that declared form; a city that declares none
 * keeps its bare name.
 */
export type AgencyName = { name: string; frenchOf?: string | null };

/** An English possessive of a proper name: "Example Transit’s". */
export function possessive(name: string) {
	return `${name}’s`;
}

/** The agency of the city a page shows, or null before the city is known. */
export function cityAgency(
	provider:
		| {
				labels: { en: { operator: string } };
				download_licence?: { source?: { fr: string } } | null;
		  }
		| null
		| undefined,
): AgencyName | null {
	return provider ? agencyName(provider.labels.en.operator, provider) : null;
}

export function agencyName(
	name: string,
	provider?: { download_licence?: { source?: { fr: string } } | null } | null,
): AgencyName {
	return { name, frenchOf: provider?.download_licence?.source?.fr ?? null };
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
 * The agency in a French sentence, from the form its city declares after "de": as its subject
 * ("la …" for a declared "de la …"), after "de", after "par" and "avec", and capitalized to start
 * a sentence.
 */
export function frenchAgency({ name, frenchOf }: AgencyName) {
	const declared = frenchOf?.trim();
	const rule = declared && frenchContractions.find(([pattern]) => pattern.test(declared));
	// Without a declared form, only French elision applies; no article is guessed.
	const subject = rule ? declared.replace(rule[0], rule[1]) : name;
	const of = rule
		? declared
		: /^[aeiouyhàâäéèêëîïôöùûüœ]/iu.test(name)
			? `d’${name}`
			: `de ${name}`;
	return {
		subject,
		of,
		by: `par ${subject}`,
		with: `avec ${subject}`,
		start: subject.charAt(0).toLocaleUpperCase('fr') + subject.slice(1),
	};
}
