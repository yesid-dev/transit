import { localizeHref, type Locale } from '#lib/i18n/index.ts';

export function recordSectionLinks(url: URL, section: string) {
	const share = new URL(url);
	share.hash = section;
	const csv = new URL(url);
	csv.pathname = `${csv.pathname.replace(/\/$/, '')}/record.csv`;
	csv.hash = '';
	csv.searchParams.delete('tab');
	csv.searchParams.set('section', section);
	return { share: share.href, csv: csv.pathname + csv.search };
}

export function recordCsvHref(
	path: string,
	locale: Locale,
	city: string,
	params: Record<string, string | null | undefined>,
	origin = 'https://transit.local',
): string {
	const target = new URL(localizeHref(path, locale, city), origin);
	target.pathname = `${target.pathname.replace(/\/$/, '')}/record.csv`;
	target.searchParams.set('provider', city);
	for (const [key, value] of Object.entries(params)) {
		if (value) target.searchParams.set(key, value);
	}
	return `${target.pathname}${target.search}`;
}
