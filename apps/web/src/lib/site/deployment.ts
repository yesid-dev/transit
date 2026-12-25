/**
 * The product's name as visitors read it. It is the site's address, so it stays in lower case, also
 * where it opens a sentence. Pages, titles, citations, legal text and share cards all take it from
 * here. Only the header shows another form, `headerMark`.
 *
 * Keep this module plain TypeScript, with no SvelteKit or Svelte import: Playwright specs, the
 * share-card generator and the Engine's warm-up script load it outside the app.
 */
export const PRODUCT_NAME = 'transitstats.ca';

/** What the first site was called. Its method pages stay online as an archive. */
export const FIRST_SITE_NAME = 'Transit';

/** This site's code. The visitor counter recognizes the address and counts a click on it. */
export const REPOSITORY_URL = 'https://github.com/yesid-dev/transit';

/** The forms of the name that surfaces need beside running text. */
export const DEPLOYMENT_IDENTITY = {
	name: PRODUCT_NAME,
	/** The owner's choice for the header alone, drawn with an orange dot between the two words. */
	headerMark: 'Transit.Stats',
	/** What the header's mark says to a screen reader: the dot is only drawn. */
	headerName: 'Transit Stats',
	/** The label under an installed app's icon, where a phone would cut the full address. */
	shortName: 'transitstats',
	/** The name drawn as a mark, on its own: its dot is orange (markAroundDot). */
	wordmark: PRODUCT_NAME,
} as const;

/** A mark cut at its last dot, the one drawn in orange. A mark without a dot gets one at its end. */
export function markAroundDot(mark: string): [before: string, after: string] {
	const dot = mark.includes('.') ? mark.lastIndexOf('.') : mark.length;
	return [mark.slice(0, dot), mark.slice(dot + 1)];
}
