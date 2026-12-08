/**
 * The controls rail cards (View, Period and each screen's choices) in their compact form: 12 px of
 * padding and 8 px between a card's label and its controls, so the rail fits a 1280x720 laptop
 * without scrolling. Targets stay 44 px and text keeps its size.
 */
export const railCardStyle =
	'padding: min(calc(var(--spacing) * 3), 12px); gap: calc(var(--spacing) * 2); --rail-card-bleed-start: min(0.5rem, 8px); --rail-card-bleed-end: min(0.375rem, 6px);';

/** The map's desktop rail cards (Period, the cuts and the legend): tighter still, so they float over the map. */
export const mapRailCardStyle =
	'padding: calc(var(--spacing) * 1.5) calc(var(--spacing) * 2); gap: calc(var(--spacing) * 1);';

/** A short label beside its box ("Line [All]"), stacking when narrow or zoomed so the box keeps full width. */
export const railChoiceRow = 'rail-choice-row';
