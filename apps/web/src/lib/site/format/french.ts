/**
 * French elision and contraction for names Transit did not write: stop, agency and city names.
 *
 * The rule is conservative. "de" elides only before a clear vowel sound. A name that starts with
 * "h" or "y" may or may not elide (a French "h" is often silent, an English "Y" is a consonant),
 * a name that starts with an article or a "de" particle would contract or stumble after "de", and
 * a name that starts with a digit or a sign has no letter to read: for all of these the answer is
 * null, and the caller uses a construction that needs no preposition, such as "A → B".
 * A declared form, written by a French reader, always wins over this rule.
 */

/** How "de" joins a name: elided, in full, or not known without a French reader. */
export type FrenchStart = 'vowel' | 'consonant' | 'unsure';

const clearVowel = /^[aeiouàâäéèêëîïôöùûüœæ]/iu;
const unsureLetter = /^[hy]/iu;
// "De Lorimier", "Du Parc", "Des Érables", "D’Iberville": a "de" would repeat or contract.
const particle = /^(?:d(?:e|u|es)\s|d['’])/iu;
// "Le Carrefour" and "Les Galeries" contract to "du" and "des" when the article belongs to the name.
const contractingArticle = /^l(?:e|es)\s/iu;

/** A published French sentence with its colon, semicolon and guillemets held to their words. */
export function frenchSpacing(text: string): string {
	return text.replace(/ (?=[:;?!»])|(?<=«) /gu, '\u00a0');
}

export function frenchStart(name: string): FrenchStart {
	const text = name.trim();
	if (!/^\p{L}/u.test(text) || unsureLetter.test(text)) return 'unsure';
	if (particle.test(text) || contractingArticle.test(text)) return 'unsure';
	return clearVowel.test(text) ? 'vowel' : 'consonant';
}

/**
 * The name after "de": "d’Angrignon", "de Station Laurier", or "D’…" and "De …" with `capital`
 * to start a sentence. Null when the rule cannot tell; the caller then needs no preposition.
 */
export function frenchOf(name: string, capital = false): string | null {
	const text = name.trim();
	const start = frenchStart(text);
	if (start === 'unsure') return null;
	const de = capital ? 'D' : 'd';
	return start === 'vowel' ? `${de}’${text}` : `${de}e ${text}`;
}
