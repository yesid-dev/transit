import networks from './neutralWordingNetworks.json' with { type: 'json' };

/**
 * Networks whose data terms forbid presenting their data in a way that discredits them
 * (`licence.neutral_wording_required` in their declaration; a test keeps the list equal).
 * Their rankings and related surfaces use neutral, factual labels, with the same data, order
 * and figures.
 */
export const NEUTRAL_LABEL_PROVIDERS: ReadonlySet<string> = new Set(networks);

export function usesNeutralLabels(providerId: string | null | undefined): boolean {
	return typeof providerId === 'string' && NEUTRAL_LABEL_PROVIDERS.has(providerId);
}
