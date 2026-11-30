import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { measureLabel, spreadsheetColumns } from './csvColumns.ts';

function pythonSources(root: URL, prefix = ''): [string, string][] {
	const files: [string, string][] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			files.push(...pythonSources(new URL(`${entry.name}/`, root), rel));
		} else if (entry.name.endsWith('.py')) {
			files.push([rel, readFileSync(new URL(entry.name, root), 'utf8')]);
		}
	}
	return files;
}

// Every ID the engine can put in a CSV's Measure column: its measures and its families.
function engineIds() {
	const engineRoot = new URL('../../../../engine/src/transit_engine/', import.meta.url);
	const measures = pythonSources(new URL('measures/', engineRoot))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([, content]) => content)
		.join('\n');
	const scorecard = readFileSync(new URL('scorecard.py', engineRoot), 'utf8');
	const constants = new Map(
		[
			...`${measures}\n${scorecard}`.matchAll(
				/^_?([A-Z][A-Z0-9_]*) = "([a-z0-9_]+)"/gmu,
			),
		].map(([, name, id]) => [name!, id!]),
	);
	const measureIds = [...measures.matchAll(/Measure\(\s*"([a-z0-9_]+)"/gu)].map(([, id]) => id!);
	const familyIds = [
		...measures.matchAll(/Family\(\s*id=(?:"([a-z0-9_]+)"|_?([A-Z][A-Z0-9_]*))/gu),
	].map(([, literal, name]) => literal ?? constants.get(name!.replace(/^_/u, ''))!);
	return { measureIds, familyIds };
}

it('names every measure and family the engine can export, in both languages', () => {
	const { measureIds, familyIds } = engineIds();
	expect(measureIds.length).toBeGreaterThan(30);
	expect(familyIds.length).toBeGreaterThan(10);
	expect(familyIds).toContain('alert_counts');
	for (const id of [...measureIds, ...familyIds])
		for (const lang of ['en', 'fr'] as const)
			expect(measureLabel(id, lang), `${id} in ${lang}`).not.toBe(id);
});

it('lists a downloaded file’s columns as the file has them', () => {
	expect(spreadsheetColumns(['Measure', 'Value', 'Unit'], 'en')).toEqual([
		'Measure ID',
		'Measure',
		'Value',
		'Unit',
		'Data source and licence',
		'Licence URL',
	]);
	expect(spreadsheetColumns(['Rang', 'Type'], 'fr')).toEqual([
		'Rang',
		'Type',
		'Source des données et licence',
		'Adresse de la licence',
	]);
});
