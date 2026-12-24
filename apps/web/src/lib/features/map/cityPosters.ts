export type PosterTheme = 'light' | 'dark';
export type CityPosters = Readonly<Record<PosterTheme, { mobile: string; desktop: string }>>;

const receipts = import.meta.glob<{
	provider_id: string;
	posters: Array<{ filename: string; theme: string; width: number }>;
}>('/static/map/*-posters.json', { eager: true, import: 'default' });

/**
 * The addresses of a city's basemap pictures, 390 and 1280 pixels wide, or null unless its own
 * receipt lists both themes. The receipts weigh about 110 kB: a page that isn't the map calls this
 * in its server load and passes the addresses on.
 */
export function cityPosters(
	provider: { readonly id: string; readonly posters_url?: string | null } | null | undefined,
): CityPosters | null {
	const receipt = receipts[`/static${provider?.posters_url}`];
	if (!receipt || receipt.provider_id !== provider?.id) return null;
	const pictures = (theme: PosterTheme) => {
		const address = (width: number) =>
			receipt.posters.find((poster) => poster.theme === theme && poster.width === width)?.filename;
		const mobile = address(390);
		const desktop = address(1280);
		return mobile && desktop ? { mobile: `/map/${mobile}`, desktop: `/map/${desktop}` } : null;
	};
	const light = pictures('light');
	const dark = pictures('dark');
	return light && dark ? { light, dark } : null;
}
