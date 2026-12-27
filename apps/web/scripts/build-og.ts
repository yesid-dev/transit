import { ogFontFiles } from '@yesid/seo-kit/og/files';
import { createOgCardRenderer } from '../src/lib/og/render';
import { resolveCardTitle } from '../src/lib/seo/routeSeo';
import { SHARE_COPY, shareCopy } from '../src/lib/seo/share-copy';
import { neutralRankingCardTitle } from '../src/lib/features/rankings/rankingUrls';
import { isLegalRoute } from '../src/lib/site/frameRoutes';
import { NAV_GROUPS, NAV_ITEMS, type NavGroupKey } from '../src/lib/content/nav';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProviderFile } from './provider-file';
import { PublicProviderSchema } from '../src/lib/schemas/providers';

const OUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../static/og');

const renderer = createOgCardRenderer(ogFontFiles);

/** The menu group of each page the menu does not list. Legal pages have a line of their own. */
const unlisted: Record<string, NavGroupKey> = {
	'/search': 'explore',
	'/lines/detail': 'explore',
	'/stop/detail': 'explore',
	'/metrics/archive': 'about',
	'/roadmap': 'about',
};
const allNetworks = { en: 'All networks', fr: 'Tous les réseaux' };
const legal = { en: 'Legal', fr: 'Juridique' };
const credit = { en: 'by yesid.dev', fr: 'par yesid.dev' };

/** What a page is about, for the small line over its title: its menu group in the site's own words. */
function pageKind(path: string, locale: 'en' | 'fr'): string {
	if (path === '/') return allNetworks[locale];
	if (isLegalRoute(path)) return legal[locale];
	const key = NAV_ITEMS.find((item) => item.href === path)?.group ?? unlisted[path];
	const group = NAV_GROUPS.find((entry) => entry.key === key);
	if (!group) throw new Error('No menu group for the share card of ' + path);
	return group.label[locale];
}

const card = (path: string, locale: 'en' | 'fr', network?: { title: string; city?: string }) => ({
	eyebrow: (network?.city ?? pageKind(path, locale)).toLocaleUpperCase(locale),
	credit: credit[locale],
	title: network?.title ?? resolveCardTitle(path, locale),
	subtitle: shareCopy(path, locale).support,
	cta: shareCopy(path, locale).cta,
	ctaTone: 'action' as const,
});

const checkOnly = process.argv.includes('--check');
let drift = false;
mkdirSync(OUT_DIR, { recursive: true });

const providerDir = resolve(OUT_DIR, '../../../db/config/providers');
const providers = readdirSync(providerDir)
	.filter((file) => file.endsWith('.yaml'))
	.sort()
	.map((file) => readProviderFile(resolve(providerDir, file)))
	.filter((config) => config.active && config.publicEnabled)
	.map((config) => ({
		...PublicProviderSchema.pick({ id: true, labels: true }).parse(config),
		// The full declared name, so multi-agency timetables can match the network's operator.
		...(config.name ? { name: config.name } : {}),
		// The languages the agency publishes its names and notices in.
		feed_languages: config.feed_languages,
	}));
if (new Set(providers.map((provider) => provider.id)).size !== providers.length)
	throw new Error('Duplicate public provider IDs');
const outputs: Record<string, string> = {};

function save(file: string, bytes: Buffer): void {
	const outPath = resolve(OUT_DIR, file);
	if (!checkOnly) {
		mkdirSync(dirname(outPath), { recursive: true });
		writeFileSync(outPath, bytes);
		console.log(`[build-og] wrote ${outPath} (${bytes.length} bytes)`);
	} else if (!existsSync(outPath) || !readFileSync(outPath).equals(bytes)) {
		drift = true;
		console.error(
			`[build-og] DRIFT: ${outPath} is missing or stale. Run \`bun scripts/build-og.ts\`.`,
		);
	}
}

for (const locale of ['en', 'fr'] as const) {
	const output = (file: string, path: string, network?: { title: string; city?: string }) => {
		const png = Buffer.from(renderer.png(card(path, locale, network)));
		if (png.length >= 150_000) throw new Error('OG card exceeds 150KB: ' + file);
		save(file, png);
		outputs['/og/' + file] = createHash('sha256').update(png).digest('hex');
	};
	output(locale + '.png', '/');
	for (const path of Object.keys(SHARE_COPY).filter((path) => path !== '/'))
		output('pages/' + path.slice(1).replaceAll('/', '-') + '.' + locale + '.png', path);
	output('pages/rankings-neutral.' + locale + '.png', '/rankings', {
		title: neutralRankingCardTitle[locale],
	});
	const operatorCounts = new Map<string, number>();
	for (const provider of providers) {
		const op = provider.labels[locale].operator;
		operatorCounts.set(op, (operatorCounts.get(op) ?? 0) + 1);
	}
	for (const provider of providers) {
		const label = provider.labels[locale];
		const display =
			(operatorCounts.get(label.operator) ?? 0) > 1
				? `${label.operator} (${label.city})`
				: label.operator;
		const title = locale === 'en' ? display + ' network overview' : 'Vue du réseau ' + display;
		output('home/' + provider.id + '.' + locale + '.png', '/', { title, city: label.city });
	}
}
save('manifest.json', Buffer.from(JSON.stringify({ providers, outputs }, null, 2) + '\n'));
if (drift) process.exit(1);
