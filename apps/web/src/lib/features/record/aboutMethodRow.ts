import type { AboutFiguresField, AboutFiguresLink } from '@yesid/ui/reporting';
import type { Locale } from '#lib/i18n/index.ts';
import { overviewCopy } from '../home/overviewRecord.copy.ts';

/** Appends `#about-transit` to a `/metrics` href while preserving any query string. */
export function aboutTransitHref(methodHref: string): string {
	return `${methodHref.replace(/#.*$/u, '')}#about-transit`;
}

/** The link to How we measure's About Transit card, which says how to report an error. */
export function seenAnErrorLink(href: string, locale: Locale): AboutFiguresLink {
	return { href, label: overviewCopy[locale].errorRow };
}

/**
 * The shared Method row for every AboutFigures card: links to How we measure, any screen-specific
 * method tools, and "Seen an error?" on How we measure's About Transit card.
 */
export function aboutMethodField(
	methodHref: string,
	locale: Locale,
	extraLinks: readonly AboutFiguresLink[] = [],
): AboutFiguresField {
	const copy = overviewCopy[locale];
	return {
		key: 'method',
		label: copy.methodRow,
		text: null,
		links: [
			{ href: methodHref, label: copy.method },
			...extraLinks,
			seenAnErrorLink(aboutTransitHref(methodHref), locale),
		],
	};
}
