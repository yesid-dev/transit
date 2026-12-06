import { intl, type Locale } from '#lib/i18n/copy.ts';

/**
 * Natural comparator for line labels and transit identifiers: numbers sort numerically
 * ("2" before "10"), letters keep locale order, and case/accent differences tie.
 */
export function compareLineLabels(locale: Locale): (a: string, b: string) => number {
	return intl.collator(locale, { numeric: true, sensitivity: 'base' }).compare;
}

/** Return unique line labels in natural order without mutating the input. */
export function uniqueLineLabels(labels: readonly string[], locale: Locale): string[] {
	return [...new Set(labels)].sort(compareLineLabels(locale));
}
