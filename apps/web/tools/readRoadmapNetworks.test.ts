import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { parseProviderSummary, readRoadmapNetworks } from './readRoadmapNetworks';

const providersDir = fileURLToPath(new URL('../../db/config/providers', import.meta.url));

it('reads every provider declaration into public, capturingLicensed and capturingPending', () => {
	const summary = readRoadmapNetworks(providersDir);
	expect(summary.publicCount).toBe(39);
	expect(summary.capturingLicensed.map((n) => n.id)).toEqual([
		'burlington',
		'cornwall',
		'gotransit',
		'montcalm',
		'monttremblant',
		'roam',
		'saskatoon',
		'stl',
		'translink',
		'upexpress',
	]);
	expect(summary.capturingPending.map((n) => n.id)).toEqual([
		'belleville',
		'linter',
		'medicinehat',
		'mrchsl',
		'northbay',
		'ontarionorthland',
		'pierredesaurel',
		'rouynnoranda',
		'saguenay',
		'sjsr',
		'sudbury',
		'woodbuffalo',
	]);
	for (const network of [...summary.capturingLicensed, ...summary.capturingPending]) {
		expect(network.labels.en.city).toBeTruthy();
		expect(network.labels.en.operator).toBeTruthy();
		expect(network.labels.fr.city).toBeTruthy();
		expect(network.labels.fr.operator).toBeTruthy();
	}
});

it('reads the real provider declarations with clean en and fr labels and no leftover syntax', () => {
	const summary = readRoadmapNetworks(providersDir);
	const allListed = [...summary.capturingLicensed, ...summary.capturingPending];

	for (const network of allListed) {
		for (const locale of ['en', 'fr'] as const) {
			for (const value of [network.labels[locale].city, network.labels[locale].operator]) {
				expect(value, `${network.id} (${locale})`).not.toContain(': ');
				expect(value, `${network.id} (${locale})`).not.toContain('"');
				expect(value, `${network.id} (${locale})`).not.toMatch(/^'|'$/u);
			}
		}
	}

	const linter = summary.capturingPending.find((n) => n.id === 'linter');
	expect(linter?.labels).toEqual({
		en: { city: 'Laurentides', operator: "TACL (L'inter)" },
		fr: { city: 'Laurentides', operator: "TACL (L'inter)" },
	});
});

it("parses an apostrophe inside a plain value without running into the next key (TACL (L'inter))", () => {
	const parsed = parseProviderSummary(
		[
			'declaration: 2',
			'id: linter',
			'labels:',
			"  en: {city: Laurentides, operator: TACL (L'inter)}",
			'  fr: {city: Laurentides, operator: TACL (L\'inter), city_of: "des Laurentides"}',
			'stage: capturing',
			'licence:',
			'  review: pending',
		].join('\n'),
		'linter.yaml',
	);
	expect(parsed.labels).toEqual({
		en: { city: 'Laurentides', operator: "TACL (L'inter)" },
		fr: { city: 'Laurentides', operator: "TACL (L'inter)" },
	});
});

it('strips trailing comments after plain values containing an apostrophe in inline and block mappings', () => {
	const parsed = parseProviderSummary(
		[
			'declaration: 2',
			'id: plain_comment',
			'labels:',
			'  en: {city: Laurentides, operator: TACL (L\'inter), city_of: "des Laurentides"} # inline note',
			'  fr:',
			"    city: Val-d'Or # plain apostrophe before comment",
			"    operator: TACL (L'inter) # comment with 'quote'",
			'stage: capturing',
			'licence:',
			'  review: pending',
		].join('\n'),
		'plain_comment.yaml',
	);
	expect(parsed.labels).toEqual({
		en: { city: 'Laurentides', operator: "TACL (L'inter)" },
		fr: { city: "Val-d'Or", operator: "TACL (L'inter)" },
	});
});

it('preserves colons and # inside quoted scalars while still stripping trailing comments', () => {
	const parsed = parseProviderSummary(
		[
			'declaration: 2',
			'id: quoted_specials',
			'labels:',
			'  en: {city: "Region: North #1", operator: \'Line: A #2, Express\', city_of: "of #1"} # inline comment',
			'  fr:',
			"    city: 'Région: Nord #1' # block single-quoted comment",
			'    operator: "Ligne: A #2" # block double-quoted comment',
			'stage: capturing',
			'licence:',
			'  review: accepted',
		].join('\n'),
		'quoted_specials.yaml',
	);
	expect(parsed.labels).toEqual({
		en: { city: 'Region: North #1', operator: 'Line: A #2, Express' },
		fr: { city: 'Région: Nord #1', operator: 'Ligne: A #2' },
	});
});

it('parses block-indented labels as well as inline YAML mappings', () => {
	const parsed = parseProviderSummary(
		[
			'declaration: 2',
			'id: example',
			'labels:',
			'  en:',
			'    city: "Example City"',
			"    operator: 'Example''s Transit'",
			'  fr:',
			'    city: Ville Exemple',
			'    operator: Transport Exemple',
			'stage: capturing',
			'licence:',
			'  review: accepted',
		].join('\n'),
		'example.yaml',
	);
	expect(parsed.labels).toEqual({
		en: { city: 'Example City', operator: "Example's Transit" },
		fr: { city: 'Ville Exemple', operator: 'Transport Exemple' },
	});
	expect(parsed.review).toBe('accepted');
});

it('stops on invalid YAML and on missing labels or licence review', () => {
	expect(() => parseProviderSummary('id: broken\nlabels: [unterminated\n', 'broken.yaml')).toThrow(
		/^broken\.yaml: invalid YAML/u,
	);
	expect(() =>
		parseProviderSummary(
			[
				'id: missing_review',
				'labels:',
				'  en: {city: A, operator: B}',
				'  fr: {city: A, operator: B}',
				'stage: capturing',
			].join('\n'),
			'missing_review.yaml',
		),
	).toThrow('missing_review.yaml: missing labels or licence.review for stage capturing');
	expect(() =>
		parseProviderSummary(
			[
				'id: missing_city',
				'labels:',
				'  en: {operator: B}',
				'  fr: {city: A, operator: B}',
				'stage: capturing',
				'licence:',
				'  review: pending',
			].join('\n'),
			'missing_city.yaml',
		),
	).toThrow('missing_city.yaml: missing labels or licence.review for stage capturing');
});
