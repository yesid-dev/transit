import type { Locale } from '#lib/i18n/index.ts';
import { lineIsScheduleOnly } from '#lib/site/providerCapabilities.ts';
import { transitTerms } from '#lib/i18n/transitTerms.copy.ts';
import { OCCUPANCY_CODES, STATUS_CODES } from '#lib/schemas/types.ts';
import type { OccupancyCode, StatusCode } from '#lib/schemas/index.ts';
import type { RecordMapLayer } from '#lib/site/mapFrame.ts';
import { copy, recordLayerTitles, type MapCopy } from './map.copy';
import { mapStatusLabel } from './mapStatusLabels';

/** What the vehicle markers are coloured by; the legend explains only that. */
export type LegendColourBy = 'status' | 'occupancy';

export type LegendMark =
	| { kind: 'status'; code: StatusCode }
	| { kind: 'occupancy'; code: OccupancyCode }
	| { kind: 'stale' }
	| { kind: 'heading' }
	| { kind: 'stop' };

export interface LegendRow {
	id: string;
	mark: LegendMark;
	label: string;
}

export interface LegendGroup {
	id: LegendColourBy | 'position' | 'symbols';
	heading: string;
	rows: readonly LegendRow[];
}

export interface MapLegendModel {
	groups: readonly LegendGroup[];
	note: string | null;
}

type LegendCopy = MapCopy['legend'];

function statusRows(locale: Locale): LegendRow[] {
	return STATUS_CODES.map((code) => ({
		id: `status-${code}`,
		mark: { kind: 'status', code },
		label: mapStatusLabel(locale, code),
	}));
}

function occupancyRows(t: LegendCopy): LegendRow[] {
	return OCCUPANCY_CODES.map((code) => ({
		id: `occupancy-${code}`,
		mark: { kind: 'occupancy', code },
		label: t.occupancy[code],
	}));
}

/**
 * The map legend as data: the colour group follows what the map is coloured by (the same rule
 * as `colourDimension` in the vehicle layer); then the "no recent position" mark; then the map
 * symbols.
 */
export function mapLegend(
	locale: Locale,
	{ colourBy }: { colourBy: LegendColourBy },
): MapLegendModel {
	const t = copy[locale].legend;
	return {
		groups: [
			colourBy === 'occupancy'
				? { id: 'occupancy', heading: t.crowdingGroup, rows: occupancyRows(t) }
				: { id: 'status', heading: t.statusGroup, rows: statusRows(locale) },
			{
				id: 'position',
				heading: t.positionGroup,
				rows: [
					{
						id: 'not-reporting',
						mark: { kind: 'stale' },
						label: transitTerms[locale].vehicle.noRecentPosition,
					},
				],
			},
			{
				id: 'symbols',
				heading: t.symbolsGroup,
				rows: [
					{ id: 'heading', mark: { kind: 'heading' }, label: t.heading },
					{ id: 'stop', mark: { kind: 'stop' }, label: t.stop },
				],
			},
		],
		note: colourBy === 'occupancy' ? t.zoomCrowdingBadges : null,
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
