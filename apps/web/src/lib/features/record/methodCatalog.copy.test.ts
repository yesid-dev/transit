import { expect, it } from 'vitest';
import { STALE_CUTOFF_S } from '#lib/components/map/vehicleProjection.ts';
import type { MethodEntry } from '#lib/server/engine.ts';
import { methodCopy } from './methodCatalog.copy.ts';
import { methodGroups } from './methodCatalogText.ts';
import { downloadTables } from './downloadTables.ts';

const plain = (text: string) => text.replace(/[\u00a0\u202f]/gu, ' ');

it.each([
	[
		'en',
		'Not a comparison between cities: each agency’s feed gives its times in its own way, so the figures of two cities are not directly comparable. Each screen says how its times were observed.',
	],
	[
		'fr',
		'Pas une comparaison entre villes : le flux de chaque société de transport donne ses heures à sa manière, donc les chiffres de deux villes ne sont pas directement comparables. Chaque écran indique comment ses heures ont été observées.',
	],
] as const)('says the two cities are not comparable in %s', (locale, sentence) => {
	expect(methodCopy[locale].recordLimits.map(plain)).toContain(sentence);
});

it.each([
	['en', 'About transitstats.ca', 'Who publishes it', 'Seen an error?', 'Email contact@yesid.dev'],
	[
		'fr',
		'À propos de transitstats.ca',
		'Qui le publie',
		'Vous avez vu une erreur\u00a0?',
		'Écrire à contact@yesid.dev',
	],
] as const)(
	'names the publisher and how to report an error in %s',
	(locale, title, who, error, link) => {
		const { about } = methodCopy[locale];
		expect(about.title).toBe(title);
		expect(about.fields.map(({ label }) => label)).toEqual(expect.arrayContaining([who, error]));
		const report = about.fields.find((field) => field.label === error);
		expect(report && 'link' in report && report.link).toEqual({
			href: 'mailto:contact@yesid.dev',
			label: link,
		});
		const text = about.fields.map((field) => field.text).join(' ');
		expect(text).toContain('Yesid Fernando Otalora');
		expect(text).not.toMatch(/[\u2013\u2014]|\bbus\b|agence/u);
	},
);

const entry = (id: string) => ({ id, family: 'delay' }) as unknown as MethodEntry;

it.each([
	['en', 'Median delay and the latest 1 in 10', /cancellation notice counts as cancelled/u],
	['fr', 'Retard médian et dixième le plus en retard', /avis d’annulation compte comme annulé/u],
] as const)('names the 90th percentile as riders read it in %s', (locale, name, cancelled) => {
	const { groups } = methodGroups(
		[entry('median_delay'), entry('p90_delay'), entry('trips_run')],
		locale,
	);
	expect(groups.find(({ id }) => id === 'delay-percentiles')?.name).toBe(name);
	expect(groups.find(({ id }) => id === 'delay-percentiles')?.summary).not.toMatch(
		/percentile|centile/u,
	);
	expect(groups.find(({ id }) => id === 'trip-delivery')?.summary).toMatch(cancelled);
});

it('says a vehicle file row is a run of identical reports', () => {
	expect(downloadTables.vehicle_positions.en).toMatch(/^One row per run of identical reports/u);
	expect(downloadTables.vehicle_positions.fr).toMatch(
		/^Une ligne par suite de relevés identiques/u,
	);
});

it.each(['en', 'fr'] as const)(
	'keeps overview narrative, live positions and glance copy plain and free of forbidden wording in %s',
	(locale) => {
		const { intro, overview, glance, livePositions } = methodCopy[locale];
		const text = [
			intro,
			overview.title,
			...overview.paragraphs,
			...Object.values(glance),
			livePositions.title,
			livePositions.intro,
			...livePositions.points.flatMap((point) => [point.label, point.text]),
		].join(' ');
		expect(text).not.toMatch(/[\u2013\u2014]|--/u);
		expect(text).not.toMatch(/\bbus(?:es)?\b|\bautobus\b/iu);
		expect(text).not.toMatch(/\b(?:v1|v2|duckdb|r2|snapshot|stuckin\.to)\b/iu);
		expect(text).not.toMatch(/\b(?:method|cleaning|méthode|nettoyage)\s+v\d/iu);
		expect(text).not.toMatch(/\b(?:canonical|canonique)\b/iu);
		if (locale === 'fr') expect(text).not.toMatch(/\bagence\b/iu);
	},
);

// The map, the vehicle pages and the trip pages all call a vehicle silent at this age.
it('names the time after which a vehicle counts as not reporting', () => {
	expect(STALE_CUTOFF_S).toBe(150);
	for (const [locale, words] of [
		['en', 'two and a half minutes'],
		['fr', 'deux minutes et demie'],
	] as const) {
		const copy = JSON.stringify(methodCopy[locale]);
		expect(copy.split(words)).toHaveLength(3);
		expect(copy).not.toMatch(/90 sec/u);
	}
});
