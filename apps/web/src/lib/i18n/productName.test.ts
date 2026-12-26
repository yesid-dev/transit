import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { parse } from 'svelte/compiler';
import { describe, expect, it } from 'vitest';
import { DEPLOYMENT_IDENTITY, FIRST_SITE_NAME, PRODUCT_NAME } from '#lib/site/deployment.ts';

/*
 * Fails when copy spells the product name instead of reading PRODUCT_NAME.
 *
 * Scanned: every string in the TypeScript, JavaScript, Svelte and JSON files of src, the page
 * template, and the script that draws the share cards.
 *
 * Not scanned, on purpose:
 * - lower-case "transit". It is the ordinary word, and a value in code (`gap: 'transit'`).
 *   card.test.ts checks the lower-case wordmark of the share cards.
 * - static/offline.html. A static file cannot read the constant; offlinePage.test.ts checks it.
 * - The name inside an address (`https://transitstats.ca/roadmap`), which is the site's origin.
 * - The other scripts, whose messages only operators read, and comments, tests and fixtures.
 * - Text the Engine and the data proxy send. Those apps hold their own copy.
 */

/** The one module that spells the name. */
const brandModule = 'src/lib/site/deployment.ts';
const shareCards = 'scripts/build-og.ts';

/**
 * "Transit" as the ordinary noun: public transport in general, not this product. No rule can tell
 * it from the name where a capital starts the text, so each case is listed here.
 */
const ordinaryNouns = [
	'src/lib/components/map/MapCredit.svelte: Transit data',
	'src/lib/components/map/MapStage.svelte: Transit map',
	'src/lib/i18n/messages.ts: Transit network',
	'src/lib/site/frameRoutes.ts: Transit network overview',
];

// Tests and fixtures quote rendered text and made-up agency names ("New City Transit").
const testOnly = /\/(?:tests|__fixtures__)\/|\.(?:test|fixture)\.ts$/;

/** The first site's name in prose or in capitals, and today's names in any case, as whole words. */
const spellings = [
	FIRST_SITE_NAME,
	FIRST_SITE_NAME.toUpperCase(),
	...[PRODUCT_NAME, DEPLOYMENT_IDENTITY.shortName].flatMap((name) => [
		name,
		name.toUpperCase(),
		name.charAt(0).toUpperCase() + name.slice(1),
	]),
].map((name) => name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'));
const namesProduct = new RegExp(
	`(?<![\\p{L}\\d_/@.])(?:${spellings.join('|')})(?![\\p{L}\\d_])`,
	'u',
);

/** Every string in TypeScript source, with a template's fixed parts read one by one. */
function scriptStrings(source: string): string[] {
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isStringLiteralLike(node) ||
			ts.isTemplateHead(node) ||
			ts.isTemplateMiddleOrTemplateTail(node)
		)
			found.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true));
	return found;
}

/** Every string a component holds: its scripts, its markup text, its attributes and expressions. */
function componentStrings(source: string): string[] {
	const found: string[] = [];
	const visit = (node: unknown): void => {
		if (Array.isArray(node)) return node.forEach(visit);
		if (node === null || typeof node !== 'object') return;
		const { type, value, data } = node as { type?: string; value?: unknown; data?: unknown };
		if (type === 'Comment') return;
		if (type === 'Literal' && typeof value === 'string') found.push(value);
		if (type === 'Text' && typeof data === 'string') found.push(data);
		if (type === 'TemplateElement') found.push((value as { cooked: string }).cooked);
		Object.values(node).forEach(visit);
	};
	const { module, instance, fragment } = parse(source, { modern: true });
	visit([module?.content, instance?.content, fragment]);
	return found;
}

function productStrings(path: string, source: string): string[] {
	const strings = path.endsWith('.svelte')
		? componentStrings(source)
		: scriptStrings(path.endsWith('.json') ? `(${source})` : source);
	return strings.filter((text) => namesProduct.test(text)).map((text) => text.trim());
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const files = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
	.filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]s|svelte|json)$/.test(entry.name))
	.map((entry) => relative(root, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
	.filter((path) => path !== brandModule && !testOnly.test(path))
	.concat(shareCards);
const literals = files.flatMap((path) =>
	productStrings(path, read(path)).map((text) => `${path}: ${text}`),
);

describe('the product name', () => {
	it('is written in the brand module only', () => {
		expect(
			literals.filter((literal) => !ordinaryNouns.includes(literal)),
			`Name the product with \${PRODUCT_NAME} from ${brandModule}. If "Transit" means public transport here, add the text to ordinaryNouns.`,
		).toEqual([]);
		expect(
			ordinaryNouns.filter((noun) => !literals.includes(noun)),
			'Delete the ordinary nouns that no file holds any more.',
		).toEqual([]);
	});

	it('reaches the page template through a placeholder', () => {
		expect(read('src/app.html')).not.toMatch(namesProduct);
	});

	it('covers the files where a visitor-facing literal can sit', () => {
		expect(files).toEqual(
			expect.arrayContaining([
				'src/hooks.server.ts',
				'src/routes/+error.svelte',
				'src/lib/features/record/methodNames.json',
				'scripts/build-og.ts',
			]),
		);
	});

	it('is found in every place a string can sit, and not in comments', () => {
		const component = `<script lang="ts">
			// Transit in a comment.
			const plain: string = 'Transit has no record';
			const built = \`\${plain} · Transit\`;
		</script>
		<!-- Transit in a comment. -->
		<svelte:head><title>{built} · Transit</title></svelte:head>
		<ProductBrand product="Transit" label={plain ? 'About Transit' : \`\${built} de Transit\`} />
		<p>Source: Transit.</p>`;
		expect(productStrings('Example.svelte', component)).toEqual([
			'Transit has no record',
			'· Transit',
			'· Transit',
			'Transit',
			'About Transit',
			'de Transit',
			'Source: Transit.',
		]);
		expect(
			productStrings(
				'example.ts',
				"/** Transit */ export const t = ['Transit’s', 'TRANSIT', 'By transitstats.ca.', 'Transitstats.ca'];",
			),
		).toEqual(['Transit’s', 'TRANSIT', 'By transitstats.ca.', 'Transitstats.ca']);
		expect(productStrings('example.json', '{ "label": "About Transit" }')).toEqual([
			'About Transit',
		]);
	});

	it('leaves the ordinary word and code values alone', () => {
		expect(
			productStrings(
				'example.ts',
				"export const t = ['Public transit agencies publish timetables.', 'transit', 'TRANSIT_E2E_PORT', 'transit.yesid.dev', 'https://transitstats.ca/roadmap', 'contact@transitstats.ca'];",
			),
		).toEqual([]);
	});
});
