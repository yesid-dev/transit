/**
 * The product's name as visitors read it. It is the site's address, so it stays in lower case, also
 * where it opens a sentence. Pages, titles, citations, legal text and share cards all take it from
 * here. Only the header shows another form, `headerName`.
 *
 * Keep this module plain TypeScript, with no SvelteKit or Svelte import: Playwright specs, the
 * share-card generator and the Engine's warm-up script load it outside the app.
 */
export const PRODUCT_NAME = 'transitstats.ca';

/** What the first site was called. Its method pages stay online as an archive. */
export const FIRST_SITE_NAME = 'Transit';

/** The forms of the name that surfaces need beside running text. */
export const DEPLOYMENT_IDENTITY = {
	name: PRODUCT_NAME,
	/** The owner's choice for the header alone. Everything else says `name`. */
	headerName: 'Transit Stats',
	/** The label under an installed app's icon, where a phone would cut the full address. */
	shortName: 'transitstats',
	/** The mark on the share cards, drawn with its last dot in orange. */
	wordmark: PRODUCT_NAME,
} as const;
