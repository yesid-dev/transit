import { shareCopy, shareKey } from './share-copy';
import { delocalizePath, localizeHref } from '../i18n/routing';
import type { Locale } from '../i18n/config';
import cards from '../../../static/og/manifest.json';
import { mapLayerFor } from '#lib/site/mapFrame.ts';
import { usesNeutralLabels } from '#lib/providers/neutralLabels.ts';
import {
	neutralRankingCardTitle,
	rankingPath,
	rankingSelection,
	rankingTitle,
} from '#lib/features/rankings/rankingUrls.ts';
import {
	canonicalPathForRoute,
	frameRouteForPath,
	frameRouteForSeo,
	type BilingualSeo,
	type BilingualText,
} from '#lib/site/frameRoutes.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

export interface RouteSeo {
	title: string;
	description: string;
	siteName: string;
	providerId?: string;
	imagePath: string;
	imageAlt: string;
}

export interface BreadcrumbTrailItem {
	name: string;
	path: string;
}

const HOME_CRUMB: BilingualText = { en: 'Home', fr: 'Accueil' };

const DATASET_COPY = {
	name: { en: 'Open transit dataset', fr: 'Jeu de données de transport ouvert' },
	description: {
		en: 'Open transit reliability, schedule and vehicle-report data, published under CC BY 4.0.',
		fr: 'Données ouvertes sur la fiabilité, les horaires et les véhicules du réseau, publiées sous CC BY 4.0.',
	},
} satisfies Record<'name' | 'description', BilingualText>;

export interface ProviderSeoIdentity {
	id?: string | null;
	shortName?: string | null;
	city?: string | null;
}

interface ResolvedIdentity {
	shortName: string;
	city: string;
}

const overviewSeo = frameRouteForPath('/')!.seo;
const HOME_SEO: BilingualSeo = {
	title: overviewSeo.title!,
	description: overviewSeo.description,
};

function homeKeywordTitle(id: ResolvedIdentity): BilingualText {
	return {
		en: `${id.shortName} network overview`,
		fr: `Vue du réseau ${id.shortName}`,
	};
}

// The map's Record view shows the record of stops and corridors, not live vehicles (WCAG 2.4.2).
export const MAP_RECORD: BilingualSeo = frameRouteForPath('/map')!.seo.record!;

function entryFor(path: string, params: URLSearchParams): BilingualSeo {
	const route = frameRouteForSeo(path);
	if (!route?.seo.title) return HOME_SEO;
	if (route.seo.record && mapLayerFor(params) !== 'live') return route.seo.record;
	return { title: route.seo.title, description: route.seo.description };
}

export function isEphemeralPath(pathname: string): boolean {
	return frameRouteForSeo(pathname)?.seo.ephemeral === true;
}

export function canonicalRoutePath(url: URL): string {
	return canonicalPathForRoute(url);
}

function resolveIdentity(identity?: ProviderSeoIdentity): ResolvedIdentity | null {
	const shortName = identity?.shortName?.trim();
	const city = identity?.city?.trim();
	if (!shortName || !city) return null;
	return { shortName, city };
}

export function resolveRouteSeo(
	url: string | URL,
	locale: Locale,
	identity?: ProviderSeoIdentity,
): RouteSeo {
	const request = typeof url === 'string' ? new URL(url, 'https://transit.local') : url;
	const path = delocalizePath(request.pathname);
	const route = frameRouteForSeo(path);
	const entry = entryFor(path, request.searchParams);
	const requested = request.searchParams.getAll('provider');
	// The caller supplies identity only from successful provider discovery.
	const providerId =
		requested.length === 1 && requested[0] === identity?.id
			? (identity?.id ?? undefined)
			: undefined;
	const resolved = resolveIdentity(identity);
	const homeProvider =
		path === '/' && providerId && resolved
			? cards.providers.find(
					(provider) =>
						provider.id === providerId &&
						provider.labels[locale].operator === resolved.shortName &&
						provider.labels[locale].city === resolved.city,
				)
			: undefined;
	const copy = shareCopy(path, locale);
	const description = entry.description?.[locale] ?? `${copy.support}.`;
	const key = route?.seo.shareKey ?? shareKey(path);
	const neutralRankings =
		key === rankingPath &&
		usesNeutralLabels(providerId ?? (requested.length === 1 ? requested[0] : undefined));
	const defaultImage =
		key === '/'
			? `/og/${locale}.png`
			: `/og/pages/${key.slice(1).replaceAll('/', '-')}.${locale}.png`;
	const variant = homeProvider
		? `/og/home/${homeProvider.id}.${locale}.png`
		: neutralRankings
			? `/og/pages/rankings-neutral.${locale}.png`
			: defaultImage;
	const image = Object.hasOwn(cards.outputs, variant) ? variant : defaultImage;
	const fingerprint = cards.outputs[image as keyof typeof cards.outputs];
	const imagePath = `${image}?v=${fingerprint.slice(0, 16)}`;
	const selection = neutralRankings ? rankingSelection(rankingPath, request.searchParams) : null;
	const title =
		neutralRankings && selection
			? rankingTitle(selection.kind, selection.measure, locale, providerId ?? requested[0])
			: entry.title[locale];
	const imageAlt = homeProvider
		? `${homeProvider.labels[locale].operator} · ${homeProvider.labels[locale].city} · ${PRODUCT_NAME}`
		: neutralRankings
			? neutralRankingCardTitle[locale]
			: entry.title[locale];
	if (path === '/' && providerId && resolved) {
		const homeTitle = homeKeywordTitle(resolved);
		return {
			title: homeTitle[locale],
			description: `${resolved.shortName} · ${resolved.city}. ${description}`,
			siteName: PRODUCT_NAME,
			providerId,
			imagePath,
			imageAlt,
		};
	}
	return {
		title,
		description,
		siteName: PRODUCT_NAME,
		providerId,
		imagePath,
		imageAlt,
	};
}

export function resolveBreadcrumbTrail(
	pathname: string,
	locale: Locale,
	name?: string | null,
): BreadcrumbTrailItem[] {
	const path = delocalizePath(pathname);
	const route = frameRouteForSeo(path);
	const parent = route?.seo.breadcrumbParent;
	if (!route || !parent) return [];
	const id = decodeURIComponent(path.slice(route.path.length));
	if (!id) return [];
	return [
		{ name: HOME_CRUMB[locale], path: '/' },
		{ name: parent.label[locale], path: parent.path },
		{ name: name?.trim() ? name : id, path },
	];
}

export function resolveDatasetSeo(locale: Locale): { name: string; description: string } {
	return { name: DATASET_COPY.name[locale], description: DATASET_COPY.description[locale] };
}

export function breadcrumbItemsForHead(
	pathname: string,
	locale: Locale,
	siteOrigin: string,
	provider?: string,
	name?: string | null,
): { name: string; url: string }[] {
	return resolveBreadcrumbTrail(pathname, locale, name).map((crumb) => ({
		name: crumb.name,
		url: `${siteOrigin}${localizeHref(crumb.path, locale, provider)}`,
	}));
}

export function resolveCardTitle(path: string, locale: Locale): string {
	return entryFor(path, new URLSearchParams()).title[locale];
}
