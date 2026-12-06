import type { Locale } from '#lib/i18n/index.ts';
import { frameLink } from '#lib/site/frameRoutes.ts';

export function vehicleHref(path: string, url: URL, locale: Locale, city: string) {
	return frameLink(path, { locale, city, source: url });
}

export function vehicleLiveHref(id: string, source: URL, locale: Locale, city?: string) {
	return frameLink(`/vehicle/${encodeURIComponent(id)}`, {
		locale,
		city,
		source,
		mode: 'live',
	});
}
