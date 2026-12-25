import { DEFAULT_SITE_ORIGIN } from './address.ts';
import { PRODUCT_NAME } from './deployment.ts';

const MAIN_HOST = new URL(DEFAULT_SITE_ORIGIN).host;

export const announcement = {
	enabled: false,
	id: 'roadmap-2',
	en: {
		message: `A new version of ${PRODUCT_NAME} is on the way. See what's changing`,
		href: '/roadmap',
		closeLabel: 'Close this announcement',
	},
	fr: {
		message: `Une nouvelle version de ${PRODUCT_NAME} s’en vient. Voyez ce qui change`,
		href: '/fr/roadmap',
		closeLabel: 'Fermer cette annonce',
	},
} as const;

/** Every merge lands on the staging Worker first. Its one line points people to the public site. */
export const stagingNotice = {
	id: 'staging-preview',
	en: {
		message: `Preview site: changes appear here before ${MAIN_HOST}`,
		href: `${DEFAULT_SITE_ORIGIN}/`,
		closeLabel: 'Close this notice',
	},
	fr: {
		message: `Site d’aperçu\u00a0: les changements arrivent ici avant ${MAIN_HOST}`,
		href: `${DEFAULT_SITE_ORIGIN}/fr`,
		closeLabel: 'Fermer cet avis',
	},
} as const;

export type SiteBanner = typeof announcement | typeof stagingNotice;

/** The one banner a page shows: the staging notice on staging, otherwise the enabled announcement. */
export function siteBanner(stage: string | undefined): SiteBanner | undefined {
	if (stage === 'staging') return stagingNotice;
	return announcement.enabled ? announcement : undefined;
}
