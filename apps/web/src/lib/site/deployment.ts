/**
 * The product's name as visitors read it. Pages, titles, citations, legal text and share cards all
 * take it from here, so a rename is this one line. A `// name-grammar` comment marks each sentence
 * that a new name needs reworded.
 *
 * Keep this module plain TypeScript, with no SvelteKit or Svelte import: Playwright specs, the
 * share-card generator and the Engine's warm-up script load it outside the app.
 */
export const PRODUCT_NAME = 'Transit';

/** The forms of the name that surfaces need beside running text. */
export const DEPLOYMENT_IDENTITY = {
	name: PRODUCT_NAME,
	/** The label under an installed app's icon. */
	shortName: PRODUCT_NAME,
	/** The mark on the share cards, drawn before an orange dot. */
	wordmark: PRODUCT_NAME.toLowerCase(),
} as const;
