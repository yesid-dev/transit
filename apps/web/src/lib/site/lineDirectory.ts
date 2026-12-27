import { lineName, lineOperatorName, lineSubtitle, riderHeadsign } from '#lib/site/presenter.ts';
import type { LinePattern } from './linePatterns.ts';
import type { Locale } from '#lib/i18n/copy.ts';
import { formatTransitName, stopDisplayName } from './transitDisplay.ts';
import type { NameSeparators } from '#lib/schemas/providers.ts';
import type { RouteIndexEntry } from '#lib/schemas/routes_index.ts';

export interface LineName {
	readonly number: string | null;
	readonly name: string | null;
	readonly label: string;
	readonly spoken: string;
}
export interface LineDirectory {
	readonly nameSeparators?: NameSeparators;
	spoken(label: string): string;
	name(id: string, publishedName?: string | null): LineName;
	number(id: string): string;
	/** GTFS route_type from the routes index; null when the line is not in it. */
	type(id: string): number | null;
	/** The line's own operating company when it differs from the network's operator, else null. */
	operator(id: string): string | null;
	/** Mode and endpoints without the operating company. */
	subtitle(id: string): string | undefined;
	/** Operating company (when distinct from the network's operator), followed by mode and endpoints. */
	detail(id: string): string | undefined;
	headsign(id: string | null | undefined, name: string | null | undefined): string | undefined;
}

export function createLineDirectory(
	routes: readonly (Pick<RouteIndexEntry, 'id' | 'short'> & Partial<RouteIndexEntry>)[] | null,
	copy: {
		line: (id: string) => string;
		locale?: Locale;
		nameSeparators?: NameSeparators;
		patterns?: Record<string, LinePattern>;
		networkOperators?: readonly (string | null | undefined)[];
	},
): LineDirectory {
	const index = new Map((routes ?? []).map((route) => [route.id, route]));
	const spoken = (label: string) => copy.line(label);
	const operator = (id: string) =>
		lineOperatorName(index.get(id)?.agency, copy.networkOperators ?? []);
	const endsFor = (id: string) =>
		copy.patterns && Object.hasOwn(copy.patterns, id) ? copy.patterns[id]?.ends : undefined;
	return {
		spoken,
		nameSeparators: copy.nameSeparators,
		number: (id) => index.get(id)?.short || id,
		type: (id) => index.get(id)?.type ?? null,
		operator,
		subtitle: (id) =>
			lineSubtitle(
				index.get(id)?.type ?? null,
				endsFor(id),
				copy.locale ?? 'en',
				copy.nameSeparators,
			),
		detail: (id) =>
			lineSubtitle(
				index.get(id)?.type ?? null,
				endsFor(id),
				copy.locale ?? 'en',
				copy.nameSeparators,
				operator(id),
			),
		headsign: (id, name) =>
			riderHeadsign(
				name,
				id && copy.patterns && Object.hasOwn(copy.patterns, id) ? copy.patterns[id] : undefined,
			),
		name(id, publishedName) {
			const route = index.get(id);
			const name = publishedName?.trim() || route?.long;
			return lineName(
				route?.short,
				// A name the agency writes in capitals reads in title case, as stop names do.
				name && stopDisplayName(formatTransitName(name, copy.locale ?? 'en', copy.nameSeparators)),
				() => copy.line(id),
				spoken,
			);
		},
	};
}
