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
		'montcalm',
		'monttremblant',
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
