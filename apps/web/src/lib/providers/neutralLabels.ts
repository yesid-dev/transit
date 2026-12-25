/**
 * Networks whose data terms forbid presenting their data in a way that discredits them.
 * For these networks, rankings and related surfaces use neutral, factual labels while
 * keeping the same data, sort order and figures.
 *
 * Kept here instead of in apps/db/config/providers/*.yaml so changing label policy
 * never invalidates saved provider answers.
 */
export const NEUTRAL_LABEL_PROVIDERS: ReadonlySet<string> = new Set(['sto', 'rtl']);

export function usesNeutralLabels(providerId: string | null | undefined): boolean {
	return typeof providerId === 'string' && NEUTRAL_LABEL_PROVIDERS.has(providerId);
}
