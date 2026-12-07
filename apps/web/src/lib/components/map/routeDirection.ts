import { formatTransitName } from '#lib/site/transitDisplay.ts';
import type { NameSeparators } from '#lib/schemas/providers.ts';
import type { Locale } from '#lib/i18n/index.ts';
import type { RouteDirection, RouteFile, RouteStop } from '#lib/schemas/index.ts';

const CARDINAL_HEADSIGN_LABELS = new Map([
	['east', { en: 'East', fr: 'Est' }],
	['est', { en: 'East', fr: 'Est' }],
	['west', { en: 'West', fr: 'Ouest' }],
	['ouest', { en: 'West', fr: 'Ouest' }],
	['north', { en: 'North', fr: 'Nord' }],
	['nord', { en: 'North', fr: 'Nord' }],
	['south', { en: 'South', fr: 'Sud' }],
	['sud', { en: 'South', fr: 'Sud' }],
]);

const TOWARD: Record<Locale, string> = { fr: 'vers', en: 'toward' };

export interface RouteDirectionVariant {
	readonly key: string;
	readonly featureId: string;
	readonly dir: number;
	readonly headsign: string | null;
	readonly label: string;
	readonly terminalLabel: string | null;
	readonly firstStop: RouteStop | null;
	readonly lastStop: RouteStop | null;
	readonly stops: readonly RouteStop[];
	readonly direction: RouteDirection;
	readonly labelInferred: boolean;
}

function orderedStops(direction: RouteDirection): RouteStop[] {
	return [...(direction.stops ?? [])].sort((a, b) => a.seq - b.seq);
}

function cleanName(value: string | null | undefined): string {
	return (value ?? '').trim().replace(/\s+/g, ' ');
}

function stopName(stop: RouteStop | null): string | null {
	const name = cleanName(stop?.name);
	return name || stop?.id || null;
}

function normalizeHeadsign(value: string | null | undefined): string {
	return cleanName(value).toLowerCase();
}

function keyToken(value: string | number | null | undefined): string {
	const raw = String(value ?? '')
		.trim()
		.toLowerCase();
	return encodeURIComponent(raw.replace(/\s+/g, '-'));
}

function baseVariantKey(
	routeId: string,
	direction: RouteDirection,
	stops: readonly RouteStop[],
): string {
	const first = stops[0] ?? null;
	const last = stops.at(-1) ?? null;
	return [
		routeId,
		direction.dir,
		direction.headsign ?? '',
		first?.id ?? '',
		last?.id ?? '',
		stops.length,
	]
		.map(keyToken)
		.join(':');
}

export function routeDirectionVariants(
	route: RouteFile,
	locale: Locale = 'en',
	nameSeparators?: NameSeparators,
): RouteDirectionVariant[] {
	const directions = route.directions ?? [];
	const dirCounts = new Map<number, number>();
	for (const direction of directions) {
		dirCounts.set(direction.dir, (dirCounts.get(direction.dir) ?? 0) + 1);
	}

	const baseCounts = new Map<string, number>();
	const bases = directions.map((direction) =>
		baseVariantKey(route.id, direction, orderedStops(direction)),
	);
	for (const base of bases) baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);

	return directions.map((direction, index) => {
		const stops = orderedStops(direction);
		const base = baseVariantKey(route.id, direction, stops);
		const key = (baseCounts.get(base) ?? 0) > 1 ? `${base}:${index}` : base;
		const firstStop = stops[0] ?? null;
		const lastStop = stops.at(-1) ?? null;
		const stop = stopName(lastStop);
		const source = direction.headsign ?? '';
		const cardinal = CARDINAL_HEADSIGN_LABELS.get(normalizeHeadsign(source))?.[locale];
		const name = source.trim()
			? formatTransitName(nameSeparators ? source : cleanName(source), locale, nameSeparators)
			: '';
		const headsign = cardinal ?? name;
		const terminal = stop ? `${TOWARD[locale]} ${stop}` : cardinal ? null : name || null;
		const fallback = headsign || `Direction ${direction.dir}`;
		const duplicateDir = (dirCounts.get(direction.dir) ?? 0) > 1;
		const labelInferred = !terminal && !headsign;

		return {
			key,
			featureId: duplicateDir ? key : `${route.id}:${direction.dir}`,
			dir: direction.dir,
			headsign: headsign || null,
			label: terminal ?? fallback,
			terminalLabel: terminal,
			firstStop,
			lastStop,
			stops,
			direction,
			labelInferred,
		};
	});
}
