import { roadmapTitle } from '#lib/features/roadmap/roadmap.copy.ts';
import { usesNeutralLabels } from '#lib/providers/neutralLabels.ts';

export interface BilingualLabel {
	readonly en: string;
	readonly fr: string;
}

export interface SurfaceNavItem {
	readonly key: 'map' | 'lines' | 'stops' | 'network';
	readonly href: string;
	readonly label: BilingualLabel;
	readonly description: BilingualLabel;
	readonly activePrefixes: readonly string[];
}

export interface ExternalNavLink {
	readonly href: BilingualLabel;
	readonly label: BilingualLabel;
}

export interface SecondaryNavLink {
	readonly href: string;
	readonly label: BilingualLabel;
}

export interface AuditNavItem {
	readonly key: 'metrics' | 'status' | 'hotspots' | 'receipt' | 'repeatOffenders' | 'alerts';
	readonly href: string;
	readonly label: BilingualLabel;
	readonly activePrefixes: readonly string[];
}

export type NavGroupKey = 'now' | 'explore' | 'reports' | 'about';
export interface NavItem {
	readonly key:
		| 'overview'
		| 'map'
		| 'network'
		| 'lines'
		| 'stops'
		| 'vehicles'
		| 'blocks'
		| 'hotspots'
		| 'repeatOffenders'
		| 'receipt'
		| 'scheduleChanges'
		| 'fleetSupply'
		| 'alerts'
		| 'metrics'
		| 'status'
		| 'download';
	readonly group: NavGroupKey;
	readonly href: string;
	readonly label: BilingualLabel;
	readonly barLabel?: BilingualLabel;
	readonly activePrefixes: readonly string[];
	readonly exact?: boolean;
	readonly requires?: 'alerts';
}
export const NAV_GROUPS: readonly { readonly key: NavGroupKey; readonly label: BilingualLabel }[] =
	[
		{ key: 'now', label: { en: 'Now', fr: 'Maintenant' } },
		{ key: 'explore', label: { en: 'Explore', fr: 'Explorer' } },
		{ key: 'reports', label: { en: 'Rankings and reports', fr: 'Classements et rapports' } },
		{ key: 'about', label: { en: 'About the data', fr: 'À propos des données' } },
	];
export const NAV_ITEMS: readonly NavItem[] = [
	{
		key: 'overview',
		group: 'now',
		href: '/',
		label: { en: 'Overview', fr: 'Aperçu' },
		barLabel: { en: 'Overview', fr: 'Aperçu' },
		activePrefixes: ['/'],
		exact: true,
	},
	{
		key: 'map',
		group: 'now',
		href: '/map',
		label: { en: 'Live map', fr: 'Carte en direct' },
		barLabel: { en: 'Map', fr: 'Carte' },
		activePrefixes: ['/map'],
	},
	{
		key: 'network',
		group: 'now',
		href: '/network',
		label: { en: 'Network health', fr: 'Santé du réseau' },
		activePrefixes: ['/network'],
	},
	{
		key: 'lines',
		group: 'explore',
		href: '/lines',
		label: { en: 'Lines', fr: 'Lignes' },
		barLabel: { en: 'Lines', fr: 'Lignes' },
		activePrefixes: ['/lines'],
	},
	{
		key: 'stops',
		group: 'explore',
		href: '/stops',
		label: { en: 'Stops', fr: 'Arrêts' },
		barLabel: { en: 'Stops', fr: 'Arrêts' },
		activePrefixes: ['/stops', '/stop/'],
	},
	{
		key: 'vehicles',
		group: 'explore',
		href: '/vehicles',
		label: { en: 'Vehicles', fr: 'Véhicules' },
		activePrefixes: ['/vehicles', '/vehicle/'],
	},
	{
		key: 'blocks',
		group: 'explore',
		href: '/blocks',
		label: { en: 'Blocks', fr: 'Blocs' },
		activePrefixes: ['/blocks'],
	},
	{
		key: 'hotspots',
		group: 'reports',
		href: '/rankings',
		label: { en: 'Worst lines and stops', fr: 'Pires lignes et arrêts' },
		activePrefixes: ['/rankings'],
	},
	{
		key: 'repeatOffenders',
		group: 'reports',
		href: '/rankings?kind=departure',
		label: { en: 'Worst trips and vehicles', fr: 'Pires trajets et véhicules' },
		activePrefixes: ['/rankings?kind=departure'],
	},
	{
		key: 'receipt',
		group: 'reports',
		href: '/receipt',
		label: { en: 'Daily report', fr: 'Rapport quotidien' },
		activePrefixes: ['/receipt'],
	},
	{
		key: 'scheduleChanges',
		group: 'reports',
		href: '/schedule-changes',
		label: { en: 'Schedule changes', fr: 'Changements d’horaire' },
		activePrefixes: ['/schedule-changes'],
	},
	{
		key: 'fleetSupply',
		group: 'reports',
		href: '/fleet-supply',
		label: { en: 'Fleet supply', fr: 'Offre de véhicules' },
		activePrefixes: ['/fleet-supply'],
	},
	{
		key: 'alerts',
		group: 'reports',
		href: '/alerts',
		label: { en: 'Service alerts', fr: 'Avis de service' },
		activePrefixes: ['/alerts'],
		requires: 'alerts',
	},
	{
		key: 'metrics',
		group: 'about',
		href: '/metrics',
		label: { en: 'How we measure', fr: 'Comment on mesure' },
		activePrefixes: ['/metrics'],
	},
	{
		key: 'status',
		group: 'about',
		href: '/status',
		label: { en: 'Data health', fr: 'Santé des données' },
		activePrefixes: ['/status'],
	},
	{
		key: 'download',
		group: 'about',
		href: '/download',
		label: { en: 'Download the data', fr: 'Télécharger les données' },
		activePrefixes: ['/download'],
	},
];
export const NEUTRAL_NAV_LABELS: Partial<Record<NavItem['key'], BilingualLabel>> = {
	hotspots: { en: 'Line and stop rankings', fr: 'Classement des lignes et arrêts' },
	repeatOffenders: { en: 'Trip and vehicle rankings', fr: 'Classement des trajets et véhicules' },
};
/** The menu's names: its « Classements et rapports » heading already says these are rankings. */
const NEUTRAL_MENU_LABELS: Partial<Record<NavItem['key'], BilingualLabel>> = {
	hotspots: { en: 'Line and stop rankings', fr: 'Lignes et arrêts' },
	repeatOffenders: { en: 'Trip and vehicle rankings', fr: 'Trajets et véhicules' },
};

export function navItemLabel(
	item: Pick<NavItem, 'key' | 'label'>,
	providerId?: string | null,
): BilingualLabel {
	return usesNeutralLabels(providerId) ? (NEUTRAL_NAV_LABELS[item.key] ?? item.label) : item.label;
}

/** The name an item shows in the menu, which can be shorter than its full name. */
export function menuItemLabel(
	item: Pick<NavItem, 'key' | 'label'>,
	providerId?: string | null,
): BilingualLabel {
	return usesNeutralLabels(providerId) ? (NEUTRAL_MENU_LABELS[item.key] ?? item.label) : item.label;
}

/** Hides an item only when its capability is known to be false. */
export function visibleNav(capabilities: {
	readonly alerts: boolean | null;
	readonly providerId?: string | null;
}): readonly NavItem[] {
	const items = NAV_ITEMS.filter(
		(item) => item.requires !== 'alerts' || capabilities.alerts !== false,
	);
	if (!usesNeutralLabels(capabilities.providerId)) return items;
	return items.map((item) => {
		const label = NEUTRAL_NAV_LABELS[item.key];
		return label ? { ...item, label } : item;
	});
}

export const FRAME_MENU = NAV_ITEMS;

const surfaceDescriptions = {
	map: { en: 'live network', fr: 'réseau en direct' },
	lines: { en: 'routes and directions', fr: 'itinéraires et directions' },
	stops: { en: 'departures and schedules', fr: 'départs et horaires' },
	network: { en: 'reliability and health', fr: 'fiabilité et santé' },
};
export const SURFACE_NAV: readonly SurfaceNavItem[] = (
	['map', 'lines', 'stops', 'network'] as const
).map((key) => ({
	...NAV_ITEMS.find((item) => item.key === key)!,
	key,
	description: surfaceDescriptions[key],
}));

export const YESID_HOUSE_LINK: ExternalNavLink = {
	href: { en: 'https://yesid.dev', fr: 'https://yesid.dev/fr' },
	label: { en: 'About Yesid', fr: 'À propos de Yesid' },
};

export const AUDIT_NAV: readonly AuditNavItem[] = (
	['metrics', 'status', 'hotspots', 'receipt', 'repeatOffenders', 'alerts'] as const
).map((key) => ({ ...NAV_ITEMS.find((item) => item.key === key)!, key }));

export const FOOTER_INFO_NAV: readonly SecondaryNavLink[] = [
	{
		href: '/privacy',
		label: { en: 'Privacy', fr: 'Confidentialité' },
	},
	{
		href: '/terms',
		label: { en: 'Terms', fr: 'Conditions d’utilisation' },
	},
	{
		href: '/accessibility',
		label: { en: 'Accessibility', fr: 'Accessibilité' },
	},
	{ href: '/roadmap', label: roadmapTitle },
] as const;

export const SECONDARY_NAV: readonly SecondaryNavLink[] = [...AUDIT_NAV, ...FOOTER_INFO_NAV].map(
	(item) => ({
		href: item.href,
		label: item.label,
	}),
);

export function isSurfaceActive(
	item: { readonly activePrefixes: readonly string[]; readonly exact?: boolean },
	currentPath: string,
	searchParams?: URLSearchParams,
): boolean {
	const [pathOnly, embeddedQuery] = currentPath.includes('?')
		? currentPath.split('?', 2)
		: [currentPath, undefined];
	const params = searchParams ?? (embeddedQuery ? new URLSearchParams(embeddedQuery) : undefined);
	if (item.exact) return item.activePrefixes.includes(pathOnly);
	const rankingKind = params?.get('kind');
	const isDepartureOrVehicleRanking =
		pathOnly === '/rankings' && (rankingKind === 'departure' || rankingKind === 'vehicle');
	return item.activePrefixes.some((prefix) => {
		if (prefix.includes('?')) {
			const [prefixPath, prefixQuery] = prefix.split('?', 2);
			if (pathOnly !== prefixPath) return false;
			if (!params) return false;
			const expectedKind = new URLSearchParams(prefixQuery).get('kind');
			if (expectedKind === 'departure') return isDepartureOrVehicleRanking;
			return rankingKind === expectedKind;
		}
		if (prefix === '/rankings' && isDepartureOrVehicleRanking) return false;
		const base = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
		return pathOnly === base || pathOnly.startsWith(`${base}/`);
	});
}

export const SEARCH_LABEL: BilingualLabel = { en: 'Search', fr: 'Recherche' };
export function mainLandmarkLabel(
	currentPath: string,
	providerId?: string | null,
): BilingualLabel | null {
	if (currentPath === '/search') return SEARCH_LABEL;
	const item = NAV_ITEMS.find((entry) => isSurfaceActive(entry, currentPath));
	if (item) return navItemLabel(item, providerId);
	return FOOTER_INFO_NAV.find((entry) => entry.href === currentPath)?.label ?? null;
}
