import * as env from '$app/env/public';
import { DEFAULT_SITE_ORIGIN } from './address.ts';

export { DEFAULT_SITE_ORIGIN, RETIRED_SITE_HOSTS } from './address.ts';

export interface PublicSiteConfig {
	readonly siteOrigin: string;
	readonly indexing: boolean;
	readonly twitterSite?: string;
	readonly twitterCreator?: string;
	readonly author?: string;
}

export function normalizeTwitterHandle(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const handle = trimmed
		.replace(/^https?:\/\/(?:www\.)?(?:twitter|x)\.com\//i, '')
		.replace(/^@+/, '')
		.replace(/\/+$/, '')
		.trim();
	return handle ? `@${handle}` : undefined;
}

export function normalizeOptionalText(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

export function normalizeSiteOrigin(value: string | undefined): string {
	const trimmed = value?.trim();
	if (!trimmed) return DEFAULT_SITE_ORIGIN;

	const parsed = new URL(trimmed);
	return parsed.origin;
}

export function parsePublicBoolean(value: string | undefined, defaultValue: boolean): boolean {
	const normalized = value?.trim().toLowerCase();
	if (!normalized) return defaultValue;
	if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
	if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
	return defaultValue;
}

export function readPublicSiteConfig(): PublicSiteConfig {
	return {
		siteOrigin: normalizeSiteOrigin(env.PUBLIC_SITE_ORIGIN),
		indexing: parsePublicBoolean(env.PUBLIC_INDEXING, true),
		twitterSite: normalizeTwitterHandle(env.PUBLIC_TWITTER_SITE),
		twitterCreator: normalizeTwitterHandle(env.PUBLIC_TWITTER_CREATOR),
		author: normalizeOptionalText(env.PUBLIC_SITE_AUTHOR),
	};
}

export function canIndexSite(config: PublicSiteConfig, origin: string): boolean {
	return config.indexing && origin === config.siteOrigin && origin === DEFAULT_SITE_ORIGIN;
}
