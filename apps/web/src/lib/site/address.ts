// Plain constants with no app imports, so notices, scripts and browser specs can read them in Node.

/** The site's main address. PUBLIC_SITE_ORIGIN names it for each Worker; this is the default. */
export const DEFAULT_SITE_ORIGIN = 'https://transitstats.ca';

/**
 * Addresses the site answered on before. hooks.server.ts sends their pages to the current one.
 * Undo the move only by rolling back the Worker version, never by editing PUBLIC_SITE_ORIGIN: both
 * hosts would then be hidden from search engines.
 */
export const RETIRED_SITE_HOSTS: ReadonlySet<string> = new Set(['transit.yesid.dev']);
