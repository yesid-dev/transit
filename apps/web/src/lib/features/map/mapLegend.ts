import type { Locale } from '#lib/i18n/index.ts';
import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
import { STATUS_CODES } from '#lib/schemas/types.ts';
import type { StatusCode } from '#lib/schemas/index.ts';
import type { RecordMapLayer } from '#lib/site/mapFrame.ts';
import { copy, recordLayerTitles } from './map.copy';
import { mapStatusLabel } from './mapStatusLabels';

/** What the vehicle markers are coloured by; the legend explains only that. */
export type LegendColourBy = 'status' | 'occupancy';

export interface MapLegendModel {
	rows: readonly { code: StatusCode; label: string }[];
	note: string | null;
}

/**
 * What the map legend takes from data: the vehicle statuses in legend order, and the note shown
 * while the map is coloured by crowding. The legend draws its own headings and symbols.
 */
export function mapLegend(
	locale: Locale,
	{ colourBy }: { colourBy: LegendColourBy },
): MapLegendModel {
	return {
		rows: STATUS_CODES.map((code) => ({ code, label: mapStatusLabel(locale, code) })),
		note: colourBy === 'occupancy' ? copy[locale].legend.zoomCrowdingBadges : null,
	};
}

export function railLegendName(
	locale: Locale,
	provider: Parameters<typeof lineIsScheduleOnly>[0],
	routes: readonly { id: string; type?: number | null }[],
): string | undefined {
	const types = new Set(
		routes
			.filter(({ id, type }) => lineIsScheduleOnly(provider, id, type ?? null))
			.map(({ type }) => type),
	);
	if (types.size !== 1) return undefined;
	switch (types.values().next().value) {
		case 0:
			return locale === 'fr' ? 'train léger' : 'light rail';
		case 1:
			return 'métro';
		case 2:
			return 'train';
		default:
			return undefined;
	}
}

/**
 * What each Record layer colours, in one line: the legend's title and the line under the layer
 * choice, so each layer explains what it measures where the rider picks it.
 */
export function recordLayerTitle(layer: Exclude<RecordMapLayer, 'live'>, locale: Locale): string {
	return recordLayerTitles[locale][layer];
}
